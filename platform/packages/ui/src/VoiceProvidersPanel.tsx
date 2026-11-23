import { useCallback, useEffect, useState } from "react";
import {
  api,
  type VoiceKeyRecord,
  type VoiceProvidersResponse,
  type VoiceProviderRecord,
} from "./api.js";

function timeOf(value: number | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleString();
}

export default function VoiceProvidersPanel() {
  const [data, setData] = useState<VoiceProvidersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ name: "", protocol: "rime" });

  const load = useCallback(async () => {
    try {
      setData(await api.voiceProviders());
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
    setTimeout(() => setNotice(null), 6000);
  };

  const create = async () => {
    if (!form.name.trim()) {
      setError("名称必填");
      return;
    }
    setBusy("create");
    try {
      await api.createVoiceProvider({ name: form.name.trim(), protocol: form.protocol });
      setForm({ name: "", protocol: form.protocol });
      await load();
      flash("已创建语音提供商");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const addKeys = async (provider: VoiceProviderRecord) => {
    const keys = (draft[provider.id] ?? "")
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (keys.length === 0) return;
    setBusy(`${provider.id}:keys`);
    try {
      const result = await api.addVoiceKeys(provider.id, keys);
      setDraft((current) => ({ ...current, [provider.id]: "" }));
      await load();
      flash(`已录入 ${result.added.length} 把密钥`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const test = async (provider: VoiceProviderRecord, key: VoiceKeyRecord) => {
    setBusy(key.id);
    try {
      const { result } = await api.testVoiceKey({ id: key.id, providerId: provider.id, model: "rime/mistv3" });
      if (result.ok) flash(`${key.masked} 可用（${result.format}，${result.bytes} 字节）`);
      else setError(`${key.masked} 不可用：${result.error}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const removeKey = async (key: VoiceKeyRecord) => {
    if (!window.confirm(`删除密钥 ${key.masked}？`)) return;
    setBusy(key.id);
    try {
      await api.removeVoiceKey(key.id);
      await load();
      flash("已删除密钥");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggleProvider = async (provider: VoiceProviderRecord) => {
    setBusy(provider.id);
    try {
      await api.enableVoiceProvider(provider.id, !provider.enabled);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const removeProvider = async (provider: VoiceProviderRecord) => {
    if (!window.confirm(`删除「${provider.name}」？将同时删除其下 ${provider.keyCount} 把密钥，不可恢复。`)) return;
    setBusy(provider.id);
    try {
      await api.removeVoiceProvider(provider.id);
      await load();
      flash("已删除提供商");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const protocols = data?.protocols ?? [];

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>语音提供商（TTS / ASR 密钥池）</h3>
          <p className="muted small">
            网关把 OpenAI 音频协议翻译成上游协议后直连，密钥加密存在控制面，多把自动轮换。
          </p>
        </div>
        <button className="secondary small" onClick={() => void load()}>
          刷新
        </button>
      </div>
      {error ? <div className="notice error-text">{error}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}

      <div className="notice small">
        <strong>接口</strong>：TTS <code>POST /gw/v1/audio/speech</code>（<code>rime/coda</code> / <code>rime/mistv3</code>）；
        识别 <code>POST /gw/v1/audio/transcriptions</code>（multipart 或原始音频，自动转 16 kHz PCM）。
        {data?.catalog ? (
          <span>
            {" "}Rime 目录：{data.catalog.models} 个模型 / {data.catalog.voices} 个音色 /{" "}
            {data.catalog.languages.join("、")}。
          </span>
        ) : null}
        <br />
        <span className="error-text">
          注意：Rime 没有中文语音，中文 TTS 仍走本机 edge-tts；识别只支持英语和西班牙语。
        </span>
      </div>

      {data?.providers.length === 0 ? (
        <p className="muted">还没有语音提供商，先在下面创建一个。</p>
      ) : null}

      {data?.providers.map((provider) => {
        const descriptor = protocols.find((item) => item.id === provider.protocol);
        return (
          <div key={provider.id} style={{ marginBottom: 16 }}>
            <div className="row" style={{ alignItems: "center", marginBottom: 6 }}>
              <strong>{provider.name}</strong>
              <span className="muted small">{provider.id}</span>
              <span className={`dot ${provider.enabled ? "ok" : "warn"}`} />
              <span className="muted small">{provider.keyCount} 把密钥</span>
              <span style={{ flex: 1 }} />
              <button className="secondary small" disabled={busy !== null} onClick={() => void toggleProvider(provider)}>
                {provider.enabled ? "停用" : "启用"}
              </button>
              <button className="danger small" disabled={busy !== null} onClick={() => void removeProvider(provider)}>
                删除提供商
              </button>
            </div>

            <div className="muted small" style={{ marginBottom: 6 }}>
              模型：
              {descriptor?.models.map((model) => (
                <code key={model.id} style={{ marginRight: 8 }}>
                  {model.id}
                </code>
              ))}
              {descriptor?.stt ? ` · 识别 ${descriptor.sttLanguages.join("/")}` : ""}
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>密钥</th>
                    <th>调用</th>
                    <th>失败</th>
                    <th>最近使用</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {provider.keys.map((key) => (
                    <tr key={key.id}>
                      <td className="mono small">
                        {key.masked}
                        <div className="muted small">{key.label}</div>
                      </td>
                      <td>{key.uses}</td>
                      <td className={key.failures > 0 ? "error-text" : ""}>
                        {key.failures}
                        {key.lastFailureAt ? <div className="muted small">{timeOf(key.lastFailureAt)}</div> : null}
                      </td>
                      <td className="small">{timeOf(key.lastUsedAt)}</td>
                      <td>
                        <div className="row">
                          <button
                            className="secondary small"
                            disabled={busy !== null}
                            onClick={() => void api.enableVoiceKey(key.id, !key.enabled).then(load)}
                          >
                            {key.enabled ? "停用" : "启用"}
                          </button>
                          <button className="secondary small" disabled={busy !== null} onClick={() => void test(provider, key)}>
                            测试
                          </button>
                          <button className="danger small" disabled={busy !== null} onClick={() => void removeKey(key)}>
                            删除
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {provider.keys.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="muted">
                        还没有密钥。
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>

            <div className="row" style={{ marginTop: 6 }}>
              <textarea
                className="small"
                style={{ flex: 1, minHeight: 48 }}
                placeholder="粘贴 API Key，一行一把"
                value={draft[provider.id] ?? ""}
                onChange={(event) => setDraft((current) => ({ ...current, [provider.id]: event.target.value }))}
              />
              <button className="secondary small" disabled={busy !== null} onClick={() => void addKeys(provider)}>
                录入密钥
              </button>
            </div>
          </div>
        );
      })}

      <h4 style={{ margin: "14px 0 6px" }}>新建语音提供商</h4>
      <div className="row wrap">
        <input
          className="small"
          style={{ width: 180 }}
          placeholder="名称（如 Rime）"
          value={form.name}
          onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
        />
        <select
          className="small"
          style={{ width: 160 }}
          value={form.protocol}
          onChange={(event) => setForm((current) => ({ ...current, protocol: event.target.value }))}
        >
          {protocols.length === 0 ? <option value="rime">rime</option> : null}
          {protocols.map((protocol) => (
            <option key={protocol.id} value={protocol.id}>
              {protocol.label}（{protocol.id}）
            </option>
          ))}
        </select>
        <button className="secondary small" disabled={busy !== null} onClick={() => void create()}>
          创建
        </button>
      </div>
    </div>
  );
}
