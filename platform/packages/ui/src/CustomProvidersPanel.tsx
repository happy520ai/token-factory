import { useCallback, useEffect, useState } from "react";
import { api, type CustomProvider } from "./api.js";

function modelIds(provider: CustomProvider): string[] {
  return (provider.models ?? [])
    .map((item) => (typeof item === "string" ? item : String(item?.id ?? "")))
    .filter(Boolean);
}

export default function CustomProvidersPanel() {
  const [providers, setProviders] = useState<CustomProvider[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", baseUrl: "", apiKey: "", models: "" });
  const [draftModels, setDraftModels] = useState<Record<string, string>>({});
  const [draftKey, setDraftKey] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const data = await api.customProviders();
      setProviders(data.providers);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const flash = (message: string): void => {
    setNotice(message);
    setTimeout(() => setNotice(null), 5000);
  };

  const create = async () => {
    if (!form.name.trim() || !form.baseUrl.trim()) {
      setError("名称和 Base URL 必填");
      return;
    }
    setBusy("create");
    try {
      const models = form.models
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean)
        .map((id) => ({ id, enabled: true, reasoning: "" }));
      await api.createCustomProvider({
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        apiKey: form.apiKey.trim(),
      });
      if (models.length) {
        const data = await api.customProviders();
        const created = data.providers.find(
          (item) => item.name === form.name.trim() && item.baseUrl === form.baseUrl.trim(),
        );
        if (created) await api.saveCustomModels(created.id, models);
      }
      setForm({ name: "", baseUrl: "", apiKey: "", models: "" });
      await load();
      flash("已创建自定义提供商");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addKey = async (provider: CustomProvider) => {
    const key = (draftKey[provider.id] ?? "").trim();
    if (!key) return;
    setBusy(`${provider.id}:key`);
    try {
      await api.addCustomAccount({
        provider: provider.id,
        apiKey: key,
        name: `${provider.name}-${(provider.accountCount ?? 0) + 1}`,
      });
      setDraftKey((current) => ({ ...current, [provider.id]: "" }));
      await load();
      flash(`已给「${provider.name}」追加一把 key`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const fetchModels = async (provider: CustomProvider) => {
    setBusy(`${provider.id}:fetch`);
    try {
      const data = await api.fetchCustomModels(provider.id);
      setDraftModels((current) => ({ ...current, [provider.id]: data.models.join("\n") }));
      flash(`拉到 ${data.models.length} 个模型，确认后点「保存模型」`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveModels = async (provider: CustomProvider) => {
    const text = draftModels[provider.id] ?? modelIds(provider).join("\n");
    const models = text
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((id) => ({ id, enabled: true, reasoning: "" }));
    setBusy(`${provider.id}:models`);
    try {
      await api.saveCustomModels(provider.id, models);
      await load();
      flash(`已保存「${provider.name}」的 ${models.length} 个模型`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (provider: CustomProvider) => {
    if (!window.confirm(`删除「${provider.name}」？将同时删除其下 ${provider.accountCount ?? 0} 个账号，不可恢复。`)) return;
    setBusy(`${provider.id}:remove`);
    try {
      await api.removeCustomProvider(provider.id);
      await load();
      flash(`已删除「${provider.name}」`);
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
          <h3>自定义提供商（密钥池）</h3>
          <p className="muted small">
            一家提供商可挂多把 key，由引擎按优先级轮换。改动立即对网关生效。
          </p>
        </div>
        <button className="secondary small" onClick={() => void load()}>
          刷新
        </button>
      </div>
      {error ? <div className="notice error-text">{error}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>名称</th>
              <th>Base URL</th>
              <th>账号</th>
              <th>模型</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((provider) => (
              <tr key={provider.id}>
                <td>
                  <div>{provider.name}</div>
                  <div className="muted small">{provider.id}</div>
                </td>
                <td className="mono small">{provider.baseUrl}</td>
                <td>{provider.accountCount ?? 0}</td>
                <td>{modelIds(provider).length}</td>
                <td>
                  <div className="row">
                    <input
                      className="small"
                      style={{ width: 180 }}
                      placeholder="追加 API Key"
                      value={draftKey[provider.id] ?? ""}
                      onChange={(event) =>
                        setDraftKey((current) => ({ ...current, [provider.id]: event.target.value }))
                      }
                    />
                    <button className="secondary small" disabled={busy !== null} onClick={() => void addKey(provider)}>
                      追加
                    </button>
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() => void fetchModels(provider)}
                    >
                      拉取模型
                    </button>
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() => void saveModels(provider)}
                    >
                      保存模型
                    </button>
                    <button className="danger small" disabled={busy !== null} onClick={() => void remove(provider)}>
                      删除
                    </button>
                  </div>
                  <textarea
                    className="small"
                    style={{ width: "100%", marginTop: 6, minHeight: 56 }}
                    placeholder="模型清单（每行一个，留空则保持现有）"
                    value={draftModels[provider.id] ?? modelIds(provider).join("\n")}
                    onChange={(event) =>
                      setDraftModels((current) => ({ ...current, [provider.id]: event.target.value }))
                    }
                  />
                </td>
              </tr>
            ))}
            {providers.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted">
                  还没有自定义提供商。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <h4 style={{ margin: "14px 0 6px" }}>新建提供商</h4>
      <div className="row wrap">
        <input
          className="small"
          style={{ width: 160 }}
          placeholder="名称（如 My Provider）"
          value={form.name}
          onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
        />
        <input
          className="small"
          style={{ width: 280 }}
          placeholder="Base URL（如 https://example.com/v1）"
          value={form.baseUrl}
          onChange={(event) => setForm((current) => ({ ...current, baseUrl: event.target.value }))}
        />
        <input
          className="small"
          style={{ width: 220 }}
          placeholder="第一把 API Key"
          value={form.apiKey}
          onChange={(event) => setForm((current) => ({ ...current, apiKey: event.target.value }))}
        />
        <input
          className="small"
          style={{ width: 260 }}
          placeholder="模型（逗号分隔，可稍后拉取）"
          value={form.models}
          onChange={(event) => setForm((current) => ({ ...current, models: event.target.value }))}
        />
        <button className="secondary small" disabled={busy !== null} onClick={() => void create()}>
          创建
        </button>
      </div>
    </div>
  );
}
