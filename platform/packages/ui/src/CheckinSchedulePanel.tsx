import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type CheckinSchedule, type CheckinState } from "./api.js";

interface Editor {
  id?: string;
  label: string;
  time: string;
  enabled: boolean;
  providers: string[];
}

function resultText(result: unknown): string {
  if (!result) return "—";
  const data = result as {
    total?: number;
    succeeded?: number;
    failedCount?: number;
    failed?: Array<{ error?: string }>;
    error?: string;
  };
  if (data.error) return data.error;
  const failed = data.failedCount ?? data.failed?.length ?? 0;
  if (failed > 0) return `成功 ${data.succeeded ?? 0} · 失败 ${failed}${data.failed?.[0]?.error ? `（${data.failed[0].error}）` : ""}`;
  if (typeof data.total === "number") return `成功 ${data.succeeded ?? data.total}/${data.total}`;
  return "已完成";
}

function nextRunText(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  const raw = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(raw) || raw <= 0) return "—";
  const epoch = raw < 1e12 ? raw * 1000 : raw;
  return new Date(epoch).toLocaleString();
}

export default function CheckinSchedulePanel() {
  const [state, setState] = useState<CheckinState | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState(await api.checkinSchedules());
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const providerLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of state?.providerOptions ?? []) map.set(option.id, option.label);
    return (id: string) => map.get(id) ?? id;
  }, [state]);

  const act = async (
    key: string,
    task: () => Promise<unknown>,
    message: string | ((result: unknown) => string),
  ) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const result = await task();
      await load();
      setNotice(typeof message === "function" ? message(result) : message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setMaster = async (enabled: boolean) => {
    setBusy("master");
    setError(null);
    setNotice(null);
    try {
      setState(await api.setAutoCheckin(enabled));
      setNotice(enabled ? "自动签到总开关已开启；到点后由 Agent2API 执行。" : "自动签到总开关已关闭。");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(editor.time)) {
      setError("时间必须是 HH:MM");
      return;
    }
    if (editor.providers.length === 0) {
      setError("至少勾选一家签到提供商");
      return;
    }
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const next = await api.saveCheckinSchedule({
        ...(editor.id ? { id: editor.id } : {}),
        label: editor.label.trim(),
        time: editor.time,
        enabled: editor.enabled,
        providers: editor.providers,
      });
      setState(next);
      if (editor.enabled) {
        setState(await api.setAutoCheckin(true));
      }
      setNotice(
        editor.enabled
          ? `已保存「${editor.label.trim() || editor.time}」，并打开总开关。`
          : `已保存「${editor.label.trim() || editor.time}」，但任务处于停用状态。`,
      );
      setEditor(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toggle = (schedule: CheckinSchedule) =>
    act(
      `toggle:${schedule.id}`,
      () =>
        api.saveCheckinSchedule({
          id: schedule.id,
          label: schedule.label ?? "",
          time: schedule.time,
          enabled: !schedule.enabled,
          providers: schedule.providers,
        }),
      `已${schedule.enabled ? "停用" : "启用"}「${schedule.displayLabel || schedule.time}」。`,
    );

  const run = (schedule: CheckinSchedule) =>
    act(
      `run:${schedule.id}`,
      () => api.runCheckinSchedule(schedule.id),
      (result) => `已执行「${schedule.displayLabel || schedule.time}」：${resultText(result)}`,
    );

  const remove = (schedule: CheckinSchedule) => {
    if (!window.confirm(`确定删除定时任务「${schedule.displayLabel || schedule.time}」？`)) return;
    void act(
      `delete:${schedule.id}`,
      () => api.deleteCheckinSchedule(schedule.id),
      `已删除「${schedule.displayLabel || schedule.time}」。`,
    );
  };

  const quickWorkBuddy = async () => {
    const workbuddyProviders = (state?.providerOptions ?? [])
      .map((option) => option.id)
      .filter((id) => id === "workbuddy" || id === "workbuddy-intl");
    if (workbuddyProviders.length === 0) return;
    const existing = (state?.schedules ?? []).find((schedule) => schedule.label === "WorkBuddy 每日签到");
    setBusy("workbuddy");
    setError(null);
    setNotice(null);
    try {
      const next = await api.saveCheckinSchedule({
        ...(existing ? { id: existing.id } : {}),
        label: "WorkBuddy 每日签到",
        time: "12:00",
        enabled: true,
        providers: workbuddyProviders,
      });
      setState(next);
      setState(await api.setAutoCheckin(true));
      setNotice("已创建并启用 WorkBuddy 每日 12:00 签到。请确认 WorkBuddy 账号仍处于登录状态。");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const workbuddyAvailable = (state?.providerOptions ?? []).some((option) => option.id === "workbuddy");
  const workbuddyAccounts =
    (state?.schedules ?? [])
      .flatMap((schedule) => {
        const rows = (schedule as unknown as { providerRows?: Array<{ id?: string; accountCount?: number }> }).providerRows ?? [];
        return rows.filter((row) => row.id === "workbuddy").map((row) => row.accountCount ?? 0);
      })
      .reduce((max, value) => Math.max(max, value), 0);

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>定时签到</h3>
          <p className="muted small">
            由 Agent2API 自己的调度器执行；控制面关闭后不会运行，服务器/桌面端需在触发时刻保持运行。签到失败会按引擎配置重试。
          </p>
        </div>
        <div className="row">
          <label className="checkline">
            <input
              type="checkbox"
              checked={state?.enabled ?? false}
              disabled={busy !== null || !state}
              onChange={(event) => void setMaster(event.target.checked)}
            />
            总开关
          </label>
          <button
            className="secondary"
            disabled={busy !== null || !workbuddyAvailable}
            title={workbuddyAvailable ? "创建 WorkBuddy 每日 12:00 签到" : "先安装 Provider 插件并启用 WorkBuddy"}
            onClick={() => void quickWorkBuddy()}
          >
            {busy === "workbuddy" ? "创建中…" : "一键开启 WorkBuddy 每日签到"}
          </button>
          <button
            className="secondary"
            disabled={busy !== null}
            onClick={() =>
              setEditor({ label: "", time: state?.time ?? "00:01", enabled: true, providers: [] })
            }
          >
            新增定时任务
          </button>
        </div>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {!workbuddyAvailable ? (
        <p className="muted small">
          当前没有可用的 WorkBuddy 签到 Provider：请先到“配置”页安装 Provider 插件，并在原生面板登录 WorkBuddy 账号。
        </p>
      ) : workbuddyAccounts === 0 ? (
        <p className="muted small">WorkBuddy Provider 已可用，但还没有账号；定时任务会创建，但签到时没有可操作账号。</p>
      ) : null}

      {editor ? (
        <form className="checkin-editor" onSubmit={(event) => void save(event)}>
          <div className="row">
            <label className="field">
              名称（可选）
              <input
                value={editor.label}
                onChange={(event) => setEditor({ ...editor, label: event.target.value })}
                placeholder="例如：WorkBuddy 每日签到"
              />
            </label>
            <label className="field">
              时间
              <input
                type="time"
                value={editor.time}
                onChange={(event) => setEditor({ ...editor, time: event.target.value })}
              />
            </label>
            <label className="checkline">
              <input
                type="checkbox"
                checked={editor.enabled}
                onChange={(event) => setEditor({ ...editor, enabled: event.target.checked })}
              />
              启用
            </label>
          </div>
          <div className="provider-picks">
            {(state?.providerOptions ?? []).map((option) => (
              <label className="checkline" key={option.id}>
                <input
                  type="checkbox"
                  checked={editor.providers.includes(option.id)}
                  onChange={(event) =>
                    setEditor({
                      ...editor,
                      providers: event.target.checked
                        ? [...editor.providers, option.id]
                        : editor.providers.filter((id) => id !== option.id),
                    })
                  }
                />
                {option.label}
                {option.builtinTime ? <span className="muted small">（内置 {option.builtinTime}）</span> : null}
              </label>
            ))}
            {(state?.providerOptions ?? []).length === 0 ? (
              <span className="muted small">没有可勾选的 Provider；先安装插件并登录账号。</span>
            ) : null}
          </div>
          <div className="row">
            <button type="submit" disabled={busy !== null}>
              {busy === "save" ? "保存中…" : "保存任务"}
            </button>
            <button type="button" className="secondary" onClick={() => setEditor(null)}>
              取消
            </button>
            {editor.enabled ? <span className="muted small">保存启用任务会自动打开总开关。</span> : null}
          </div>
        </form>
      ) : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>任务</th>
              <th>时间</th>
              <th>Provider</th>
              <th>状态</th>
              <th>下次执行</th>
              <th>最近结果</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {(state?.schedules ?? []).map((schedule) => (
              <tr key={schedule.id}>
                <td>{schedule.label || schedule.displayLabel || schedule.id}</td>
                <td className="mono">{schedule.time}</td>
                <td className="small">{schedule.providers.map(providerLabel).join("、") || "—"}</td>
                <td>
                  <span className={`badge ${schedule.enabled ? "running" : "stopped"}`}>
                    {schedule.enabled ? "enabled" : "disabled"}
                  </span>
                  {schedule.lastFiredToday ? <span className="muted small"> · 今日已跑</span> : null}
                </td>
                <td className="small">{nextRunText(schedule.nextRunAt)}</td>
                <td className="small">{resultText(schedule.lastResult)}</td>
                <td className="right">
                  <span className="row">
                    <button className="secondary small" disabled={busy !== null} onClick={() => void run(schedule)}>
                      立即执行
                    </button>
                    <button className="secondary small" disabled={busy !== null} onClick={() => void toggle(schedule)}>
                      {schedule.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      className="secondary small"
                      onClick={() =>
                        setEditor({
                          id: schedule.id,
                          label: schedule.label ?? "",
                          time: schedule.time,
                          enabled: schedule.enabled,
                          providers: schedule.providers,
                        })
                      }
                    >
                      编辑
                    </button>
                    <button className="danger small" disabled={busy !== null} onClick={() => remove(schedule)}>
                      删除
                    </button>
                  </span>
                </td>
              </tr>
            ))}
            {(state?.schedules ?? []).length === 0 ? (
              <tr>
                <td colSpan={7} className="muted">
                  还没有定时任务。可以点“一键开启 WorkBuddy 每日签到”或新增一条。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
