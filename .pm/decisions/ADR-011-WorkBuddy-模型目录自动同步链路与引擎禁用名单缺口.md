# ADR-011 WorkBuddy 模型目录自动同步链路与引擎禁用名单缺口

- 日期: 2026-11-16
- 状态: 已接受

## 背景

你问「WorkBuddy 最近又出新模型了，Coding Hub 可以做到同步吗」。核查了三层链路：Agent2API 引擎的 provider 插件、控制面的目录聚合、统一网关 `/gw/v1/models`。

实测事实（2026-11-16）：

- Agent2API 侧 `agent2api-providers` v3.4.2 的 WorkBuddy 插件会**用已登录账号实拉上游目录**，引擎日志 `[Plugin] [Models] ✅ 国内版 模型目录已更新（41 个）` 约每 15 秒一轮，与控制面 aggregator 轮询同频（`Aggregator` intervalMs=15s）；引擎另有每小时一次的 `modelRefresh` 后台任务。
- 控制面只做聚合：`Agent2ApiAdapter.models()` → `/v1/models`，合并目录缓存 60 秒（`service.engineCatalog` ttlMs=60_000），`/gw/v1/models` 直接返回两引擎实时并集。
- 因此新模型最迟约 1 分钟出现在控制台与网关，**无需任何手动操作**。
- 但存在缺口：引擎维护一份 `modelRules.disabled` 黑名单，命中的模型即使在插件目录里也不会进入 `/v1/models`。当前 WorkBuddy 41 个目录模型中只有 16 个经 `pool/` 可达；`glm-5.2`、`deepseek-v4-pro`、`step-5-preview`、`minimax-m3.1-flash` 仅 Magpie 侧可达；其余 21 个（fast-model、hy3-*、hy4-preview-*、deepseek-v3-*、glm-4.x…）两边都不可达，全部因为被禁用。
- Magpie 是独立第二套目录（provider `workbuddy` 指向 copilot.tencent.com，自行拉取，与 Agent2API 名单不一致）。

## 决定

1. **不新建同步系统**。沿用引擎既有自动刷新链路，控制面只补一个手动触发入口：`POST /api/agent2api/models/refresh` 透传引擎的 `POST /api/models/refresh`，并在刷新后立即调 `service.refreshEngineCatalog()` 让缓存当次失效（否则按钮要等最多 60 秒才「看起来生效」）。入口落在控制台「网关 → 模型目录」面板。
2. **把「模型不可达」的两种原因写进文档与界面提示**：① 引擎禁用名单（需到 Agent2API 原生面板启用）；② 插件版本不认识新模型（需在「配置」页更新 `agent2api-providers`）。界面文案需说明「被引擎禁用的模型不会出现在这里」。
3. 不在控制面复刻引擎的模型启用/禁用逻辑，也不直写引擎数据库（保持「引擎是唯一写入方」的边界，见 README 架构约定）。

被放弃的方案：在控制面轮询并比对上游目录、发现差异就告警——引擎已有刷新能力，重复实现只会多一处状态源；且启用/禁用决策权应留在引擎面板。

## 后果

- 正向：新模型上线后一分钟内自动可用；手动按钮把最坏等待从「下一轮轮询」压到一次点击；改动面小（适配器 1 个方法 + 1 条路由 + 1 个按钮）。
- 负向：被引擎禁用的模型仍需去原生面板处理，控制台看不到这份黑名单（如需可另立任务把它读出来展示）。Magpie 侧目录与 Agent2API 不一致的问题依旧存在，本次不处理。
- 遗留观察项：若 WorkBuddy 后续改成需要新版插件才能识别的模型协议，自动同步会「拉不到」，届时先看插件版本再排查。
