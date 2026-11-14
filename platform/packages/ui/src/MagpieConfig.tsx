import { useCallback, useEffect, useState } from "react";
import { api, type MagpieState } from "./api.js";

type EditorKind = "provider" | "group" | "agent";

interface Editor {
  kind: EditorKind;
  title: string;
  value: string;
}

const NEW_PROVIDER = JSON.stringify(
  {
    new: true,
    id: "my-provider",
    name: "My Provider",
    chat: "https://api.example.com/v1",
    key: "",
  },
  null,
  2,
);

const NEW_GROUP = JSON.stringify(
  {
    id: "my-group",
    name: "My Group",
    members: [],
  },
  null,
  2,
);

const NEW_AGENT_FIELD = JSON.stringify(
  {
    agent: "agent-id",
    field: "field-name",
    value: "",
  },
  null,
  2,
);

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function objectName(value: Record<string, unknown>): string {
  return text(value.name) || text(value.id) || "(unnamed)";
}

/**
 * GET /api/providers returns view-only fields (`key` and `balanceToken` are
 * masks, not strings). Feeding that object straight back into /api/provider/save
 * fails JSON decoding, so the editor drops the masks and sends blank values,
 * which Magpie treats as "keep the existing secret".
 */
function providerDraft(provider: Record<string, unknown>): Record<string, unknown> {
  const draft: Record<string, unknown> = { ...provider, key: "", balanceToken: "" };
  for (const key of [
    "accessKey",
    "account",
    "stepPlan",
    "move",
    "proxyGone",
    "anonKey",
    "ready",
    "chosen",
    "speaks",
  ]) {
    delete draft[key];
  }
  // GET expands every model into an object; save expects model ids. Keep the
  // models currently switched on so editing a provider doesn't silently drop
  // its picks.
  const models = Array.isArray(provider.models)
    ? [...new Set(
        provider.models
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .filter((item) => item.on !== false)
          .map((item) => text(item.id))
          .filter(Boolean),
      )]
    : [];
  if (models.length > 0) draft.models = models;
  else delete draft.models;
  return draft;
}

export default function MagpieConfig() {
  const [state, setState] = useState<MagpieState | null>(null);
  const [providers, setProviders] = useState<Array<Record<string, unknown>>>([]);
  const [groups, setGroups] = useState<Array<Record<string, unknown>>>([]);
  const [profileName, setProfileName] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [nextState, nextProviders, nextGroups] = await Promise.all([
      api.magpieState(),
      api.magpieProviders(),
      api.magpieGroups(),
    ]);
    setState(nextState);
    setProviders(Array.isArray(nextProviders.providers) ? nextProviders.providers : []);
    setGroups(Array.isArray(nextGroups.groups) ? nextGroups.groups : []);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const act = async (key: string, task: () => Promise<unknown>, message: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await task();
      await load();
      setNotice(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveProfile = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!profileName.trim()) return;
    await act(
      "profile:save",
      () => api.magpieProfile("save", { name: profileName.trim() }),
      `已把当前 Magpie 配置保存为 Profile「${profileName.trim()}」。`,
    );
    setProfileName("");
  };

  const saveEditor = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(editor.value) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("必须是 JSON 对象");
      }
      parsed = value as Record<string, unknown>;
    } catch (e) {
      setError(`JSON 无效：${(e as Error).message}`);
      return;
    }
    if (editor.kind === "agent") {
      const agent = text(parsed.agent);
      const field = text(parsed.field);
      if (!agent || !field) {
        setError("agent 和 field 必填");
        return;
      }
      await act(
        "editor:save",
        () => api.setMagpieAgent(agent, field, parsed.value),
        `已更新 Agent「${agent}」的字段「${field}」。`,
      );
    } else {
      await act(
        "editor:save",
        () => (editor.kind === "provider" ? api.saveMagpieProvider(parsed) : api.saveMagpieGroup(parsed)),
        editor.kind === "provider" ? "供应商配置已提交给 Magpie。" : "路由组已提交给 Magpie。",
      );
    }
    setEditor(null);
  };

  const deleteProvider = async (provider: Record<string, unknown>) => {
    const id = text(provider.id);
    if (!id || !window.confirm(`确定删除 Magpie 供应商「${objectName(provider)}」？`)) return;
    await act("provider:delete", () => api.deleteMagpieProvider(id), `已删除供应商 ${id}。`);
  };

  const deleteGroup = async (group: Record<string, unknown>) => {
    const id = text(group.id);
    if (!id || !window.confirm(`确定删除路由组「${objectName(group)}」？`)) return;
    await act("group:delete", () => api.deleteMagpieGroup(id), `已删除路由组 ${id}。`);
  };

  const profiles = state?.profiles ?? [];
  const agents = state?.agents ?? [];

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>Magpie 配置</h3>
            <p className="muted small">
              通过 Magpie 页面自己的 API 代理配置。Agent 没有创建/删除接口，只能修改已检测到的字段；复杂页面仍可打开原生面板。
            </p>
          </div>
          <button className="secondary" disabled={busy !== null} onClick={() => void load()}>
            刷新
          </button>
        </div>
        {error ? <p className="error-text">{error}</p> : null}
        {notice ? <p className="notice">{notice}</p> : null}
      </div>

      {editor ? (
        <form className="panel" onSubmit={(event) => void saveEditor(event)}>
          <div className="panel-head">
            <div>
              <h3>{editor.title}</h3>
              <p className="muted small">
                提交内容会由 Magpie 自己校验。编辑已有供应商时密钥字段已留空，留空会保留原密钥；填写新值才会替换。
              </p>
            </div>
            <button type="button" className="link" onClick={() => setEditor(null)}>
              关闭
            </button>
          </div>
          <textarea
            className="json-editor"
            value={editor.value}
            onChange={(event) => setEditor({ ...editor, value: event.target.value })}
            spellCheck={false}
          />
          <div className="row">
            <button type="submit" disabled={busy !== null}>
              {busy === "editor:save" ? "提交中…" : "提交给 Magpie"}
            </button>
          </div>
        </form>
      ) : null}

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>Profiles（{profiles.length}）</h3>
            <p className="muted small">Save 会快照 Magpie 当前 Agent 字段/模型列表；Use 会把快照应用回去。</p>
          </div>
          <form className="row" onSubmit={(event) => void saveProfile(event)}>
            <input
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
              placeholder="新 Profile 名称"
            />
            <button type="submit" disabled={busy !== null || !profileName.trim()}>
              保存当前配置
            </button>
          </form>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map((profile, index) => {
                const name = objectName(profile);
                return (
                  <tr key={`${name}:${index}`}>
                    <td>{name}</td>
                    <td className="right">
                      <span className="row">
                        <button
                          className="secondary small"
                          disabled={busy !== null}
                          onClick={() =>
                            void act(
                              `profile:use:${name}`,
                              () => api.magpieProfile("use", { name }),
                              `已应用 Profile「${name}」。`,
                            )
                          }
                        >
                          应用
                        </button>
                        <button
                          className="secondary small"
                          disabled={busy !== null}
                          onClick={() => {
                            const next = window.prompt("新的 Profile 名称", name)?.trim();
                            if (!next || next === name) return;
                            void act(
                              `profile:rename:${name}`,
                              () => api.magpieProfile("rename", { name, to: next }),
                              `已重命名 Profile「${name}」→「${next}」。`,
                            );
                          }}
                        >
                          重命名
                        </button>
                        <button
                          className="danger small"
                          disabled={busy !== null}
                          onClick={() => {
                            if (!window.confirm(`确定删除 Profile「${name}」？`)) return;
                            void act(
                              `profile:delete:${name}`,
                              () => api.magpieProfile("delete", { name }),
                              `已删除 Profile「${name}」。`,
                            );
                          }}
                        >
                          删除
                        </button>
                      </span>
                    </td>
                  </tr>
                );
              })}
              {profiles.length === 0 ? (
                <tr>
                  <td colSpan={2} className="muted">
                    还没有 Profile；填名称后点“保存当前配置”。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>供应商（{providers.length}）</h3>
            <p className="muted small">高级字段以 JSON 编辑；Magpie 负责校验和落盘。</p>
          </div>
          <button
            className="secondary"
            onClick={() =>
              setEditor({ kind: "provider", title: "新增 Magpie 供应商", value: NEW_PROVIDER })
            }
          >
            新增供应商
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>名称</th>
                <th>Preset</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((provider, index) => {
                const id = text(provider.id);
                const signedIn = Boolean(provider.account);
                return (
                  <tr key={`${id}:${index}`}>
                    <td className="mono small">{id || "—"}</td>
                    <td>{objectName(provider)}</td>
                    <td className="small">{text(provider.preset) || "—"}</td>
                    <td className="right">
                      {signedIn ? (
                        <span className="muted small">已登录账号，请在原生面板管理</span>
                      ) : (
                        <span className="row">
                          <button
                            className="secondary small"
                            onClick={() =>
                              setEditor({
                                kind: "provider",
                                title: `编辑供应商 ${id || objectName(provider)}`,
                                value: JSON.stringify(providerDraft(provider), null, 2),
                              })
                            }
                          >
                            编辑
                          </button>
                          <button className="danger small" onClick={() => void deleteProvider(provider)}>
                            删除
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {providers.length === 0 ? (
                <tr>
                  <td colSpan={4} className="muted">
                    还没有供应商；可新增，或到原生面板使用预设。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>路由组（{groups.length}）</h3>
            <p className="muted small">对应 Magpie 的 group 路由；保存后以 <code>group/&lt;id&gt;</code> 出现在模型目录。</p>
          </div>
          <button
            className="secondary"
            onClick={() => setEditor({ kind: "group", title: "新增 Magpie 路由组", value: NEW_GROUP })}
          >
            新增路由组
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>名称</th>
                <th>成员</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group, index) => {
                const id = text(group.id);
                const members = Array.isArray(group.members) ? group.members.length : 0;
                return (
                  <tr key={`${id}:${index}`}>
                    <td className="mono small">{id || "—"}</td>
                    <td>{objectName(group)}</td>
                    <td>{members}</td>
                    <td className="right">
                      <span className="row">
                        <button
                          className="secondary small"
                          onClick={() =>
                            setEditor({
                              kind: "group",
                              title: `编辑路由组 ${id || objectName(group)}`,
                              value: JSON.stringify(group, null, 2),
                            })
                          }
                        >
                          编辑
                        </button>
                        <button className="danger small" onClick={() => void deleteGroup(group)}>
                          删除
                        </button>
                      </span>
                    </td>
                  </tr>
                );
              })}
              {groups.length === 0 ? (
                <tr>
                  <td colSpan={4} className="muted">
                    还没有路由组。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>Agents（{agents.length}）</h3>
            <p className="muted small">Magpie 自动检测 Agent；没有创建接口。可修改已存在的字段或重新扫描。</p>
          </div>
          <button
            className="secondary"
            disabled={busy !== null}
            onClick={() =>
              void act("agents:rescan", () => api.rescanMagpieAgents(), "已触发 Magpie 重新扫描 Agent。")
            }
          >
            重新扫描
          </button>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>名称</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((agent, index) => {
                const id = text(agent.id) || text(agent.agent);
                return (
                  <tr key={`${id}:${index}`}>
                    <td className="mono small">{id || "—"}</td>
                    <td>{objectName(agent)}</td>
                    <td className="right">
                      <button
                        className="secondary small"
                        onClick={() => {
                          let template = NEW_AGENT_FIELD;
                          try {
                            const parsed = JSON.parse(NEW_AGENT_FIELD) as Record<string, unknown>;
                            parsed.agent = id;
                            template = JSON.stringify(parsed, null, 2);
                          } catch {
                            template = NEW_AGENT_FIELD;
                          }
                          setEditor({ kind: "agent", title: `修改 Agent ${id} 的字段`, value: template });
                        }}
                      >
                        编辑字段
                      </button>
                    </td>
                  </tr>
                );
              })}
              {agents.length === 0 ? (
                <tr>
                  <td colSpan={3} className="muted">
                    还没有检测到 Agent。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
