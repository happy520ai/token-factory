import { useCallback, useEffect, useState } from "react";
import {
  api,
  type Agent2ApiPlugin,
  type Agent2ApiPluginOperation,
  type Agent2ApiReleaseItem,
} from "./api.js";

function operationFrom(value: Record<string, unknown>): Agent2ApiPluginOperation | null {
  const nested = value.operation && typeof value.operation === "object"
    ? (value.operation as Record<string, unknown>)
    : value;
  return typeof nested.id === "string" && nested.id
    ? (nested as unknown as Agent2ApiPluginOperation)
    : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function Agent2ApiPlugins() {
  const [packs, setPacks] = useState<Agent2ApiPlugin[]>([]);
  const [releases, setReleases] = useState<Agent2ApiReleaseItem[] | null>(null);
  const [operation, setOperation] = useState<Agent2ApiPluginOperation | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const data = await api.agent2apiPlugins();
    setPacks(data.packs ?? []);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const poll = async (initial: Record<string, unknown>) => {
    let current = operationFrom(initial);
    if (current) setOperation(current);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await sleep(1000);
      const progress = await api.agent2apiPluginProgress();
      if (progress.operation) {
        current = progress.operation;
        setOperation(current);
        if (current.done || !current.active) break;
      } else if (current && (current.done || !current.active)) {
        break;
      } else if (!current && attempt >= 2) {
        break;
      }
    }
    await load();
  };

  const install = async (id: string) => {
    if (
      !window.confirm(
        `将从插件发布仓库下载并安装「${id}」。插件代码会以当前用户权限运行，请确认来源可信。继续？`,
      )
    ) {
      return;
    }
    setBusy(`install:${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await api.installAgent2ApiPlugin(id);
      setNotice(`已开始安装插件 ${id}，正在下载并校验发布包…`);
      await poll(result);
      setNotice(`插件 ${id} 安装流程结束。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const update = async (id: string) => {
    setBusy(`update:${id}`);
    setError(null);
    setNotice(null);
    try {
      const result = await api.updateAgent2ApiPlugin(id);
      setNotice(`已开始更新插件 ${id}…`);
      await poll(result);
      setNotice(`插件 ${id} 更新流程结束。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (pack: Agent2ApiPlugin) => {
    setBusy(`toggle:${pack.id}`);
    setError(null);
    try {
      await api.enableAgent2ApiPlugin(pack.id, !pack.enabled);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async (pack: Agent2ApiPlugin) => {
    if (!window.confirm(`确定卸载插件「${pack.name}」？依赖该插件的账号/Provider 将不可用。`)) return;
    setBusy(`uninstall:${pack.id}`);
    setError(null);
    try {
      await api.uninstallAgent2ApiPlugin(pack.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const checkReleases = async () => {
    setBusy("release");
    setError(null);
    setNotice(null);
    try {
      const data = await api.agent2apiPluginRelease();
      setReleases(data.plugins ?? []);
      if (data.error) setError(String(data.error));
      else setNotice(`已从发布仓库读取 ${data.plugins?.length ?? 0} 个插件。`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>Agent2API 插件</h3>
          <p className="muted small">
            插件运行在 Agent2API 自己的插件宿主中；这里只调用它的 HTTP API。安装/更新会从插件发布仓库下载，由 Agent2API 校验后加载。
          </p>
        </div>
        <div className="row">
          <button className="secondary" disabled={busy !== null} onClick={() => void load()}>
            刷新已安装
          </button>
          <button className="secondary" disabled={busy !== null} onClick={() => void checkReleases()}>
            {busy === "release" ? "检查中…" : "检查可安装插件（联网）"}
          </button>
        </div>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {operation ? (
        <div className="notice">
          <strong>{operation.action || "plugin"}</strong> {operation.stage || ""}{" "}
          {typeof operation.percent === "number" ? `${Math.round(operation.percent)}%` : ""}
          {operation.version ? ` · v${operation.version}` : ""}
          {operation.error ? <span className="error-text"> · {operation.error}</span> : null}
          {operation.done ? " · 完成" : operation.active ? " · 进行中" : " · 已停止"}
        </div>
      ) : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>插件</th>
              <th>版本</th>
              <th>状态</th>
              <th>Provider</th>
              <th>签名</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {packs.map((pack) => (
              <tr key={pack.id}>
                <td>
                  <div>{pack.name || pack.id}</div>
                  <div className="muted small mono">{pack.id}</div>
                  {pack.error ? <div className="error-text small">{pack.error}</div> : null}
                </td>
                <td>{pack.version || "—"}</td>
                <td>
                  <span className={`badge ${pack.enabled ? "running" : "stopped"}`}>
                    {pack.enabled ? "enabled" : "disabled"}
                  </span>
                </td>
                <td className="small">
                  {(pack.providers ?? []).map((provider) => provider.label || provider.id).join(", ") || "—"}
                </td>
                <td>{pack.signed ? "signed" : "—"}</td>
                <td className="right">
                  <span className="row">
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() => void toggle(pack)}
                    >
                      {pack.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() => void update(pack.id)}
                    >
                      更新
                    </button>
                    <button
                      className="danger small"
                      disabled={busy !== null}
                      onClick={() => void uninstall(pack)}
                    >
                      卸载
                    </button>
                  </span>
                </td>
              </tr>
            ))}
            {packs.length === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  还没有已安装插件。先检查可安装插件，或在原生面板安装本地 ZIP。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {releases ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>可安装插件</th>
                <th>版本</th>
                <th>来源</th>
                <th>说明</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {releases.map((item) => {
                const installed = packs.some((pack) => pack.id === item.id);
                const unavailable = !item.version || Boolean(item.error) || Boolean(item.reason);
                return (
                  <tr key={item.id}>
                    <td>
                      <div>{item.name || item.id}</div>
                      <div className="muted small mono">{item.id}</div>
                    </td>
                    <td>{item.version || "—"}</td>
                    <td>{item.official ? "official" : "third-party"}</td>
                    <td className="small">
                      {item.error || item.reason || item.notes || "—"}
                    </td>
                    <td className="right">
                      <button
                        className="secondary small"
                        disabled={busy !== null || installed || unavailable}
                        onClick={() => void install(item.id)}
                      >
                        {installed ? "已安装" : unavailable ? "不可用" : busy === `install:${item.id}` ? "安装中…" : "安装"}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {releases.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">
                    发布仓库没有返回可安装插件。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
