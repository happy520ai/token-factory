# token管理工厂 — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-11-14T06:58:15.311Z
> 统一 AI 账号与网关工作台：把 Magpie（Agent 接线）与 Agent2API（账号池/额度）组合成 Coding Hub 控制台，管理多平台账号、额度快照、模型路由与每日签到。

## 🗺️ 路线图

```mermaid
flowchart LR
  M1["M1 Coding Hub 平台上线运行"]:::active
  classDef done fill:#9ca3af,stroke:#6b7280
  classDef active fill:#86efac,stroke:#16a34a
  classDef planned fill:#e5e7eb,stroke:#9ca3af
  classDef paused fill:#fde68a,stroke:#d97706
```

▶ [███░░░░░░░] 33% M1 Coding Hub 平台上线运行（1/3）

## 🎯 当前焦点
- （无进行中任务。从 backlog 挑一个开始，或 add_task 创建。）

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ✅ 无 |
| 债务（反挤出） | ⚠️ 1 条，最老 0 天 |
| churn（变更率） | ⚠️ 热点 platform/apps/server/src/service.ts(3), platform/apps/server/src/gateway.ts(3), platform/README.md(3) |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 0 条记录 |
| 测试背书 | 1/9 个功能带测试 |
| 语义治理 | 4 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ⚠️ 尚无真实执行记录 |
| 标准化验收 | ⚠️ 尚无正式评价报告 |
| 自动编排 | — no-goal（尚未设置最终目标（set_goal））· 并发 3 · 轮次 0/40 |

## 🧭 模块与语言治理
- deploy [ops] Markdown+PowerShell+JavaScript · owner Administrator · roots platform/scripts,_share
- engines [engine] Binary+JSON · owner Administrator · roots platform/engines
- platform [app] TypeScript+React+SQLite · owner Administrator · roots platform
- tooling [tooling] Python · owner Administrator · roots _download_tools
- 策略: ownership=true · declared-deps=true · public-interfaces=true · unresolved=true · source-coverage≥80% · semantic≥heuristic · regex-fallback=allowed · quality=test,build
- 实时语义结果：pm://architecture / audit_governance；跨仓：pm://portfolio。

## 📋 任务
- 总览: backlog 2 · done 1

## 🧩 功能清单
### platform
- 🧪 无测试 F-001 统一模型网关 — /gw/v1/* 同时兼容 OpenAI Chat/Responses 与 Anthropic Messages，按 pool/、magpie/ 前缀与规则路由
- 🧪 无测试 F-002 双引擎状态聚合 — 控制面聚合两个引擎的展示用快照：引擎状态、账号数、额度、Token、路由，供控制台与 API 读取
- 🧪 无测试 F-004 账号池管理 — 账号新增/启停/删除、OAuth 与令牌接入、每日定时签到与补签、余额刷新
- ✅ F-005 项目台账存储 — SQLite 台账：密钥信封、客户端 Token、模型路由、网关请求日志、用量与事件
- 🧪 无测试 F-006 路由策略自动化 — 按真实流量自动生成并下发 per-model 路由 profile，处理过期额度与重复模型
- 🧪 无测试 F-007 Web 控制台 — 浏览器控制台：总览、账号、福利、网关、配置、用量、设置
- 🧪 无测试 F-009 跨引擎互通（裸名解析 + 接力） — 裸模型名同时查两套引擎的模型目录并自动选择；主引擎不可用时（404/429/5xx/连不上）自动改用另一套的同名模型重试一次
### engines
- 🧪 无测试 F-003 引擎进程监督 — 独立进程拉起 Magpie 与 Agent2API，健康检查、崩溃重启、启动前端口守卫
### deploy
- 🧪 无测试 F-008 桌面与服务器形态 — Electron 壳 + 免安装服务器包：桌面端在 utility process 跑控制面并自动拉起引擎

## 🏛️ 架构决策（最近）
- [ADR-005-跨引擎默认-balance-分担-+-失败熔断](.pm/decisions/ADR-005-跨引擎默认-balance-分担-+-失败熔断.md)
- [ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力](.pm/decisions/ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力.md)
- [ADR-003-自动路由策略默认改为「顺序固定」，不再无脑轮询](.pm/decisions/ADR-003-自动路由策略默认改为「顺序固定」，不再无脑轮询.md)
- [ADR-002-AI-主动维护项目记忆，不等用户提醒](.pm/decisions/ADR-002-AI-主动维护项目记忆，不等用户提醒.md)
- [ADR-001-CodeArts-账号改用「家内轮询」分摊流量](.pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md)

## 📜 最近会话
- 2026-11-14 [zcode] 在 Magpie 接入 WorkBuddy：安装社区插件 @magpie-community/opencode-workbuddy-auth（POST /api/plugins/add），通过 plugin-signin 完成国内版登录（账号 Lucky_谦谦）。Magpie 模型数 4→24，其中 WorkBuddy 提供 17 个模型；平台 federation.sharedModels 由 3 升至 17。实测裸名 glm-5.3-flash 在两个引擎间交替承接（magpie/auto/glm-5.3-flash 与 agent2api/glm-5.3-flash 轮流，全部 200），证明 balance 模式下两套引擎的账号确实在共同接单。国际版 workbuddy-ai 登录流已发起但尚未完成。本次仅改动引擎运行时配置，未改代码。
  - 改动: .pm/decisions/ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力.md, .pm/decisions/ADR-005-跨引擎默认-balance-分担-+-失败熔断.md
- 2026-11-14 [zcode] 把跨引擎互通推进到「所有账号共同接单」：cascadeMode 默认 balance，裸名请求按模型轮流分给每个能服务它的引擎（引擎内仍顺序固定，缓存不受影响）；新增 60 秒失败熔断，刚拒绝过该模型的引擎不再入选，冷却到期自动再探。实测 6 个 glm-5.3 请求仅 1 次 failover（zcode 429 后立刻冷却），其余直达 agent2api。/api/status 暴露 cascadeMode。typecheck 通过、核心测试通过。已提交 f522763。
  - 改动: platform/apps/server/src/service.ts, platform/apps/server/src/gateway.ts, platform/apps/server/src/routes.ts, platform/README.md, .pm/decisions/ADR-005-跨引擎默认 balance 分担 + 失败熔断.md
- 2026-11-14 [zcode] 实现「两套引擎相互衔接、所有账号共同接单」：新增 engine-catalog 把两边模型目录归一化合并；网关对裸模型名跨引擎选路（两边都有时优先账号多的一侧），主引擎 404/429/5xx/连不上时自动改用另一套同名模型重试一次并写 cascade 日志；/api/status 暴露 failovers 与 catalog/shared 计数。验证：裸名 glm-5.3 由 agent2api 成功承接（此前直接 404）；magpie-only 的 GLM-5-Turbo 正确落到 zcode；停掉 agent2api 后裸名 glm-5.3 自动接力 magpie（failovers=1，日志明确列出两次尝试）。typecheck 通过、6 个核心测试通过。已登记 F-009、ADR-004、债务 T-003。
  - 改动: platform/apps/server/src/engine-catalog.ts, platform/apps/server/src/gateway.ts, platform/apps/server/src/service.ts, platform/apps/server/src/routes.ts, platform/README.md, .pm/decisions/ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力.md
- 2026-11-14 [zcode] 诊断并修复网关「任务做着做着会断、显得笨」：定位到控制台自动路由策略在 spread 模式下强制下发 strategy=rotate + sticky=off，覆盖引擎全局设置，导致同一会话的连续请求严格轮换 4 个账号、前缀缓存命中率归零、TTFB 从 1–5 秒涨到几十秒；客户端等不及即断开。修复：routing-policy 的 spreadStrategy 默认改为 order（可用 PLATFORM_ROUTING_SPREAD_STRATEGY=rotate 恢复轮询）；网关流式请求 ms 改为完整耗时、客户端断开记为 499 并写 WARN 日志；客户端断开时 cancel 上游流并加 500ms 看门狗，避免泵悬挂和引擎空转。验证：hy4free 缓存命中恢复、同模型账号固定、499 记录与日志均生效；typecheck 与 6 个测试通过。控制面已重启（PID 29940，双引擎健康）。
  - 改动: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/service.ts, platform/apps/server/src/gateway.ts, platform/README.md, .pm/decisions/ADR-003-自动路由策略默认改为「顺序固定」，不再无脑轮询.md
- 2026-11-14 [zcode] 完成 T-002：在 F:\token管理工厂 初始化 git 仓库（main），首次提交 b464d61（79 个源码/文档/台账文件）；新增根 .gitignore 隔离运行态数据、上游下载缓存、发布包与密钥，platform/ 沿用其已有规则，密钥与数据库均未入库。随后按 pm-mcp 建议完善治理：update_project 配置 scan_ignore 排除下载缓存/运行数据/引擎二进制与产物，重新快照得到干净基线（73 文件 / 12846 行，此前混入 magpie 上游源码 1.6M 行）；登记 F-001~F-008 功能与 tooling/deploy 模块；annotate_file 登记 15 个核心文件用途（索引覆盖率 21%）。audit_structure 全绿，Git 对账已启用并核对一致。
  - 改动: .gitignore, .pm/governance.json, .pm/project.json, .pm/features.json, .pm/file-notes.json, .pm/tasks.json, .pm/snapshots/snap-20261114-040322.json, PROJECT.md

---
stack: TypeScript, Node.js, React, Fastify, SQLite, Electron, Docker · modules: platform, engines, deploy · exposure: local · license: 未声明
