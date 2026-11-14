# 变更日志（自动生成，来自 sessions.json）

## 2026-11-14 — zcode

完成 T-002：在 F:\token管理工厂 初始化 git 仓库（main），首次提交 b464d61（79 个源码/文档/台账文件）；新增根 .gitignore 隔离运行态数据、上游下载缓存、发布包与密钥，platform/ 沿用其已有规则，密钥与数据库均未入库。随后按 pm-mcp 建议完善治理：update_project 配置 scan_ignore 排除下载缓存/运行数据/引擎二进制与产物，重新快照得到干净基线（73 文件 / 12846 行，此前混入 magpie 上游源码 1.6M 行）；登记 F-001~F-008 功能与 tooling/deploy 模块；annotate_file 登记 15 个核心文件用途（索引覆盖率 21%）。audit_structure 全绿，Git 对账已启用并核对一致。

改动文件（8）: .gitignore, .pm/governance.json, .pm/project.json, .pm/features.json, .pm/file-notes.json, .pm/tasks.json, .pm/snapshots/snap-20261114-040322.json, PROJECT.md

下一步: T-001：观察 CodeArts 家内轮询下的 429 队尾表现（看 data/logs/agent2api.log 的 account= 分布）；复杂度预算超限的 6 个文件尚未登记债务，需要时用 add_task(type=debt) 补录并排重构配额；文件用途索引覆盖率 21%，可继续对高频阅读的文件调用 annotate_file

## 2026-11-14 — zcode

为 Coding Hub 接入两个华为云 CodeArts 账号（OAuth 网页授权），建立每日 12:10 的 CodeArts 定时签到任务并验证通过；实测统一网关可路由到 CodeArts 独占模型（openpangu-2.0-flash），确认两账号可用性后把引擎全局路由策略改为「家内轮询 + 会话粘性=session」，使两个账号开始交替承接流量。最后在 F:\token管理工厂 初始化 pm-mcp 项目台账（.pm/、PROJECT.md、AGENTS.md），登记 3 个模块与 M1 里程碑、T-001/T-002 任务及 ADR-001。本次未改动任何源码，全部为运行时配置与台账写入。

改动文件（7）: .pm/project.json, .pm/governance.json, .pm/roadmap.json, .pm/tasks.json, .pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md, PROJECT.md, AGENTS.md

下一步: T-001：观察 CodeArts 在家内轮询下的 429 队尾表现，必要时关闭 routingSink 或调回 order；T-002：决定是否给工厂/platform 建 git 仓库以启用 pm-mcp 的 Git 对账；按需继续接入其它平台账号并纳入定时签到；后续用 get_status 恢复上下文

