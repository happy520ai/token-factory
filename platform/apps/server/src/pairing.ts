import { createHash, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { authenticateAdmin, createSessionToken, setSessionCookie } from "./auth.js";
import type { PlatformService } from "./service.js";

const TTL = 3 * 60_000;
const DEVICES_KEY = "desktop:paired-admin-devices:v1";
const COOKIE_TTL = 180 * 24 * 60 * 60;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const OWNER_COOKIE = "hub_pair_request";
interface Device { id: string; name: string; tokenHash: string; createdAt: number }
interface Challenge {
  id: string; ticket: string; ownerHash: string; expiresAt: number;
  state: "waiting" | "scanned" | "approved";
  first: boolean; name?: string; device?: Device;
}
function cookie(request: FastifyRequest, name: string): string {
  return (request.headers.cookie ?? "").split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
}
function privateAddress(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    && (parts[0] === 10 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31);
}
export function pairingAddresses(): string[] {
  return Object.entries(networkInterfaces()).sort(([a], [b]) => Number(/virtual|vethernet|docker|vmware/i.test(a)) - Number(/virtual|vethernet|docker|vmware/i.test(b)))
    .flatMap(([, entries]) => (entries ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal && privateAddress(entry.address)).map((entry) => entry.address));
}
function body(request: FastifyRequest): Record<string, unknown> {
  try {
    const value = Buffer.isBuffer(request.body) ? JSON.parse(request.body.toString("utf8")) : request.body;
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
function localRequest(request: FastifyRequest, reply: FastifyReply): boolean {
  const host = request.headers.host ?? "";
  const port = request.socket.localPort;
  const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip);
  const hostValid = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  const origin = request.headers.origin;
  if (!loopback || !hostValid || request.headers["sec-fetch-site"] === "cross-site"
    || (request.method !== "GET" && origin !== `http://${host}`)
    || (origin !== undefined && origin !== `http://${host}`)) {
    reply.code(403).send({ error: "扫码登录只能由本机控制台发起" }); return false;
  }
  reply.header("cache-control", "no-store");
  return true;
}

/** Separate, short-lived LAN listener. It has no reference to management routes,
 * never proxies requests and never sends admin/session credentials to the phone.
 * A QR is a challenge, not identity: later approvals require a bound device cookie.
 */
export class AdminPairing {
  private challenges = new Map<string, Challenge>();
  private bridge: FastifyInstance | null = null;
  private bridgeStarting: Promise<void> | null = null;
  private bridgePort = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private deviceCookie: string;
  private failures = new Map<string, { count: number; until: number }>();
  constructor(private service: PlatformService, readonly enabled: boolean,
    private addresses: () => string[] = pairingAddresses, private now: () => number = Date.now) {
    let instance = service.store.kvGet("desktop:pairing-instance:v1");
    if (!instance && enabled) {
      instance = randomBytes(8).toString("hex");
      service.store.kvSet("desktop:pairing-instance:v1", instance);
    }
    this.deviceCookie = `hub_pair_device_${instance ?? "disabled"}`;
  }
  private devices(): Device[] { return this.service.store.kvGetJson<Device[]>(DEVICES_KEY, []); }
  private save(devices: Device[]) { this.service.store.kvSetJson(DEVICES_KEY, devices); }
  list() { return this.devices().map(({ id, name, createdAt }) => ({ id, name, createdAt })); }
  revoke(id: string): boolean {
    const before = this.devices(); const next = before.filter((device) => device.id !== id);
    if (before.length === next.length) return false;
    this.save(next); this.challenges.clear(); this.scheduleExpiry(); return true;
  }
  private prune() {
    for (const [id, challenge] of this.challenges) if (challenge.expiresAt <= this.now()) this.challenges.delete(id);
  }
  private scheduleExpiry() {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    const next = Math.min(...[...this.challenges.values()].map((item) => item.expiresAt));
    this.expiryTimer = setTimeout(() => {
      this.prune();
      if (this.challenges.size) this.scheduleExpiry();
      else void this.stopBridge();
    }, Number.isFinite(next) ? Math.max(1, next - this.now()) : 1);
    this.expiryTimer.unref();
  }
  private async stopBridge() {
    const bridge = this.bridge; this.bridge = null; this.bridgePort = 0;
    await bridge?.close();
  }
  async close() {
    this.closed = true; this.challenges.clear();
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    await this.bridgeStarting?.catch(() => {});
    await this.stopBridge();
  }
  private rate(request: FastifyRequest, reply: FastifyReply): boolean {
    const key = request.ip;
    const entry = this.failures.get(key);
    if (!entry || entry.until <= this.now()) this.failures.set(key, { count: 1, until: this.now() + 60_000 });
    else if (++entry.count > 60) { reply.code(429).send({ error: "操作过于频繁，请一分钟后重试" }); return false; }
    if (this.failures.size > 512) for (const [ip, value] of this.failures) if (value.until <= this.now()) this.failures.delete(ip);
    if (this.failures.size > 1024) { reply.code(429).send({ error: "配对服务繁忙" }); return false; }
    return true;
  }
  private ticket(request: FastifyRequest, reply: FastifyReply): Challenge | null {
    this.prune();
    const ticket = body(request).ticket;
    const item = typeof ticket === "string" && ticket.length === 43
      ? [...this.challenges.values()].find((challenge) => challenge.ticket === ticket) : undefined;
    if (!item) { reply.code(410).send({ error: "二维码已过期或失效，请在电脑上刷新" }); return null; }
    return item;
  }
  private phoneDevice(request: FastifyRequest): Device | undefined {
    const token = cookie(request, this.deviceCookie);
    return token ? this.devices().find((item) => item.tokenHash === hash(token)) : undefined;
  }
  private async startBridge() {
    if (this.bridge) return;
    if (this.bridgeStarting) return this.bridgeStarting;
    this.bridgeStarting = (async () => {
      const bridge = Fastify({ logger: false, bodyLimit: 2048, requestTimeout: 10_000, connectionTimeout: 10_000, forceCloseConnections: true });
      bridge.addHook("onRequest", async (request, reply) => {
        reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer")
          .header("x-content-type-options", "nosniff");
        const hosts = this.addresses().map((ip) => `${ip}:${this.bridgePort}`);
        const origin = `http://${request.headers.host}`;
        const remote = request.ip.replace(/^::ffff:/, "");
        if (!hosts.includes(request.headers.host ?? "") || (!privateAddress(remote) && remote !== "127.0.0.1")
          || request.headers["sec-fetch-site"] === "cross-site"
          || request.method !== "GET" && request.headers.origin !== origin) {
          return reply.code(403).send({ error: "仅允许同一局域网配对页面访问" });
        }
        if (!this.rate(request, reply)) return reply;
      });
      bridge.get("/pair", async (_request, reply) => {
        const nonce = randomBytes(16).toString("base64");
        return reply.type("text/html; charset=utf-8")
          .header("content-security-policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
          .send(phonePage(nonce));
      });
      bridge.post("/pair/inspect", async (request, reply) => {
        const item = this.ticket(request, reply); if (!item) return;
        const device = this.phoneDevice(request);
        if (!item.first && !device) return reply.code(403).send({ error: "这台手机尚未绑定。请使用已绑定手机，或在电脑上用 Token 恢复并撤销旧绑定。" });
        if (item.state === "waiting") item.state = "scanned";
        return { first: item.first, state: item.state, name: device?.name ?? null, expiresAt: item.expiresAt };
      });
      bridge.post("/pair/approve", async (request, reply) => {
        const item = this.ticket(request, reply); if (!item) return;
        if (item.state === "approved") return reply.code(409).send({ error: "此二维码已确认，请返回电脑" });
        const device = this.phoneDevice(request);
        if (item.first) {
          if (this.devices().length) return reply.code(409).send({ error: "管理员已经绑定，请重新扫码" });
          const name = body(request).name;
          if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 40) return reply.code(400).send({ error: "请输入 1–40 字的设备名称" });
          const token = secret();
          item.device = { id: randomBytes(12).toString("hex"), name: name.trim(), tokenHash: hash(token), createdAt: this.now() };
          item.name = item.device.name;
          reply.header("set-cookie", `${this.deviceCookie}=${token}; Path=/pair; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_TTL}`);
        } else {
          if (!device) return reply.code(403).send({ error: "请用已绑定的管理员手机确认" });
          item.device = device; item.name = device.name;
        }
        item.state = "approved";
        return { ok: true, needsDesktopConfirmation: item.first };
      });
      // No static files, wildcard proxy, management API, gateway or redirect.
      bridge.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "not found" }));
      try {
        await bridge.listen({ host: "0.0.0.0", port: 0 });
        const address = bridge.server.address();
        if (!address || typeof address === "string") throw new Error("无法确定配对端口");
        this.bridgePort = address.port; this.bridge = bridge;
      } catch (error) { await bridge.close(); throw error; }
    })();
    try { await this.bridgeStarting; } finally { this.bridgeStarting = null; }
  }
  async start(request: FastifyRequest, reply: FastifyReply) {
    if (!localRequest(request, reply)) return;
    if (!this.enabled || this.closed) return reply.code(409).send({ error: "扫码登录仅在本机桌面版中启用；可使用 Token 恢复登录" });
    const addresses = this.addresses();
    if (!addresses.length) return reply.code(503).send({ error: "未找到可用的局域网 IPv4 地址，请先连接可信 Wi-Fi 或使用 Token 恢复" });
    this.prune();
    const oldOwner = cookie(request, OWNER_COOKIE);
    if (oldOwner) for (const [id, item] of this.challenges) if (item.ownerHash === hash(oldOwner)) this.challenges.delete(id);
    if (this.challenges.size >= 8) return reply.code(429).send({ error: "待确认二维码过多，请稍后再试" });
    // Reserve the challenge synchronously before the first await: concurrent
    // starts cannot bypass the global cap.
    const owner = secret();
    const item: Challenge = { id: randomBytes(16).toString("hex"), ticket: secret(), ownerHash: hash(owner), expiresAt: this.now() + TTL, state: "waiting", first: this.devices().length === 0 };
    this.challenges.set(item.id, item);
    try {
      await this.startBridge();
      if (this.closed) throw new Error("配对服务已关闭");
      const links = addresses.map((ip) => `http://${ip}:${this.bridgePort}/pair#${item.ticket}`);
      const images = await Promise.all(links.map((url) => QRCode.toDataURL(url, { width: 248, margin: 2, errorCorrectionLevel: "M" })));
      reply.header("set-cookie", `${OWNER_COOKIE}=${owner}; Path=/api/pairing; HttpOnly; SameSite=Strict; Max-Age=180`);
      this.scheduleExpiry();
      return { id: item.id, first: item.first, expiresAt: item.expiresAt, options: links.map((url, index) => ({ url, image: images[index], address: addresses[index] })) };
    } catch (error) {
      this.challenges.delete(item.id); this.scheduleExpiry();
      this.service.logger.warn("pairing", "配对入口启动失败");
      return reply.code(503).send({ error: "无法启动局域网配对入口，请检查本机网络或用 Token 恢复" });
    }
  }
  private owned(request: FastifyRequest, reply: FastifyReply): Challenge | null {
    if (!localRequest(request, reply)) return null;
    this.prune(); const id = body(request).id; const owner = cookie(request, OWNER_COOKIE);
    const item = typeof id === "string" ? this.challenges.get(id) : undefined;
    if (!item || !owner || item.ownerHash !== hash(owner)) {
      reply.code(410).send({ error: "二维码已失效，请重新生成" }); return null;
    }
    return item;
  }
  poll(request: FastifyRequest, reply: FastifyReply) {
    const item = this.owned(request, reply); if (!item) return;
    return { state: item.state, first: item.first, name: item.name ?? null, expiresAt: item.expiresAt };
  }
  finish(request: FastifyRequest, reply: FastifyReply) {
    const item = this.owned(request, reply); if (!item) return;
    if (item.state !== "approved" || !item.device) return reply.code(409).send({ error: "请先在手机上确认" });
    if (item.first) {
      if (body(request).confirm !== true) return reply.code(400).send({ error: "首次绑定需要在桌面确认此手机" });
      if (this.devices().length) return reply.code(409).send({ error: "管理员已经绑定，请重新生成二维码" });
      this.save([item.device]);
    } else if (!this.devices().some((device) => device.id === item.device!.id && device.tokenHash === item.device!.tokenHash)) {
      return reply.code(403).send({ error: "此设备已被撤销，请重新登录" });
    }
    this.challenges.delete(item.id); this.scheduleExpiry();
    setSessionCookie(reply, createSessionToken(this.service.sessionSecret));
    this.service.logger.info("pairing", item.first ? "本机管理员手机绑定完成" : "已绑定手机批准桌面登录");
    return { ok: true };
  }
}

export function registerPairing(app: FastifyInstance, service: PlatformService, enabled: boolean, options?: { addresses?: () => string[]; now?: () => number }) {
  const manager = new AdminPairing(service, enabled, options?.addresses, options?.now);
  app.post("/api/pairing/start", (request, reply) => manager.start(request, reply));
  app.post("/api/pairing/poll", (request, reply) => manager.poll(request, reply));
  app.post("/api/pairing/finish", (request, reply) => manager.finish(request, reply));
  app.get("/api/pairing/devices", (request, reply) => {
    if (!authenticateAdmin(request, service)) return reply.code(401).send({ error: "unauthorized" });
    return { enabled, devices: manager.list() };
  });
  app.delete<{ Params: { id: string } }>("/api/pairing/devices/:id", (request, reply) => {
    if (!authenticateAdmin(request, service)) return reply.code(401).send({ error: "unauthorized" });
    if (!localRequest(request, reply)) return;
    if (!manager.revoke(request.params.id)) return reply.code(404).send({ error: "设备不存在" });
    return { ok: true };
  });
  app.addHook("onClose", () => manager.close());
  return manager;
}

function phonePage(nonce: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Coding Hub · 管理员确认</title>
<style nonce="${nonce}">*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:#0c111b;color:#e9effa;font:16px/1.65 system-ui,sans-serif}main{width:min(420px,100%);padding:28px;border:1px solid #35445d;border-radius:22px;background:#151e2c}small{color:#9eafd0;letter-spacing:.13em}h1{font-size:25px;margin:20px 0 10px}p{color:#afbed4;font-size:14px}label{display:block;color:#c7d5ea;font-size:14px}input{display:block;width:100%;padding:13px;margin:8px 0 18px;border:1px solid #526483;border-radius:10px;background:#0d1420;color:white;font:inherit}button{width:100%;padding:13px;border:0;border-radius:10px;background:#88abfa;color:#101b32;font:600 16px system-ui;cursor:pointer}button:disabled{opacity:.5}aside{border-top:1px solid #35445d;margin-top:24px;padding-top:16px;color:#bdc1b3;font-size:12px}[hidden]{display:none!important}#status{white-space:pre-wrap}</style></head>
<body><main><small>CODING HUB / LOCAL PAIRING</small><h1 id="title">正在核对二维码</h1><p id="status" role="status">请稍候…</p><div id="form" hidden><label id="name-label">这台管理员手机的名称<input id="name" value="我的手机" maxlength="40" autocomplete="off"></label><button id="approve">确认绑定</button></div><aside>仅在你自己的电脑上发起并展示的二维码，才应该确认。不要批准聊天、邮件或陌生网页发来的登录二维码。<br>此入口使用局域网 HTTP，仅在可信 Wi-Fi 下操作。此页面不会提供管理员 Token，也不是微信/支付宝账号登录。</aside></main>
<script nonce="${nonce}">
const ticket=location.hash.slice(1);history.replaceState(null,'',location.pathname);const status=document.getElementById('status'),title=document.getElementById('title'),form=document.getElementById('form'),button=document.getElementById('approve');
async function send(action,data){const response=await fetch('/pair/'+action,{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',cache:'no-store',body:JSON.stringify({ticket,...data})});const value=await response.json();if(!response.ok)throw new Error(value.error||'请求失败');return value;}
(async()=>{try{if(!/^[A-Za-z0-9_-]{43}$/.test(ticket))throw new Error('二维码无效，请在电脑上重新生成');const value=await send('inspect',{});title.textContent=value.first?'首次绑定管理员手机':'确认电脑登录';status.textContent=value.first?'完成手机确认后，请回到电脑核对设备名称并完成绑定。以后只有这台已绑定手机才能批准登录。':'已识别绑定设备：'+value.name+'。确定是你本人正在登录电脑吗？';button.textContent=value.first?'确认绑定这台手机':'批准本次电脑登录';document.getElementById('name-label').hidden=!value.first;form.hidden=false;button.onclick=async()=>{button.disabled=true;try{const result=await send('approve',{name:document.getElementById('name').value});title.textContent='手机已确认';status.textContent=result.needsDesktopConfirmation?'请回到电脑点击“绑定并进入控制台”。完成前绑定不会生效。':'已批准，电脑将自动进入控制台。你可以关闭此页。';form.hidden=true;}catch(error){status.textContent=error.message;button.disabled=false;}};}catch(error){title.textContent='暂时无法确认';status.textContent=error.message;}})();
</script></body></html>`;
}
