import { useCallback, useEffect, useState } from "react";
import { api, type SnowManagedAccount } from "./api.js";

export default function SnowAccountsPanel() {
  const [accounts, setAccounts] = useState<SnowManagedAccount[]>([]);
  const [label, setLabel] = useState("");
  const [userIdText, setUserIdText] = useState("");
  const [accessToken, setAccessToken] = useState("");
  const [inferenceApiKey, setInferenceApiKey] = useState("");
  const [reuseSavedToken, setReuseSavedToken] = useState(false);
  const linkableAccounts = accounts.filter((account) => account.hasAccessToken && (!account.providerId || account.providerId === "unlinked") && (!account.engineAccountId || account.engineAccountId === "unlinked"));
  const selectedAccount = reuseSavedToken ? linkableAccounts.find((account) => account.userId === Number(userIdText.trim())) : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [migrationResult, setMigrationResult] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.snowAccounts();
      setAccounts(result.accounts);
      setError(null);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const add = async () => {
    const userId = Number(userIdText.trim());
    if (!Number.isSafeInteger(userId) || userId <= 0 || !label.trim() || (!reuseSavedToken && !accessToken) || !inferenceApiKey) {
      setError("请填写账号标签、Snow userId、推理 API Key；新账号还需要系统访问令牌");
      return;
    }
    if (reuseSavedToken && !selectedAccount) {
      setError("请选择一个已加密保存且尚未关联调用池的 Snow 账号");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.addSnowAccount({
        userId,
        label: label.trim(),
        ...(reuseSavedToken ? {} : { accessToken }),
        inferenceApiKey,
      });
      setLabel("");
      setUserIdText("");
      setAccessToken("");
      setInferenceApiKey("");
      setReuseSavedToken(false);
      setNotice(`账号已接入；推理模型仅启用 ${result.modelRestrictedTo}。`);
      await load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const migrateLegacy = async () => {
    if (!window.confirm("导入本地旧 Snow 签到账号？系统会逐账号验证 userId 并加密写入 Coding Hub；默认保留原 JSON，同时保留一份加密备份。继续吗？")) return;
    setBusy(true);
    setError(null);
    setMigrationResult(null);
    try {
      const result = await api.migrateLegacySnowAccounts();
      setMigrationResult(`迁移并验证 ${result.migrated} 个账号；原始文件${result.sourceRemoved ? "已删除" : "保留"}，加密备份已保留。`);
      await load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (account: SnowManagedAccount) => {
    if (!window.confirm(`解除 Snow 账号「${account.label}」托管？将同时从 Snow 密钥池移除对应调用 Key。`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.removeSnowAccount(account.userId);
      setNotice(`已解除账号「${account.label}」托管。`);
      await load();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>Snow Router 全托管账号</h3>
          <p className="muted small">网站签到凭证由 Coding Hub 加密保管；调用 API Key 独立进入 Agent2API 密钥池。</p>
        </div>
        <button className="secondary small" disabled={busy} onClick={() => void load()}>刷新</button>
      </div>
      {error ? <div className="notice error-text">{error}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}
      {migrationResult ? <div className="notice">{migrationResult}</div> : null}
      <div className="table-wrap">
        <table>
          <thead><tr><th>账号标签</th><th>Snow userId</th><th>签到凭证</th><th>调用池</th><th>操作</th></tr></thead>
          <tbody>
            {accounts.map((account) => (
              <tr key={account.userId}>
                <td>{account.label}</td>
                <td className="mono">{account.userId}</td>
                <td>{account.hasAccessToken ? "已加密保存" : "缺少"}</td>
                <td>{account.engineAccountId ? "claude-fable-5-2" : "未关联"}</td>
                <td><button className="danger small" disabled={busy || accounts.length <= 1} onClick={() => void remove(account)}>移除账号</button></td>
              </tr>
            ))}
            {accounts.length === 0 ? <tr><td colSpan={5} className="muted">还没有托管的 Snow 账号。</td></tr> : null}
          </tbody>
        </table>
      </div>
      <h4 style={{ margin: "14px 0 6px" }}>接入新账号</h4>
      <div className="row wrap">
        <label className="row small"><input type="checkbox" checked={reuseSavedToken} disabled={busy || linkableAccounts.length === 0} onChange={(event) => { setReuseSavedToken(event.target.checked); setUserIdText(""); setAccessToken(""); }} />复用已加密保存的未关联账号</label>
        {reuseSavedToken ? (
          <select className="small" value={userIdText} onChange={(event) => { setUserIdText(event.target.value); const account = linkableAccounts.find((row) => row.userId === Number(event.target.value)); if (account && !label) setLabel(account.label); }}>
            <option value="">选择已有账号</option>
            {linkableAccounts.map((account) => <option key={account.userId} value={account.userId}>{account.label} · {account.userId}</option>)}
          </select>
        ) : <input className="small" inputMode="numeric" placeholder="Snow userId" value={userIdText} onChange={(event) => setUserIdText(event.target.value)} />}
        <input className="small" placeholder="本地标签（不含凭证）" value={label} onChange={(event) => setLabel(event.target.value)} />
        {!reuseSavedToken ? <input className="small" type="password" autoComplete="new-password" placeholder="Snow 系统访问令牌（加密保存）" value={accessToken} onChange={(event) => setAccessToken(event.target.value)} /> : <span className="muted small">{selectedAccount ? `将复用 ${selectedAccount.userId} 已保存的签到凭证` : "请选择一个未关联账号"}</span>}
        <input className="small" type="password" autoComplete="new-password" placeholder="Snow 推理 API Key（只用于调用池）" value={inferenceApiKey} onChange={(event) => setInferenceApiKey(event.target.value)} />
        <button className="secondary small" disabled={busy || (reuseSavedToken && !selectedAccount)} onClick={() => void add()}>{busy ? "验证并接入中…" : "安全接入账号"}</button>
      </div>
      <p className="muted small">不修改现有账号；令牌不会显示在账号列表中。新账号接入先验证调用 Key 可见目标模型，签到令牌只请求该 userId 的身份信息。入池模型仅 <code>claude-fable-5-2</code>。</p>
    </div>
  );
}
