import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ModelMapping } from "./api.js";

interface FormState {
  provider: string;
  target: string;
  alias: string;
}

const EMPTY_FORM: FormState = { provider: "", target: "", alias: "" };

function deletable(mapping: ModelMapping): { ok: boolean; reason: string } {
  if (mapping.provider.startsWith("custom-")) {
    return { ok: false, reason: "自定义提供商的映射请在 Agent2API 面板管理" };
  }
  if (mapping.alias === mapping.target || mapping.isDefault) {
    return { ok: false, reason: "默认绑定不能删除，只能关闭开关" };
  }
  return { ok: true, reason: "" };
}

export default function ModelMappingsPanel() {
  const [mappings, setMappings] = useState<ModelMapping[] | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const data = await api.agent2apiModelMappings();
    setMappings(data.mappings);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const visible = useMemo(() => {
    const rows = [...(mappings ?? [])].sort((a, b) =>
      `${a.provider}/${a.alias}`.localeCompare(`${b.provider}/${b.alias}`),
    );
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return rows;
    return rows.filter((row) =>
      `${row.alias} ${row.target} ${row.provider}`.toLowerCase().includes(keyword),
    );
  }, [mappings, filter]);

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    const provider = form.provider.trim();
    const target = form.target.trim();
    const alias = form.alias.trim();
    if (!provider || !target || !alias) {
      setError("Provider、目标模型、别名都要填写");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.addAgent2ApiModelMapping({ provider, target, alias });
      await load();
      setNotice(`已添加 ${alias} → ${provider}/${target}，下一次请求即生效。`);
      setForm(EMPTY_FORM);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = (mapping: ModelMapping) => {
    if (!deletable(mapping).ok) return;
    const label = `${mapping.alias} → ${mapping.provider}/${mapping.target}`;
    if (!window.confirm(`确定删除映射「${label}」？`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    void (async () => {
      try {
        await api.removeAgent2ApiModelMapping({
          provider: mapping.provider,
          target: mapping.target,
          alias: mapping.alias,
        });
        await load();
        setNotice(`已删除「${label}」。`);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>模型别名</h3>
          <p className="muted small">
            上游改名或下线后，把旧模型名映射到现有模型（例如 hy4free → workbuddy/hy4std）。添加后立即对所有客户端生效，无需重启引擎或修改客户端配置；别名会出现在模型目录里。
          </p>
        </div>
        <input
          value={filter}
          placeholder="筛选别名 / 模型 / Provider"
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <form className="row wrap" onSubmit={(event) => void add(event)}>
        <label className="field">
          Provider
          <input
            value={form.provider}
            onChange={(event) => setForm({ ...form, provider: event.target.value })}
            placeholder="例如 workbuddy"
          />
        </label>
        <label className="field">
          目标模型
          <input
            value={form.target}
            onChange={(event) => setForm({ ...form, target: event.target.value })}
            placeholder="上游真实模型 ID，例如 hy4std"
          />
        </label>
        <label className="field">
          别名（对外名）
          <input
            value={form.alias}
            onChange={(event) => setForm({ ...form, alias: event.target.value })}
            placeholder="客户端继续使用的名字，例如 hy4free"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "提交中…" : "添加映射"}
        </button>
      </form>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>别名</th>
              <th>目标模型</th>
              <th>Provider</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((mapping) => {
              const state = deletable(mapping);
              return (
                <tr key={`${mapping.provider}/${mapping.alias}/${mapping.target}`}>
                  <td className="mono">{mapping.alias}</td>
                  <td className="mono">{mapping.target}</td>
                  <td className="small">{mapping.provider}</td>
                  <td>
                    {mapping.dangling ? (
                      <span className="badge failed">目标缺失</span>
                    ) : (
                      <span className={`badge ${mapping.enabled ? "running" : "stopped"}`}>
                        {mapping.enabled ? "启用" : "停用"}
                      </span>
                    )}
                  </td>
                  <td className="right">
                    <button
                      className="danger small"
                      disabled={busy || !state.ok}
                      title={state.ok ? "删除这条映射" : state.reason}
                      onClick={() => remove(mapping)}
                    >
                      删除
                    </button>
                  </td>
                </tr>
              );
            })}
            {(mappings?.length ?? 0) === 0 ? (
              <tr>
                <td colSpan={5} className="muted">
                  引擎还没有任何模型映射。
                </td>
              </tr>
            ) : visible.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted">
                  没有符合筛选条件的映射。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <p className="muted small">
        共 {(mappings?.length ?? 0)} 条映射，显示 {visible.length} 条。带“默认绑定”的原 ID 不能删除，只能由引擎关闭；自定义提供商（custom-*）的映射在 Agent2API 面板维护。
      </p>
    </div>
  );
}
