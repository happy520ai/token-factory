import { useEffect, useState, type FormEvent } from "react";
import { api, type OnboardCapability } from "./api.js";

export const ASTUDIO_ONBOARD_PATH = "/onboard/astudio";
const PROVIDER = "astudio";

export default function AStudioOnboardPage() {
  const [capability, setCapability] = useState<OnboardCapability | null>(null);
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ accountId: string; updated: boolean } | null>(null);

  async function loadCapability() {
    setLoading(true);
    setError("");
    try {
      const { capabilities } = await api.onboardCapabilities();
      const next = capabilities.find((item) => item.providerId === PROVIDER && item.mode === "token");
      if (!next) throw new Error("当前引擎未提供 AStudio 令牌接入。");
      setCapability(next);
    } catch {
      setCapability(null);
      setError("无法确认 AStudio 接入状态，请检查控制台登录和 Agent2API 引擎后重试。");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadCapability(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credential = token.trim();
    if (loading || busy || !credential || !capability || result) return;
    setBusy(true);
    setError("");
    setToken("");
    try {
      const saved = await api.onboardWithToken({ provider: PROVIDER, token: credential, name: "科大讯飞 AStudio" });
      if (!saved.accountId) {
        setError("引擎未返回账号编号。请先回控制台核对账号，不要直接重复提交。");
        return;
      }
      setResult(saved);
    } catch {
      setError("未能确认保存结果。请先回控制台核对账号状态，并确认凭证类型后再试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="astudio-onboard stack">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">CH</span>
        <div><strong>Coding Hub</strong><small>本地账号托管</small></div>
      </div>
      <section className="panel stack" aria-labelledby="astudio-title">
        <header>
          <h1 id="astudio-title">科大讯飞 AStudio 托管</h1>
          <p className="muted">这是 Coding Hub 的凭证接入页，不是讯飞官方授权页。旧网页登录已停用。</p>
        </header>
        <p>
          仅填写你已有、明确可用于第三方接入的 AStudio 令牌。请勿输入讯飞账号密码、短信验证码、浏览器 Cookie 或通用星火 API Key。
          没有接入令牌时，请先查看 <a href="https://agent.xfyun.cn/studio-guide/quickstart" target="_blank" rel="noreferrer">AStudio 官方快速入门</a>；普通客户端登录不会自动完成托管。
        </p>
        {loading ? <p role="status" className="muted">正在查询接入状态…</p> : null}
        {capability && !result ? (
          <>
            <p className="muted">引擎已登记 {capability.count} 个 AStudio 账号。若已有启用账号，提交会更新其令牌，而不是新增账号。</p>
            <form className="stack" autoComplete="off" onSubmit={submit}>
              <label className="field">
                AStudio 接入令牌
                <input type="password" value={token} onChange={(event) => setToken(event.target.value)}
                  autoComplete="off" spellCheck={false} required disabled={busy} />
              </label>
              <div className="row">
                <button type="submit" disabled={busy || !token.trim()}>{busy ? "正在保存…" : "保存到 Coding Hub"}</button>
              </div>
            </form>
          </>
        ) : null}
        {error ? <p role="alert" className="error-text">{error}</p> : null}
        {!capability && !loading ? <div><button className="secondary" onClick={() => void loadCapability()}>重新查询</button></div> : null}
        {result ? (
          <p role="status" className="notice">
            账号{result.updated ? "已更新" : "已登记"}：<code>{result.accountId}</code>。此步骤不验证凭证有效性或网关调用。
          </p>
        ) : null}
      </section>
      <a href="/">返回 Coding Hub</a>
    </main>
  );
}
