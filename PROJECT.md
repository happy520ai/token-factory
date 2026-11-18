# token管理工厂 — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-11-18T11:45:44.084Z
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

▶ [████████░░] 82% M1 Coding Hub 平台上线运行（14/17）
- ⚠️ 重构被挤出: M1 Coding Hub 平台上线运行 重构类占比 12% < 配额 20%

## 🎯 当前焦点
- 🔄 T-016 Coding Hub 迁移 Cloudflare 托管（步骤 0/4） → 下一步: 等用户回来拍板域名；期间不动服务器开关机。若需省额度，只能停容器不能停实例。

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ✅ 无 |
| 债务（反挤出） | ⚠️ 3 条，最老 4 天 |
| churn（变更率） | ⚠️ 热点 platform/apps/server/src/routes.ts(10), platform/README.md(9), platform/packages/ui/src/App.tsx(9) |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 13 条记录 |
| 测试背书 | 3/17 个功能带测试 |
| 语义治理 | 4 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ✅ 2026-11-18 11:45（命令 2/2；证据 tests_observed） |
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
- 总览: backlog 4 · done 20 · in_progress 1
- [in_progress] T-016 Coding Hub 迁移 Cloudflare 托管 (feature)

## 🧩 功能清单
### platform
- 🧪 无测试 F-001 统一模型网关 — /gw/v1/* 同时兼容 OpenAI Chat/Responses 与 Anthropic Messages，按 pool/、magpie/ 前缀与规则路由
- 🧪 无测试 F-002 双引擎状态聚合 — 控制面聚合两个引擎的展示用快照：引擎状态、账号数、额度、Token、路由，供控制台与 API 读取
- 🧪 无测试 F-004 账号池管理 — 账号新增/启停/删除、OAuth 与令牌接入、每日定时签到与补签、余额刷新
- ✅ F-005 项目台账存储 — SQLite 台账：密钥信封、客户端 Token、模型路由、网关请求日志、用量与事件
- 🧪 无测试 F-006 路由策略自动化 — 按真实流量自动生成并下发 per-model 路由 profile，处理过期额度与重复模型
- 🧪 无测试 F-007 Web 控制台 — 浏览器控制台：总览、账号、福利、网关、配置、用量、设置
- 🧪 无测试 F-009 跨引擎互通（裸名解析 + 接力） — 裸模型名同时查两套引擎的模型目录并自动选择；主引擎不可用时（404/429/5xx/连不上）自动改用另一套的同名模型重试一次
- 🧪 无测试 F-010 F-010 模型别名管理 — 设置页「模型别名」面板 + /api/agent2api/model-mappings 三个端点，透传 Agent2API mapping API；添加/删除立
- 🧪 无测试 F-012 F-012 模型目录一键同步 — 控制台「网关 → 模型目录」的「立即同步上游目录」按钮 + POST /api/agent2api/models/refresh：透传引擎 POST /api/
- 🧪 无测试 F-014 秒悟 Meoo 一键接入（含免费额度复用） — npm run meoo 一键接入秒悟 Meoo：OAuth 登录（cli.compat + project.read）、优先复用账号下已开通云服务的项目、否则
- 🧪 无测试 F-015 ModelBest OCR 接入（本地池代理 + onboard.mjs modelbest） — 把 ModelBest（含 MiniCPM-OCR-Jev OCR 质量评估）接入 Coding Hub：onboard.mjs modelbest 子命令校验
- ✅ F-017 F-021 每日推荐模型（临期积分优先 + 账号分摊） — 总览页「今日推荐」：实时聚合 Agent2API 账号池积分包，按临期紧急度 + 可用账号数（兼顾分摊速度）打分，给出 3+ 个候选模型，每项标注优先账号、到期
- ✅ F-018 F-022 密钥池全量托管（自定义提供商） — 把外部密钥池迁入 Coding Hub：Agent2API 自定义 provider + 账号池托管多把上游 key（引擎按优先级轮换），控制台「配置 → 自定
### engines
- 🧪 无测试 F-003 引擎进程监督 — 独立进程拉起 Magpie 与 Agent2API，健康检查、崩溃重启、启动前端口守卫
### deploy
- 🧪 无测试 F-008 桌面与服务器形态 — Electron 壳 + 免安装服务器包：桌面端在 utility process 跑控制面并自动拉起引擎
### accounts
- 🧪 无测试 F-011 账号页签到状态与积分变化可视化 — 控制面代理 Agent2API checkin-center/checkin-records；账号页展示今日签到概览、每账号签到列、最近签到记录；刷新余额返回前
### gateway
- 🧪 无测试 F-016 网关模型广告可选思考挡位 — /gw/v1/models 在 id/name/ownedBy 之外，向客户端广告每个模型的可选推理挡位：supportsReasoning、reasoning

## 🏛️ 架构决策（最近）
- [ADR-018-CatPaw-不改用-IDE-的模型清单接口，接受-MaaS-目录](.pm/decisions/ADR-018-CatPaw-不改用-IDE-的模型清单接口，接受-MaaS-目录.md)
- [ADR-017-ZCode-模型清单按「近30天真实调用」重建，并清理失效本地池供应商](.pm/decisions/ADR-017-ZCode-模型清单按「近30天真实调用」重建，并清理失效本地池供应商.md)
- [ADR-016-网关模型推理挡位：对外广告可选挡位，绑定固定各自最高档](.pm/decisions/ADR-016-网关模型推理挡位：对外广告可选挡位，绑定固定各自最高档.md)
- [ADR-015-Coding-Hub-改用-Cloudflare-Tunnel-方案（放弃-Co](.pm/decisions/ADR-015-Coding-Hub-改用-Cloudflare-Tunnel-方案（放弃-Co.md)
- [ADR-014-ModelBest-OCR-接入：引擎与上游之间加本地池代理做流式归一化](.pm/decisions/ADR-014-ModelBest-OCR-接入：引擎与上游之间加本地池代理做流式归一化.md)

## 📜 最近会话
- 2026-11-18 [?] T-025 修 readiness：magpie 自更新后不再被误判为 binary incomplete（清偿 T-024）：已修：service.ts 的 readiness 不再按字节数精确比对 engines/manifest.json，改为「二进制存在且非空即就绪」，缺失才提示 run npm run fetch-engines。依据：fetch-engines 下载后已校验 publisher sha256 与精确大小并原子 rename，平台侧无需重复完整性校验。重启平台后 /api/status readiness={magpie:null,agent2api:null}，magpie running/healthy（pid 56816，version 0.1.4445），agent2api running/healthy。
  - 改动: platform/apps/server/src/service.ts
- 2026-11-18 [zcode] 排查并恢复 Coding Hub：19:09 左右平台+两引擎进程被整体终止（原因未核实），导致控制台 8480 打不开。用计划任务入口 schtasks /run CodingHub-Autostart 重启平台与 agent2api，再 POST /api/engines/magpie/restart 绕过 readiness 校验拉起 magpie。现 8480/3425/3430/3065 全部就绪，两引擎 running/healthy。未改源码；遗留 readiness 对 magpie 自更新版本的误报（债务 T-024）。
- 2026-11-18 [zcode] Coding Hub 侧：POST /api/agent2api/models/refresh 同步上游目录（11 刷新/20 跳过/1 失败=qwenwork，保留原清单），合并目录仍 1000（magpie 30 + 池 970），无新增/下线。ZCode 侧（~/.zcode/v2/provider_config.json，已备份 .bak-update-models-20261118105805808）：把 coding-hub 供应商模型清单从写死 31 个重建为近30天真实调用的 38 个（路由策略集合，规范名，按用量排序），并移除失效的 openxlab-pool/xfyun-pool（代理 8793/8794 已停）。
  - 改动: platform/data/tmp/update-zcode-models.mjs
- 2026-11-18 [zcode] 按用户要求给两个 CatPaw 账号做「前缀隔离」，并纠正之前的错误结论。1) 纠正：之前几次「CatPaw 端到端验证」实际落在 workbuddy/trae 账号（日志 provider=workbuddy，priority 7/26），因为同名模型被高优先级 provider 抢走；CatPaw 账号 priority 87/88 被压住。2) 隔离机制：给 10 个 catpaw 模型建引擎别名 catpaw-<模型>（provider=catpaw），请求只走 catpaw 账号；已出现在 /gw/v1/models，裸名与 pool/catpaw-<模型> 均可调用。实测日志 provider=catpaw、account=catpaw-account-45bcf25f…。3) 限制器：catpaw 账号余额读数为 0（体验版 plan_free），引擎默认 balance 限制器会把账号全拦；已对两个账号 PATCH {limiterGroups:[]} 清空。4) 额度：体验版只覆盖 LongCat-2.5（实测返回美团「妙手」回复，通）；glm-5.3-flash/kimi-k3/MiniMax-M3.1-Flash 上游回「当前余额不足，请购买」。5) 另核实会话粘性：同一会话（相同 x-session-id 或相同开头消息）连续请求落在同一账号，不同会话才换。
- 2026-11-18 [zcode] 追加接入第二个 CatPaw 账号。OAuth 入池后账号 catpaw-account-2c3cc6bdef...，name OFX680880166，provider catpaw，enabled，priority 88；与已有 xfE888133863（priority 87）是两个不同账号，不是重复。Agent2API 账号总数 88→89（平台 /api/accounts 计 92）。网关实测 pool/MiniMax-M3.1-Flash 仍正常（返回「1+1=2。」）。注意：平台默认 spread/rotate 策略会把这些模型名在多个 provider（含 catpaw 两个账号）之间轮流，与用户「按次计费、不做分流」的意向需对齐。

---
stack: TypeScript, Node.js, React, Fastify, SQLite, Electron, Docker · modules: platform, engines, deploy · exposure: local · license: 未声明
