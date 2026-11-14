# token管理工厂 — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-11-14T03:56:54.399Z
> 统一 AI 账号与网关工作台：把 Magpie（Agent 接线）与 Agent2API（账号池/额度）组合成 Coding Hub 控制台，管理多平台账号、额度快照、模型路由与每日签到。

## 🗺️ 路线图

```mermaid
flowchart LR
  M1["M1 Coding Hub 平台上线运行"]:::planned
  classDef done fill:#9ca3af,stroke:#6b7280
  classDef active fill:#86efac,stroke:#16a34a
  classDef planned fill:#e5e7eb,stroke:#9ca3af
  classDef paused fill:#fde68a,stroke:#d97706
```

○ [░░░░░░░░░░] 0% M1 Coding Hub 平台上线运行（0/2）

## 🎯 当前焦点
- （无进行中任务。从 backlog 挑一个开始，或 add_task 创建。）

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ✅ 无 |
| 债务（反挤出） | ✅ 无未清债务 |
| churn（变更率） | ✅ 无热点 |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 0 条记录 |
| 测试背书 | — |
| 语义治理 | 3 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ⚠️ 尚无真实执行记录 |
| 标准化验收 | ⚠️ 尚无正式评价报告 |
| 自动编排 | — no-goal（尚未设置最终目标（set_goal））· 并发 3 · 轮次 0/40 |

## 🧭 模块与语言治理
- deploy [ops] Markdown+PowerShell · owner Administrator · roots _share
- engines [engine] Binary+JSON · owner Administrator · roots platform/engines
- platform [app] TypeScript+React+SQLite · owner Administrator · roots platform
- 策略: ownership=true · declared-deps=true · public-interfaces=true · unresolved=true · source-coverage≥80% · semantic≥heuristic · regex-fallback=allowed · quality=test,build
- 实时语义结果：pm://architecture / audit_governance；跨仓：pm://portfolio。

## 📋 任务
- 总览: backlog 2

## 🧩 功能清单
- （暂无登记。功能落地后用 register_feature 登记，回答「这个项目有哪些功能」。）

## 🏛️ 架构决策（最近）
- [ADR-001-CodeArts-账号改用「家内轮询」分摊流量](.pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md)

## 📜 最近会话
- 2026-11-14 [zcode] 为 Coding Hub 接入两个华为云 CodeArts 账号（OAuth 网页授权），建立每日 12:10 的 CodeArts 定时签到任务并验证通过；实测统一网关可路由到 CodeArts 独占模型（openpangu-2.0-flash），确认两账号可用性后把引擎全局路由策略改为「家内轮询 + 会话粘性=session」，使两个账号开始交替承接流量。最后在 F:\token管理工厂 初始化 pm-mcp 项目台账（.pm/、PROJECT.md、AGENTS.md），登记 3 个模块与 M1 里程碑、T-001/T-002 任务及 ADR-001。本次未改动任何源码，全部为运行时配置与台账写入。
  - 改动: .pm/project.json, .pm/governance.json, .pm/roadmap.json, .pm/tasks.json, .pm/decisions/ADR-001-CodeArts-账号改用「家内轮询」分摊流量.md, PROJECT.md, AGENTS.md

---
stack: TypeScript, Node.js, React, Fastify, SQLite, Electron, Docker · modules: platform, engines, deploy · exposure: local · license: 未声明
