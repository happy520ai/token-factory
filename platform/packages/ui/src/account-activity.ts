import type { MeshAccountRow } from "./api.js";

const DAY_MS = 86_400_000;
export const IDLE_DAYS = 7;

export type AccountActivityKind = "active" | "recent" | "idle" | "unknown";

export interface AccountActivity {
  kind: AccountActivityKind;
  label: string;
  cls: string;
  days: number | null;
}

/** 活跃表示有近期使用证据，不表示凭证有效或账号已启用。 */
export function accountActivity(lastUsedAt: number | null, now: number): AccountActivity {
  if (lastUsedAt === null || !Number.isFinite(lastUsedAt) || lastUsedAt <= 0 || lastUsedAt > now) {
    return { kind: "unknown", label: "暂无使用记录", cls: "stopped", days: null };
  }
  const elapsed = now - lastUsedAt;
  const days = Math.floor(elapsed / DAY_MS);
  if (elapsed < DAY_MS) return { kind: "active", label: "活跃（24 小时内）", cls: "running", days };
  return {
    kind: days >= IDLE_DAYS ? "idle" : "recent",
    label: `${days} 天未使用`,
    cls: days >= IDLE_DAYS ? "starting" : "stopped",
    days,
  };
}

export function accountHealth(account: MeshAccountRow): { label: string; cls: string } {
  if (!account.enabled) return { label: "已停用", cls: "stopped" };
  const labels: Record<string, { label: string; cls: string }> = {
    ok: { label: "正常", cls: "running" },
    expiring: { label: "临期", cls: "starting" },
    idle: { label: "闲置", cls: "stopped" },
    empty: { label: "无额度", cls: "failed" },
    degraded: { label: "凭证异常", cls: "failed" },
    throttled: { label: "容量受限", cls: "starting" },
    disabled: { label: "已停用", cls: "stopped" },
  };
  return labels[account.status] ?? { label: "未知", cls: "stopped" };
}

/** Agent2API 保留完整不透明 id；Magpie 的 mesh id 带一个 magpie: 前缀。 */
export function accountManagementId(account: Pick<MeshAccountRow, "id" | "engine">): string {
  return account.engine === "magpie" && account.id.startsWith("magpie:")
    ? account.id.slice("magpie:".length)
    : account.id;
}

export function accountChanges(
  account: MeshAccountRow,
  name: string,
  enabled: boolean,
  priority: string,
): Record<string, unknown> {
  if (!name.trim()) throw new Error("账号名称不能为空");
  const changes: Record<string, unknown> = {};
  if (name.trim() !== account.name) changes.name = name.trim();
  if (account.engine === "agent2api" && enabled !== account.enabled) changes.enabled = enabled;
  if (account.engine === "agent2api" && priority.trim()) {
    const value = Number(priority);
    if (!Number.isSafeInteger(value)) throw new Error("优先级必须是安全整数");
    if (value !== account.priority) changes.priority = value;
  }
  return changes;
}
