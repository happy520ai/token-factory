# 变更日志（自动生成，来自 sessions.json）

## 2026-11-14 — zcode

为 Coding Hub 接入两个华为云 CodeArts 账号（OAuth 网页授权），建立每日 12:10 的 CodeArts 定时签到任务并验证通过；实测统一网关可路由到 CodeArts 独占模型（openpangu-2.0-flash），确认两账号可用性后把引擎全局路由策略改为「家内轮询 + 会话粘性=session」，使两个账号开始交替承接流量。最后在 F:\token管理工厂 初始化 pm-mcp 项目台账（.pm/、PROJECT.md、AGENTS.md），登记 3 个模块与 M1 里程碑、T-001/T-002 任务及 ADR-001。本次未改动任何源码，全部为运行时配置与台账写入。

改动文件（7）: .pm/project.json, .pm/governance.json, .pm/roadmap.json, .pm/tasks.json, .pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md, PROJECT.md, AGENTS.md

下一步: T-001：观察 CodeArts 在家内轮询下的 429 队尾表现，必要时关闭 routingSink 或调回 order；T-002：决定是否给工厂/platform 建 git 仓库以启用 pm-mcp 的 Git 对账；按需继续接入其它平台账号并纳入定时签到；后续用 get_status 恢复上下文

