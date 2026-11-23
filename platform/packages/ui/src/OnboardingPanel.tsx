import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./api.js";

interface OnboardingTask {
  key: string;
  title: string;
  group?: string;
  points?: number;
  done: boolean;
  blocked?: string;
}

interface OnboardingPayload {
  tasks: OnboardingTask[];
  earned?: number;
  total?: number;
  unclaimed?: number;
  settled?: boolean;
}

interface Props {
  accountId: string;
  accountName: string;
  onClose: () => void;
}

/**
 * 新手任务面板（Loomy / 小浣熊 / CodeArts / OfficeAce / 智谱）。
 *
 * 「一键领取」由引擎侧逐条执行并领取，一次请求完成；领完会落一份结算记忆，
 * 之后查询零上游请求。想重新问上游用「强制刷新」。
 */
export default function OnboardingPanel({ accountId, accountName, onClose }: Props) {
  const [data, setData] = useState<OnboardingPayload | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      try {
        const result = await api.onboarding(accountId, refresh);
        setData((result?.data ?? result) as OnboardingPayload);
        setError(null);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [accountId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const tasks = data?.tasks ?? [];
  const pending = useMemo(() => tasks.filter((task) => !task.done && !task.blocked), [tasks]);

  const claim = async () => {
    setBusy("claim");
    setError(null);
    setNotice(null);
    try {
      const result = await api.claimOnboarding(accountId);
      const payload = (result?.data ?? result) as {
        claimed?: number;
        claimedPoints?: number;
        failed?: number;
      };
      setNotice(
        `已领取 ${payload.claimed ?? 0} 个任务，共 ${payload.claimedPoints ?? 0} 积分` +
          (payload.failed ? `，失败 ${payload.failed}` : ""),
      );
      await load();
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
          <h3>新手任务 · {accountName}</h3>
          <p className="muted small">
            已拿 {data?.earned ?? 0} / {data?.total ?? 0} 积分 · 未完成 {pending.length} 条
            {data?.settled ? " · 已结算" : ""}
          </p>
        </div>
        <button type="button" className="link" onClick={onClose}>
          收起
        </button>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <div className="row">
        <button disabled={busy !== null || pending.length === 0} onClick={() => void claim()}>
          {busy === "claim" ? "领取中…" : `一键领取（${pending.length}）`}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={() => void load(true)}>
          强制刷新
        </button>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>分组</th>
              <th>任务</th>
              <th>积分</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.key}>
                <td className="small">{task.group ?? "—"}</td>
                <td className="small">{task.title}</td>
                <td className="small">{task.points ?? "—"}</td>
                <td>
                  {task.done ? (
                    <span className="badge running">已完成</span>
                  ) : task.blocked ? (
                    <span className="badge stopped" title={task.blocked}>
                      受阻
                    </span>
                  ) : (
                    <span className="badge stopped">待完成</span>
                  )}
                </td>
              </tr>
            ))}
            {tasks.length === 0 ? (
              <tr>
                <td colSpan={4} className="muted small">
                  没有任务数据（该 provider 可能没有新手任务，或引擎未返回）。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
