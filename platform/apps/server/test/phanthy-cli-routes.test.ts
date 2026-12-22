import assert from "node:assert/strict";
import { test } from "node:test";
import { AddressInfo } from "node:net";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { CCodeManager } from "../src/ccode.js";
import { registerCCodeRoutes } from "../src/ccode-routes.js";
import type { CCodeProcess, CCodeRuntime } from "../src/ccode-runtime.js";

class FakeProcess implements CCodeProcess {
  killed = false;
  write(_data: string): void {}
  resize(_cols: number, _rows: number): void {}
  kill(): void { this.killed = true; }
  onData(_listener: (data: string) => void): { dispose(): void } { return { dispose() {} }; }
  onExit(_listener: (event: { exitCode: number | null }) => void): { dispose(): void } { return { dispose() {} }; }
}

test("Phanthy CLI prefix retains authenticated route/session contract", async () => {
  const child = new FakeProcess();
  const runtime = {
    status: async () => ({ version: "PCL test", model: "native", installed: true, terminalInstalled: true, configured: true, managedAccount: { id: "pcl-local", label: "PCL" }, ready: true, issues: [], home: "/tmp/home", workspace: "/tmp/work" }),
    connect: async () => {},
    spawn: async () => ({ process: child, secrets: [] }),
  } as unknown as CCodeRuntime;
  const manager = new CCodeManager(runtime);
  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket);
  registerCCodeRoutes(app, {
    manager,
    authorize: (request) => request.headers.authorization ? String(request.headers.authorization) : null,
    publicOrigin: "http://console.test",
    prefix: "/api/phanthy/cli",
  });
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/api/phanthy/cli`;
    const unauthorized = await fetch(`${base}/status`);
    assert.equal(unauthorized.status, 401);
    const headers = { authorization: "owner-a", origin: "http://console.test", "content-type": "application/json" };
    const status = await fetch(`${base}/status`, { headers });
    assert.equal(status.status, 200);
    assert.equal((await status.json() as { ready: boolean }).ready, true);
    const created = await fetch(`${base}/sessions`, { method: "POST", headers, body: JSON.stringify({ cols: 80, rows: 24, title: "PCL CLI" }) });
    assert.equal(created.status, 201);
    const session = await created.json() as { id: string; title: string; status: string };
    assert.equal(session.title, "PCL CLI");
    assert.equal(session.status, "running");
    const closed = await fetch(`${base}/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE", headers: { authorization: "owner-a", origin: "http://console.test" } });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json() as { ok: boolean }).ok, true);
    assert.equal(child.killed, true);
  } finally {
    await app.close();
  }
});
