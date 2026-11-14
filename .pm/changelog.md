# 变更日志（自动生成，来自 sessions.json）

## 2026-11-14 — zcode

把「均衡」真正落地：spread 模式默认从 order 改为 rotate，让 47 个账号都参与轮转；同时新增会话粘性（spreadSticky=session），网关为请求盖稳定 x-session-id（客户端自带优先，否则用开头两条消息哈希），使同一对话钉在同一账号、不同对话分散到不同账号，兼顾均衡与前缀缓存。验证：会话 A 三轮同账号且缓存命中 512/384，会话 B 落到另一账号；policy 日志显示 19 个模型改为轮询（47 个账号参与）。expiry 模式不变。typecheck 通过、核心测试通过。

改动文件（5）: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/service.ts, platform/apps/server/src/gateway.ts, platform/README.md, .pm/decisions/ADR-006-路由策略：均衡轮询-+-会话粘性.md

下一步: 观察 24h 内各账号出力分布是否均衡（agent2api.log 的 account= 计数）；关注大上下文首发的冷启动延迟变化；T-003：补 engine-catalog / cascade / sticky 相关单元测试

## 2026-11-14 — zcode

在 Magpie 接入 WorkBuddy：安装社区插件 @magpie-community/opencode-workbuddy-auth（POST /api/plugins/add），通过 plugin-signin 完成国内版登录（账号 Lucky_谦谦）。Magpie 模型数 4→24，其中 WorkBuddy 提供 17 个模型；平台 federation.sharedModels 由 3 升至 17。实测裸名 glm-5.3-flash 在两个引擎间交替承接（magpie/auto/glm-5.3-flash 与 agent2api/glm-5.3-flash 轮流，全部 200），证明 balance 模式下两套引擎的账号确实在共同接单。国际版 workbuddy-ai 登录流已发起但尚未完成。本次仅改动引擎运行时配置，未改代码。

改动文件（2）: .pm/decisions/ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力.md, .pm/decisions/ADR-005-跨引擎默认-balance-分担-+-失败熔断.md

下一步: WorkBuddy 国际版（workbuddy-ai）登录流仍在等待，需要时打开对应 URL 完成即可自动加入轮转；继续把 trae / qoder / modelscope 等提供商接入 Magpie（market 里已有 opencode-*-auth 插件），扩大共享模型面；T-003：补 engine-catalog 与 cascade 的单元测试

## 2026-11-14 — zcode

把跨引擎互通推进到「所有账号共同接单」：cascadeMode 默认 balance，裸名请求按模型轮流分给每个能服务它的引擎（引擎内仍顺序固定，缓存不受影响）；新增 60 秒失败熔断，刚拒绝过该模型的引擎不再入选，冷却到期自动再探。实测 6 个 glm-5.3 请求仅 1 次 failover（zcode 429 后立刻冷却），其余直达 agent2api。/api/status 暴露 cascadeMode。typecheck 通过、核心测试通过。已提交 f522763。

改动文件（5）: platform/apps/server/src/service.ts, platform/apps/server/src/gateway.ts, platform/apps/server/src/routes.ts, platform/README.md, .pm/decisions/ADR-005-跨引擎默认 balance 分担 + 失败熔断.md

下一步: 接入更多提供商到 Magpie（trae/qoder/workbuddy 等），让 balance 覆盖的模型不止 GLM 系列；观察 gateway.failovers 是否在熔断生效后维持低位；T-003：补 engine-catalog / cascade 的单元测试

## 2026-11-14 — zcode

实现「两套引擎相互衔接、所有账号共同接单」：新增 engine-catalog 把两边模型目录归一化合并；网关对裸模型名跨引擎选路（两边都有时优先账号多的一侧），主引擎 404/429/5xx/连不上时自动改用另一套同名模型重试一次并写 cascade 日志；/api/status 暴露 failovers 与 catalog/shared 计数。验证：裸名 glm-5.3 由 agent2api 成功承接（此前直接 404）；magpie-only 的 GLM-5-Turbo 正确落到 zcode；停掉 agent2api 后裸名 glm-5.3 自动接力 magpie（failovers=1，日志明确列出两次尝试）。typecheck 通过、6 个核心测试通过。已登记 F-009、ADR-004、债务 T-003。

改动文件（6）: platform/apps/server/src/engine-catalog.ts, platform/apps/server/src/gateway.ts, platform/apps/server/src/service.ts, platform/apps/server/src/routes.ts, platform/README.md, .pm/decisions/ADR-004-两套引擎互通：裸模型名跨引擎解析-+-失败接力.md

下一步: 若要把两套引擎真正汇成一个池，需在 Magpie 接入更多提供商（当前仅 zcode，4 个模型）；T-003：补 engine-catalog 与接力逻辑的单元测试（server 包还没有测试框架）；观察 federation.sharedModels 与 gateway.failovers 的变化

## 2026-11-14 — zcode

诊断并修复网关「任务做着做着会断、显得笨」：定位到控制台自动路由策略在 spread 模式下强制下发 strategy=rotate + sticky=off，覆盖引擎全局设置，导致同一会话的连续请求严格轮换 4 个账号、前缀缓存命中率归零、TTFB 从 1–5 秒涨到几十秒；客户端等不及即断开。修复：routing-policy 的 spreadStrategy 默认改为 order（可用 PLATFORM_ROUTING_SPREAD_STRATEGY=rotate 恢复轮询）；网关流式请求 ms 改为完整耗时、客户端断开记为 499 并写 WARN 日志；客户端断开时 cancel 上游流并加 500ms 看门狗，避免泵悬挂和引擎空转。验证：hy4free 缓存命中恢复、同模型账号固定、499 记录与日志均生效；typecheck 与 6 个测试通过。控制面已重启（PID 29940，双引擎健康）。

改动文件（5）: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/service.ts, platform/apps/server/src/gateway.ts, platform/README.md, .pm/decisions/ADR-003-自动路由策略默认改为「顺序固定」，不再无脑轮询.md

下一步: T-001：观察 order 策略下的账号一致性、缓存命中率与 499 断开率变化；用户若要恢复多账号分摊，设 PLATFORM_ROUTING_SPREAD_STRATEGY=rotate 并重启控制面；CodeArts 两个账号在 order 下只有优先级高的出力；若希望两个都消耗积分，需要单独设计（如模型级 profile）

## 2026-11-14 — zcode

完成 T-002：在 F:\token管理工厂 初始化 git 仓库（main），首次提交 b464d61（79 个源码/文档/台账文件）；新增根 .gitignore 隔离运行态数据、上游下载缓存、发布包与密钥，platform/ 沿用其已有规则，密钥与数据库均未入库。随后按 pm-mcp 建议完善治理：update_project 配置 scan_ignore 排除下载缓存/运行数据/引擎二进制与产物，重新快照得到干净基线（73 文件 / 12846 行，此前混入 magpie 上游源码 1.6M 行）；登记 F-001~F-008 功能与 tooling/deploy 模块；annotate_file 登记 15 个核心文件用途（索引覆盖率 21%）。audit_structure 全绿，Git 对账已启用并核对一致。

改动文件（8）: .gitignore, .pm/governance.json, .pm/project.json, .pm/features.json, .pm/file-notes.json, .pm/tasks.json, .pm/snapshots/snap-20261114-040322.json, PROJECT.md

下一步: T-001：观察 CodeArts 家内轮询下的 429 队尾表现（看 data/logs/agent2api.log 的 account= 分布）；复杂度预算超限的 6 个文件尚未登记债务，需要时用 add_task(type=debt) 补录并排重构配额；文件用途索引覆盖率 21%，可继续对高频阅读的文件调用 annotate_file

## 2026-11-14 — zcode

为 Coding Hub 接入两个华为云 CodeArts 账号（OAuth 网页授权），建立每日 12:10 的 CodeArts 定时签到任务并验证通过；实测统一网关可路由到 CodeArts 独占模型（openpangu-2.0-flash），确认两账号可用性后把引擎全局路由策略改为「家内轮询 + 会话粘性=session」，使两个账号开始交替承接流量。最后在 F:\token管理工厂 初始化 pm-mcp 项目台账（.pm/、PROJECT.md、AGENTS.md），登记 3 个模块与 M1 里程碑、T-001/T-002 任务及 ADR-001。本次未改动任何源码，全部为运行时配置与台账写入。

改动文件（7）: .pm/project.json, .pm/governance.json, .pm/roadmap.json, .pm/tasks.json, .pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md, PROJECT.md, AGENTS.md

下一步: T-001：观察 CodeArts 在家内轮询下的 429 队尾表现，必要时关闭 routingSink 或调回 order；T-002：决定是否给工厂/platform 建 git 仓库以启用 pm-mcp 的 Git 对账；按需继续接入其它平台账号并纳入定时签到；后续用 get_status 恢复上下文

