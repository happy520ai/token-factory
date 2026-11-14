import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AihotDeal, type AihotSnapshot, type OnboardCapability } from "./api.js";

const KIND_LABEL: Record<string, string> = {
  daily: "每日",
  monthly: "每月",
  once: "一次性",
  limited: "限时",
  free: "免费",
};

/**
 * AIHOT「Token 羊毛」面板 + 一键接入。
 *
 * 闭环：看到活动 → 点「接入」→（OAuth 的话弹出授权链接 / 令牌的话粘贴 key）
 *      → 账号落池 → 立刻能在网关 pool/ 调用。
 * 已在池子里的 provider 直接标出账号数。
 */
export default function AihotPanel() {
  const [data, setData] = useState<AihotSnapshot | null>(null);
  const [caps, setCaps] = useState<OnboardCapability[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [onlyPool, setOnlyPool] = useState(false);
  const [query, setQuery] = useState("");
  const [token, setToken] = useState<Record<string, string>>({});
  const [oauthUrl, setOauthUrl] = useState<{ url: string; provider: string; label: string } | null>(null);
  const [oauthNote, setOauthNote] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const load = useCallback(async () => {
    try {
      const [snapshot, capability] = await Promise.all([api.aihotDeals(), api.onboardCapabilities()]);
      setData(snapshot);
      setCaps(capability.capabilities);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshAihotDeals();
      setNotice(`已同步 ${result.count} 条羊毛`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** 一键接入：OAuth 走授权链接，令牌走粘贴框。 */
  const connect = async (deal: AihotDeal) => {
    if (!deal.providerId) {
      setError(`${deal.provider} 不在引擎支持的清单里，只能看活动页自行注册`);
      return;
    }
    setWorking(deal.providerId);
    setError(null);
    setNotice(null);
    try {
      const started = await api.onboardStart(deal.providerId);
      if (started.mode === "oauth" && started.authUrl) {
        setOauthUrl({ url: started.authUrl, provider: deal.providerId, label: started.label });
        setOauthNote(started.instructions ?? "在打开的页面里完成授权，完成后自动入库");
        // 轮询到落库
        const state = started.state;
        if (state) {
          stopPolling();
          timer.current = setInterval(async () => {
            try {
              const status = await api.onboardStatus(state);
              if (status.pending) return;
              stopPolling();
              if (status.accountId) {
                setOauthNote(`${started.label} 已接入（账号 ${status.accountId}）`);
                setOauthUrl(null);
                await load();
              } else {
                setOauthNote(`未完成：${status.error ?? "未知原因"}`);
              }
            } catch (e) {
              stopPolling();
              setOauthNote(`状态查询失败：${(e as Error).message}`);
            }
          }, 2000);
        }
      } else {
        setNotice(`${started.label} 走「粘贴令牌」方式：在下方输入框粘贴 API Key`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const submitToken = async (deal: AihotDeal) => {
    const value = (token[deal.providerId] || "").trim();
    if (!value) {
      setError("请先粘贴 API Key");
      return;
    }
    setWorking(deal.providerId);
    setError(null);
    setNotice(null);
    try {
      const result = await api.onboardWithToken({
        provider: deal.providerId,
        token: value,
        name: deal.provider,
      });
      setNotice(
        `${deal.provider} ${result.updated ? "密钥已更新" : "已接入"}（账号 ${result.accountId}），现在就能在网关 pool/ 调用`,
      );
      setToken((prev) => ({ ...prev, [deal.providerId]: "" }));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setWorking(null);
    }
  };

  const items = useMemo(() => {
    const all = data?.items ?? [];
    const text = query.trim().toLowerCase();
    return all.filter((deal) => {
      if (onlyPool && !deal.inPool) return false;
      if (!text) return true;
      return (
        deal.title.toLowerCase().includes(text) ||
        deal.provider.toLowerCase().includes(text) ||
        deal.detail.toLowerCase().includes(text)
      );
    });
  }, [data, onlyPool, query]);

  const stats = useMemo(() => {
    const all = data?.items ?? [];
    return {
      total: all.length,
      inPool: all.filter((d) => d.inPool).length,
      expired: all.filter((d) => d.expired).length,
    };
  }, [data]);

  const capOf = (providerId: string) => caps.find((cap) => cap.providerId === providerId);

  return (
    <section className="stack">
      <div className="row">
        <h2>Token 羊毛</h2>
        <button className="secondary" disabled={busy} onClick={() => void refresh()}>
          {busy ? "同步中…" : "立即同步"}
        </button>
        <input
          type="search"
          placeholder="搜索平台或活动…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className={onlyPool ? "" : "secondary"} onClick={() => setOnlyPool((v) => !v)}>
          只看池内平台（{stats.inPool}）
        </button>
        <span className="muted small">
          {data?.syncedAt ? `上次同步 ${new Date(data.syncedAt).toLocaleString()}` : "尚未同步"} · 来源 aihot.news
        </span>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {oauthUrl ? (
        <div className="panel">
          <h4>完成 {oauthUrl.label} 授权</h4>
          <p>
            <a href={oauthUrl.url} target="_blank" rel="noreferrer">
              点击打开授权页
            </a>
          </p>
          <p className="muted small">{oauthNote}</p>
        </div>
      ) : null}

      <div className="panel">
        <div className="panel-head">
          <h3>免费额度活动（{items.length}）</h3>
          <span className="muted small">
            池内平台 {stats.inPool} 家 · 已过期 {stats.expired} 条 · 接入方式按引擎能力自动选择
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>平台</th>
                <th>类型</th>
                <th>活动</th>
                <th>额度</th>
                <th>有效期</th>
                <th>条件</th>
                <th>你的池</th>
                <th>接入</th>
                <th>活动页</th>
              </tr>
            </thead>
            <tbody>
              {items.map((deal: AihotDeal) => {
                const cap = deal.onboardable && deal.providerId ? capOf(deal.providerId) : undefined;
                const tokenMode = cap?.mode === "token";
                return (
                  <tr key={deal.id}>
                    <td>
                      <div>{deal.provider}</div>
                      {deal.models.length ? (
                        <div className="muted small">{deal.models.slice(0, 2).join("、")}</div>
                      ) : null}
                    </td>
                    <td className="small">{KIND_LABEL[deal.kind] || deal.kind}</td>
                    <td className="small">
                      <div>{deal.title}</div>
                      {deal.tags.length ? <div className="muted small">{deal.tags.join(" · ")}</div> : null}
                    </td>
                    <td className="small">
                      {deal.face || deal.label || "—"}
                      {deal.yuan != null && deal.yuan > 0 ? (
                        <div className="muted small">≈ ¥{deal.yuan}</div>
                      ) : null}
                    </td>
                    <td className="small">
                      {deal.validity || (deal.endsAt ? `至 ${deal.endsAt.slice(0, 10)}` : "—")}
                    </td>
                    <td className="small">
                      {deal.realName ? "需实名 " : ""}
                      {deal.clientOnly ? "仅客户端 " : ""}
                      {deal.desktopOnly ? "仅桌面端 " : ""}
                      {deal.studentOnly ? "仅学生 " : ""}
                      {!deal.realName && !deal.clientOnly && !deal.desktopOnly && !deal.studentOnly
                        ? "无限制"
                        : ""}
                    </td>
                    <td>
                      {deal.inPool ? (
                        <span className="badge running">池内 {deal.accountCount}</span>
                      ) : deal.onboardable ? (
                        <span className="badge stopped">可接入</span>
                      ) : (
                        <span className="muted small">—</span>
                      )}
                    </td>
                    <td>
                      {deal.inPool ? (
                        <span className="muted small">—</span>
                      ) : !deal.onboardable ? (
                        <a href={deal.url} target="_blank" rel="noreferrer" className="small">
                          去官网领
                        </a>
                      ) : tokenMode ? (
                        <form
                          className="row"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void submitToken(deal);
                          }}
                        >
                          <input
                            type="password"
                            placeholder="API Key"
                            value={token[deal.providerId] || ""}
                            onChange={(event) =>
                              setToken((prev) => ({ ...prev, [deal.providerId]: event.target.value }))
                            }
                          />
                          <button type="submit" disabled={working === deal.providerId}>
                            {working === deal.providerId ? "提交中…" : "接入"}
                          </button>
                        </form>
                      ) : (
                        <button
                          className="secondary small"
                          disabled={working === deal.providerId}
                          onClick={() => void connect(deal)}
                        >
                          {working === deal.providerId ? "发起中…" : "授权接入"}
                        </button>
                      )}
                    </td>
                    <td className="small">
                      {deal.url ? (
                        <a href={deal.url} target="_blank" rel="noreferrer">
                          活动页
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                );
              })}
              {items.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted small">
                    没有符合条件的条目。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
