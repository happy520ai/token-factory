import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";

interface GrowthTask {
  code: string;
  title: string;
  description?: string;
  status: string;
  current: number;
  target: number;
  kind?: string;
  supported?: boolean;
  unforgeable?: boolean;
  unforgeableReason?: string;
  locked?: boolean;
  rewardCredit?: number;
}

interface GrowthPayload {
  id: string;
  nick?: string;
  energy?: number;
  streak?: number;
  tasks?: { tasks?: GrowthTask[]; error?: string | null };
  school?: {
    inPeriod?: boolean;
    tasks?: GrowthTask[];
    lottery?: { balance?: number; totalEarned?: number };
    error?: string | null;
  };
}

const STATUS_LABEL: Record<string, string> = {
  claimed: "已领取",
  accepted: "已接取",
  in_progress: "进行中",
  not_accepted: "未接取",
};

interface Props {
  accountId: string;
  accountName: string;
  onClose: () => void;
}

/**
 * WorkBuddy 成长任务面板。
 *
 * 「一键完成」逐条调用单任务端点（引擎要求逐条留间隔，一次全量会被 60s 超时掐断），
 * 只处理 supported && !unforgeable 且未领取的任务；需要本人操作（关注公众号等）
 * 的会单独列出来，不假装能自动化。
 */
export default function GrowthPanel({ accountId, accountName, onClose }: Props) {
  const [data, setData] = useState<GrowthPayload | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);

  const load = useCallback(async () => {
    try {
      const result = await api.growth(accountId);
      setData((result?.data ?? result) as GrowthPayload);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [accountId]);

  useEffect(() => {
    void load();
    return () => {
      cancelled.current = true;
    };
  }, [load]);

  const tasks = data?.tasks?.tasks ?? [];
  const runnable = useMemo(
    () => tasks.filter((task) => task.status !== "claimed" && task.supported && !task.unforgeable),
    [tasks],
  );
  const manual = useMemo(
    () => tasks.filter((task) => task.unforgeable || task.supported === false),
    [tasks],
  );

  const append = (line: string) => setLog((prev) => [...prev.slice(-40), line]);

  const runOne = async (task: GrowthTask): Promise<boolean> => {
    const result = await api.runGrowthTask(accountId, task.code, "full");
    const payload = (result?.data ?? result) as { outcome?: string; message?: string; credit?: number; energy?: number };
    const ok = payload.outcome === "done";
    append(
      `${ok ? "✅" : "⏭"} ${task.title}：${payload.message ?? payload.outcome ?? "完成"}` +
        (ok && payload.credit ? `（credit +${payload.credit}）` : ""),
    );
    return ok;
  };

  const runAll = async () => {
    cancelled.current = false;
    setBusy("all");
    setError(null);
    setLog([]);
    try {
      for (const task of runnable) {
        if (cancelled.current) {
          append("已取消");
          break;
        }
        try {
          await runOne(task);
        } catch (e) {
          append(`❌ ${task.title}：${(e as Error).message}`);
        }
        // 引擎侧要求逐条留间隔（风控口径 ≥1s），这里放宽到 1.5s
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await load();
    } finally {
      setBusy(null);
    }
  };

  const runSingle = async (task: GrowthTask) => {
    setBusy(task.code);
    setError(null);
    try {
      await runOne(task);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runSchool = async () => {
    setBusy("school");
    setError(null);
    try {
      const result = await api.growthSchool(accountId, { lottery: true });
      const payload = (result?.data ?? result) as { message?: string; succeeded?: number; failed?: number };
      append(`🎓 开学季：${payload.message ?? `成功 ${payload.succeeded ?? 0}，失败 ${payload.failed ?? 0}`}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const runTravel = async () => {
    setBusy("travel");
    setError(null);
    try {
      const result = await api.growthTravel(accountId);
      const payload = (result?.data ?? result) as { message?: string };
      append(`🐱 猫猫旅行：${payload.message ?? "已巡检"}`);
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
          <h3>成长任务 · {accountName}</h3>
          <p className="muted small">
            energy {data?.energy ?? 0} · 连签 {data?.streak ?? 0} 天 · 可执行 {runnable.length} 条 ·
            需本人操作 {manual.length} 条
          </p>
        </div>
        <button type="button" className="link" onClick={onClose}>
          收起
        </button>
      </div>

      {error ? <p className="error-text">{error}</p> : null}

      <div className="row">
        <button disabled={busy !== null || runnable.length === 0} onClick={() => void runAll()}>
          {busy === "all" ? "执行中…" : `一键完成（${runnable.length}）`}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={() => void runSchool()}>
          {busy === "school" ? "执行中…" : "开学季任务 + 抽奖"}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={() => void runTravel()}>
          {busy === "travel" ? "巡检中…" : "猫猫旅行巡检"}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={() => void load()}>
          刷新盘点
        </button>
      </div>

      {log.length ? (
        <pre className="muted small" style={{ maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap" }}>
          {log.join("\n")}
        </pre>
      ) : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>任务</th>
              <th>进度</th>
              <th>状态</th>
              <th>说明</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.code}>
                <td>
                  <div>{task.title}</div>
                  <div className="muted small">{task.code}</div>
                </td>
                <td className="small">
                  {task.current}/{task.target}
                </td>
                <td>
                  <span className={`badge ${task.status === "claimed" ? "running" : "stopped"}`}>
                    {STATUS_LABEL[task.status] ?? task.status}
                  </span>
                </td>
                <td className="small">
                  {task.unforgeable ? task.unforgeableReason || "需本人操作" : task.supported === false ? "暂不支持" : task.description || "—"}
                </td>
                <td>
                  {task.status === "claimed" ? (
                    <span className="muted small">—</span>
                  ) : task.unforgeable || task.supported === false ? (
                    <span className="muted small">手动</span>
                  ) : (
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() => void runSingle(task)}
                    >
                      {busy === task.code ? "执行中…" : "执行"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {tasks.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted small">
                  没有任务数据（该账号可能不是 WorkBuddy 国内版，或引擎未返回任务树）。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
