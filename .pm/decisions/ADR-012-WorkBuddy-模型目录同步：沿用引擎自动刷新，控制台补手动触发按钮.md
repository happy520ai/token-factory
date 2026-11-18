# ADR-012 WorkBuddy 模型目录同步：沿用引擎自动刷新，控制台补手动触发按钮

- 日期: 2026-11-16
- 状态: 已接受

## 背景

用户问 WorkBuddy 出新模型后 Coding Hub 能否同步。核查确认引擎插件已自动实拉上游目录（约 15 秒一轮 + 每小时后台任务），控制面 60 秒缓存，新模型最迟约 1 分钟出现；但存在 modelRules.disabled 黑名单缺口——WorkBuddy 41 个目录模型中仅 16 个经 pool 可达、4 个仅 Magpie 可达、21 个两边都不可达。控制台原本没有手动同步入口（只有自定义 provider 的 refresh-models）。

## 决定

不新建同步系统：Agent2ApiAdapter 增加 refreshModels() 透传引擎 POST /api/models/refresh，控制面新增 POST /api/agent2api/models/refresh（刷新后立即 refreshEngineCatalog() 让缓存当次失效），控制台「网关 → 模型目录」面板加「立即同步上游目录」按钮与结果反馈。不在控制面复刻模型启用/禁用逻辑，不直写引擎数据库。

## 后果

正向：新模型一分钟内自动可用，手动按钮把最坏等待压到一次点击；改动面小。负向：引擎禁用名单仍需去原生面板处理且控制台不可见；Magpie 与 Agent2API 两套目录不一致的问题本次不处理。遗留观察项：若新模型需要新版插件才能识别，自动同步会拉不到，需先看插件版本。详见 ADR-011。
