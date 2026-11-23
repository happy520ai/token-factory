import { useCallback, useEffect, useMemo, useState } from "react";
import AihotPanel from "./AihotPanel.js";
import { api, type BenefitItem, type BenefitsSnapshot } from "./api.js";

type Filter = "all" | "missing" | "partial" | "connected";

function contextText(value: number | null): string {
  if (!value) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

/**
 * 免费额度/福利监控页。
 *
 * 数据来自公开数据源（awesome-free-llm-apis 的 status.json，每日自动健康检查），
 * 由控制面每天同步一次。这一页只做「发现与接入」：注册新账号仍需你本人在平台完成，
 * 拿到 key 之后用「账号」页的注册入口入库。
 */
export default function Benefits() {
  const [data, setData] = useState<BenefitsSnapshot | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [engines, setEngines] = useState<Record<string, "auto" | "magpie" | "agent2api">>({});
  const [tab, setTab] = useState<"providers" | "deals">("providers");

  const load = useCallback(async () => {
    try {
      setData(await api.benefits());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 一键接入：填密钥 → 原生 provider 直接入池，其余自动建自定义 provider；
  // mode="add" 时同 provider 追加轮换账号而不是覆盖旧密钥
  const connect = async (item: BenefitItem, mode: "update" | "add" = "update") => {
    const token = (keys[item.slug] || "").trim();
    if (!token) {
      setError("请先粘贴该平台的 API Key");
      return;
    }
    setConnecting(item.slug);
    setError(null);
    setNotice(null);
    try {
      const result =
        mode === "add"
          ? await api.connectBenefitRotate({
              slug: item.slug,
              token,
              name: item.provider,
              engine: engines[item.slug] ?? "auto",
            })
          : await api.connectBenefit({
              slug: item.slug,
              token,
              name: item.provider,
              engine: engines[item.slug] ?? "auto",
              mode,
            });
      const mode2 =
        result.mode === "native"
          ? "Agent2API 原生"
          : result.mode === "magpie"
            ? "新建 Magpie provider"
            : result.mode === "magpie-existing"
              ? "复用 Magpie provider"
              : result.mode === "custom"
                ? "新建自定义 provider"
                : "复用自定义 provider";
      const action = result.added ? "已追加轮换账号" : "已接入";
      setNotice(
        `${action} ${item.provider} → ${result.engine}（${mode2}，${result.reason}${result.models ? `，拉取 ${result.models} 个模型` : ""}）`,
      );
      setKeys((prev) => ({ ...prev, [item.slug]: "" }));
      await load();
    } catch (e) {
      const message = (e as Error).message;
      // 旧版控制面没有 connect-rotate 路由（404）：明确告知重启，而不是让人误以为覆盖失败
      setError(
        mode === "add" && /404|not found/i.test(message)
          ? "控制面后端还是旧版本：重启 Coding Hub 后「添加轮换」才生效（本次没有改动你的密钥）"
          : message,
      );
    } finally {
      setConnecting(null);
    }
  };

  const refresh = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshBenefits();
      setNotice(`已同步 ${result.count} 家 provider`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refreshModels = async (item: BenefitItem) => {
    setConnecting(item.slug);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshBenefitModels(item.slug);
      setNotice(
        result.models > 0
          ? `${item.provider}：已登记 ${result.models} 个模型`
          : `${item.provider}：上游没有返回模型（检查密钥或上游地址）`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(null);
    }
  };

  const probe = async (item: BenefitItem) => {
    setConnecting(item.slug);
    setError(null);
    setNotice(null);
    try {
      const result = await api.probeBenefit(item.slug);
      setNotice(
        result.status === "ok"
          ? `${item.provider}：验证通过（${result.model}）`
          : `${item.provider}：验证失败（${result.error || "未知原因"}）`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(null);
    }
  };

  const probeAll = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.probeAllBenefits();
      setNotice(`验证完成：通过 ${result.passed}/${result.total}，失败 ${result.failed}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async (item: BenefitItem) => {
    setError(null);
    setNotice(null);
    try {
      await api.dismissBenefit(item.slug);
      setNotice(`已清掉 ${item.provider}（之后同步不再恢复）`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const items = useMemo(() => data?.items ?? [], [data]);
  const counts = useMemo(() => {
    const connected = items.filter((item) => item.poolStatus === "connected").length;
    const partial = items.filter((item) => item.poolStatus === "partial").length;
    return { total: items.length, connected, partial, missing: items.length - connected - partial };
  }, [items]);
  const visible = useMemo(() => items.filter((item) => filter === "all" || item.poolStatus === filter), [
    items,
    filter,
  ]);

  return (
    <section className="stack">
      <div className="row">
        {(
          [
            ["providers", "免费 API Provider"],
            ["deals", "Token 羊毛"],
          ] as Array<["providers" | "deals", string]>
        ).map(([value, label]) => (
          <button
            key={value}
            className={tab === value ? "" : "secondary"}
            onClick={() => setTab(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "deals" ? <AihotPanel /> : null}
      {tab === "providers" ? (
        <>
      <div className="row">
        <h2>免费额度监控</h2>
        <button className="secondary" disabled={busy} onClick={() => void refresh()}>
          {busy ? "同步中…" : "立即同步"}
        </button>
        <button className="secondary" disabled={busy} onClick={() => void probeAll()}>
          全部验证
        </button>
        <span className="muted small">
          {data?.syncedAt ? `上次同步 ${new Date(data.syncedAt).toLocaleString()}` : "尚未同步"} · 数据源
          awesome-free-llm-apis（每小时自动同步）
          {data?.syncError ? ` · 上次失败：${data.syncError}` : ""}
        </span>
      </div>

      <div className="row">
        {(
          [
            ["all", `全部 ${counts.total}`],
            ["missing", `未接入 ${counts.missing}`],
            ["partial", `待补模型 ${counts.partial}`],
            ["connected", `可用 ${counts.connected}`],
          ] as Array<[Filter, string]>
        ).map(([value, label]) => (
          <button
            key={value}
            className={filter === value ? "" : "secondary"}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <div className="panel">
        <div className="panel-head">
          <h3>免费 Provider（{visible.length}）</h3>
          <span className="muted small">
            「可用」= 已接入且有模型；「待补模型」= 有账号但模型清单为空，点「拉取模型」补全后即可调用。
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>平台</th>
                <th>状态</th>
                <th>免费模型</th>
                <th>已登记模型</th>
                <th>上下文</th>
                <th>说明</th>
                <th>你的接入</th>
                <th>入口</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((item: BenefitItem) => (
                <tr key={item.slug}>
                  <td>
                    <div>{item.provider}</div>
                    <div className="muted small">{item.protocols.join(" / ") || "—"}</div>
                  </td>
                  <td>
                    <span className="badge running">{item.status}</span>
                  </td>
                  <td>{item.freeModels || "—"}</td>
                  <td>{item.modelCount < 0 ? <span className="muted small">引擎目录</span> : item.modelCount}</td>
                  <td className="small">{contextText(item.maxContext)}</td>
                  <td className="small">{item.tagline || "—"}</td>
                  <td>
                    {item.poolStatus === "connected" ? (
                      item.probeStatus === "ok" ? (
                        <span className="badge running">可用 · 已验证</span>
                      ) : item.probeStatus === "failed" ? (
                        <span className="badge stopped" title={item.probeError}>
                          验证失败
                        </span>
                      ) : (
                        <span className="badge running">可用 · 待验证</span>
                      )
                    ) : item.poolStatus === "partial" ? (
                      <span className="badge stopped">待补模型</span>
                    ) : (
                      <span className="badge stopped">未接入</span>
                    )}
                    <div className="muted small" style={{ marginTop: 4 }}>
                      {(item.matched ?? []).join(" · ") || "—"}
                    </div>
                  </td>
                  <td className="small">
                    {item.apiKeyUrl ? (
                      <a href={item.apiKeyUrl} target="_blank" rel="noreferrer">
                        获取密钥
                      </a>
                    ) : (
                      "—"
                    )}{" "}
                    {item.baseUrl ? (
                      <a href={item.baseUrl} target="_blank" rel="noreferrer">
                        接口
                      </a>
                    ) : null}
                  </td>
                  <td>
                    <div className="stack">
                      <form
                        className="row"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void connect(item);
                        }}
                      >
                        <select
                          className="small"
                          value={engines[item.slug] ?? "auto"}
                          onChange={(event) =>
                            setEngines((prev) => ({
                              ...prev,
                              [item.slug]: event.target.value as "auto" | "magpie" | "agent2api",
                            }))
                          }
                        >
                          <option value="auto">自动选边</option>
                          <option value="magpie">Magpie</option>
                          <option value="agent2api">Agent2API</option>
                        </select>
                        <input
                          type="password"
                          placeholder={item.poolStatus === "missing" ? "粘贴 API Key" : "新密钥（可选）"}
                          value={keys[item.slug] || ""}
                          onChange={(event) => setKeys((prev) => ({ ...prev, [item.slug]: event.target.value }))}
                        />
                        <button type="submit" disabled={connecting === item.slug || !(keys[item.slug] || "").trim()}>
                          {connecting === item.slug ? "提交中…" : item.poolStatus === "missing" ? "接入" : "更新密钥"}
                        </button>
                        {item.poolStatus !== "missing" ? (
                          <button
                            type="button"
                            className="secondary small"
                            title="同一 provider 再入一个账号，引擎按优先级自动轮换；不覆盖已有密钥"
                            disabled={connecting === item.slug || !(keys[item.slug] || "").trim()}
                            onClick={() => void connect(item, "add")}
                          >
                            {connecting === item.slug ? "提交中…" : "添加轮换"}
                          </button>
                        ) : null}
                      </form>
                      {item.poolStatus === "partial" ? (
                        <button className="secondary small" disabled={connecting === item.slug} onClick={() => void refreshModels(item)}>
                          {connecting === item.slug ? "拉取中…" : "拉取模型"}
                        </button>
                      ) : item.poolStatus === "connected" ? (
                        <button className="secondary small" disabled={connecting === item.slug} onClick={() => void probe(item)}>
                          {connecting === item.slug ? "验证中…" : "验证"}
                        </button>
                      ) : null}
                      <button className="link small" onClick={() => void dismiss(item)}>
                        清掉
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {visible.length === 0 ? (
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
        </>
      ) : null}
    </section>
  );
}
