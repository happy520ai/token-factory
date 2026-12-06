# token管理工厂 — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-11-28T04:12:45.109Z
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

▶ [████████░░] 78% M1 Coding Hub 平台上线运行（28/36）
- ⚠️ 重构被挤出: M1 Coding Hub 平台上线运行 重构类占比 6% < 配额 20%

## 🎯 当前焦点
- 🔄 T-016 Coding Hub 迁移 Cloudflare 托管（步骤 0/4） → 下一步: 等用户回来拍板域名；期间不动服务器开关机。若需省额度，只能停容器不能停实例。（11 天前的断点，可能过期——建议刷新 checkpoint）
- 🔄 T-051 把 openxlab-farm 目录里的全部 key 提取并纳入 Magpie（书端 39 + 星驰 2）（步骤 5/5） → 下一步: 无需后续动作。若以后要补回配额恢复的 key，用 magpie provider keys openxlab add - 重新导入。
- 🔄 T-052 星驰 7 把 key 接入 ZCode 模型列表 + 4 账号被封原因归因（步骤 4/4） → 下一步: 重启 ZCode 后确认模型选择列表里出现 xingchi/gpt-6.1-sol、且 pool/xingchi-gpt-6.1-sol 消失。若仍需排查封号，需拿到站点封号通知原文（目前只有本地日志证据）。
- 🔄 T-060 Nov Apis 三 key 轮换池接入 Coding Hub（步骤 7/9）
- 🚫 T-062 ws-adapter 三处遗留：凭证刷新写死主账号、finally rejection 泄漏、死启动脚本（步骤 4/6） → 下一步: 若要重试：①先在浏览器里确认四个账号页面能正常聊天且无排队；②用已改好的适配器只打 1 次小 prompt 验证协议（不要连续探测，每次探测都占槽位）；③成功后务必把 capture-mbtc.mjs 的 Page.reload 改成不重载，否则每次开机重导都会占掉一个槽位。
- 🚫 T-063 接入科大讯飞 AStudio 账号托管（步骤 2/4） → 下一步: 取得 AStudio 官方认可的第三方接口文档、更新插件的正式授权方式或受支持的接入令牌后，验证账号入库和一次网关调用。星火 API 接入与 AStudio 托管分开。
- 🚫 T-065 托管 OpenCode Console / Go 官方 API（步骤 1/4） → 下一步: 用户在 OpenCode Console 确认所用方案，并把官方 Key 保存到本机安全位置或在现有提供商表单录入。随后按官方端点创建提供商和实际模型映射，回读并经 Coding Hub 完成一次最小推理。
- 🚫 T-072 接入 TokenRouter 五 Key 并验证模型路由（步骤 3/4） → 下一步: 另行修复gateway.ts既有5处TypeScript构建类型错误，重跑test/build/typecheck全矩阵成功后将T-072置done；TokenRouter当前已可使用，无需再做Key入库或探测付费模型。
- 🚫 T-073 接入 QuWork 托管账号每日自动签到（步骤 2/3） → 下一步: 独立修复gateway.ts既有五处类型错误并重跑完整质量矩阵后将T-073/T-072置done。签到当前已在后台运行，不要重复重启或重复领取。
- 🔄 T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本（步骤 2/4） → 下一步: 剩余可选：OfficeAce 重登恢复3账号、启动 AWS 8796（账号仍禁用需重建）、等 Qoder 上游恢复复测。

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ⚠️ 1 项（功能入口文件或 done 任务关联文件缺失） |
| 债务（反挤出） | ⚠️ 8 条，最老 13 天 |
| churn（变更率） | ⚠️ 热点 platform/apps/server/src/routes.ts(22), platform/packages/ui/src/api.ts(19), platform/packages/ui/src/App.tsx(17) |
| 安全 | ⚠️ 53 个未处理（高危 38） |
| 调试知识 | 75 条记录 |
| 测试背书 | 33/52 个功能带测试 |
| 语义治理 | 4 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ✅ 2026-11-28 03:38（命令 16/16；证据 tests_observed） |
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
- 总览: backlog 8 · done 73 · in_progress 8 · cancelled 1 · blocked 6
- [in_progress] T-016 Coding Hub 迁移 Cloudflare 托管 (feature)
- [in_progress] T-051 把 openxlab-farm 目录里的全部 key 提取并纳入 Magpie（书端 39 + 星驰 2） (feature)
- [in_progress] T-052 星驰 7 把 key 接入 ZCode 模型列表 + 4 账号被封原因归因 (fix)
- [in_progress] T-060 Nov Apis 三 key 轮换池接入 Coding Hub (feature)
- [in_progress] T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本 (chore, M1)
- [in_progress] T-084 Coding Hub 网页能力对齐桌面端，取消用户安装授权桌面版的依赖 (feature, M1)
- [in_progress] T-087 网关临期积分强制前置并覆盖新模型首次调用 (fix)
- [in_progress] T-096 跨模型故障转移端到端验收 (chore)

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
- ✅ F-019 AIHOT 羊毛与免费额度福利面板 — 控制面每日同步 AIHOT free-tokens 活动与 awesome-freellm-apis 免费 API 清单；控制台展示活动类型/有效期/实名与客户
- ✅ F-022 直连语音提供商（Rime TTS/STT 密钥池） — 直连语音提供商：Rime 密钥池（SecretBox 加密、多 key 轮换/故障转移）、网关 /gw/v1/audio/speech（TTS）与 /gw/v1
- ✅ F-033 Nov Apis 三 key 轮换池 — novapis.com 的 3 把 key 作为 agent2api 自定义 provider（custom-25534562cdf0「Nov Apis」）入库
- ✅ F-044 账号模型工作看板与手动网关接入 — T-076：账号×模型供给矩阵、请求统计/速度/首响应、实时请求与分页明细；筛选竞态保护。Agent2API以独立routing group+单账号白名单接入别
- ✅ F-048 Arena 独立操作面板 — 手动授权的 Arena 双路评估 UI：网关 Key 鉴权、副作用单次勾选消费、Abort 取消、内存态敏感材料、双通道/工具事件安全展示。服务端接口由另一 a
- ✅ F-049 Arena 正常登录浏览器中继 — 交互式 MV3 扩展 + 本机单次授权内存 broker + 按平台身份分流的网关适配。正常网站登录、用户手动发送后被动捕获双通道结果；不导出网站凭据、不自动发
- ✅ F-055 Linkup 六密钥轮换搜索与网页提取 MCP — ZCode 本机 stdio MCP 暴露 linkup_search/linkup_fetch/linkup_pool_status；6 把 key 经 AE
### engines
- 🧪 无测试 F-003 引擎进程监督 — 独立进程拉起 Magpie 与 Agent2API，健康检查、崩溃重启、启动前端口守卫
- ✅ F-021 模型目录能力元数据 — 模型目录能力元数据：/gw/v1/models 与 /api/models 每个模型带 kind（chat/image/video/audio）、inputMo
### deploy
- 🧪 无测试 F-008 桌面与服务器形态 — Electron 壳 + 免安装服务器包：桌面端在 utility process 跑控制面并自动拉起引擎
### accounts
- 🧪 无测试 F-011 账号页签到状态与积分变化可视化 — 控制面代理 Agent2API checkin-center/checkin-records；账号页展示今日签到概览、每账号签到列、最近签到记录；刷新余额返回前
- ✅ F-041 QuWork 多账号托管池 — 从本机已登录 QuWork 客户端导入本人账号；按session.user.id稳定身份追加新账号/定向同步同账号，旧无marker账号显式迁移。账号页提供管理
### gateway
- 🧪 无测试 F-016 网关模型广告可选思考挡位 — /gw/v1/models 在 id/name/ownedBy 之外，向客户端广告每个模型的可选推理挡位：supportsReasoning、reasoning
- ✅ F-037 会话轮次限额自动换账号 — 上游对单条会话硬卡轮次（HTTP 400 provider_code=session_turn_limit_exceeded）时，网关探测错误体 provide
### platform/apps/server
- ✅ F-020 网关上游请求体上限护栏 — 按模型匹配上游请求体硬上限（秒悟 Meoo 1 MiB），超限在网关直接返回 413 清晰错误，不再白跑账号池重试
- ✅ F-026 星驰持续重试与截断续接（loopback 恢复网关） — 在 127.0.0.1:8481 前置恢复层：仅对 pool/xingchi-gpt-6.1-sol 生效，临时故障无次数/总时长上限重试（退避+Retry-A
### coding-hub/engines
- 🧪 无测试 F-024 星驰 API 密钥托管与每日签到 — 三把 xingchiapi key 托管进 Coding Hub 账号池（自定义提供商 protocol=responses + clientEmulation
- 🧪 无测试 F-035 AWS Quick 网页聊天池（4 账号 WS 适配器） — 把 quick.aws.com 网页聊天托管进 Coding Hub：D:\awsquick-pool\ws-adapter.mjs 直连 Quick 的 ws
### usage
- ✅ F-025 模型消耗看板（按模型用量与费用） — 用量页的「模型消耗」看板：按窗口（今日/7/30/全部）汇总两个引擎的每模型调用数、输入/缓存读/输出 token、占比、缓存命中率与 Magpie 计费；跨引
### 未分组
- 🧪 无测试 F-027 Magpie 多 key 密钥池纳管（openxlab / xingchi） — 通过 Magpie CLI（magpie provider add / provider keys <id> add -）把外部密钥池批量纳管为 Magpie 
- ✅ F-036 AStudio 本地账号托管页 — 已登录的 Coding Hub 管理员可从 Token 羊毛或直达链接打开 AStudio 专用凭证接入页，复用 Agent2API 令牌接口。页面不提供讯飞 
- ✅ F-043 QuWork 托管账号每日自动签到 — 复用托管开关，以官方 daily-reward/status→claim→status 流程独立调度；状态加密持久化，按官方刷新时间跨日检查，失败退避；验证码/
- ✅ F-046 工作看板完整账号状态与配置删除（platform） — T-077：工作看板独立全量账号清单，活跃/近期/长期未使用/暂无记录与健康状态分离；按7天阈值显示完整闲置天数。Agent2API支持名称/启用/优先级，Ma
- ✅ F-051 星驰API每日自动签到 — 使用站点refresh_token查询并领取每日奖励，不使用推理API key签到。默认响应后3秒请求间隔，HTTP429停止整轮，不自动重试；轮换凭证即时原子
### benefits
- ✅ F-028 福利接入添加轮换账号 — 已接入的免费 provider 行可点「添加轮换」：同 provider 追加新账号入 agent2api 池做引擎自动轮换，不覆盖旧密钥；专用端点 conne
### mesh
- ✅ F-029 账号调度网（mesh） — 模型×账号矩阵、账号健康台账（余额/到期/最后使用/成功率）、半自动治理建议与一键应用；判定规则区分凭证/容量/客户端断开三类错误；网关媒体请求 Magpie 
### deals
- ✅ F-030 羊毛五源聚合与双引擎选边接入 — deal_feed 五源聚合（aihot/aihot-news/freellm/freetoken/ai-welfare）+ 源健康；按能力自动选边（账号型→A
### voice
- ✅ F-031 直连语音提供商托管（Rime + ElevenLabs TTS） — 控制面直连语音提供商：OpenAI 音频协议翻译成 Rime（Bearer、扁平 body）与 ElevenLabs（xi-api-key、voice_id 路
### onboard
- ✅ F-032 商汤小浣熊（raccoon）账户托管 — 把商汤代码小浣熊账户接入 Coding Hub：支持 /api/onboard/start 拉起官方 OAuth 授权页（desktop 分支走 office-
### image-gen
- ✅ F-034 生图入口（控制台面板 + CLI 脚本） — 在 8480 控制台加「生图」页：选池内可生图模型（读引擎目录 kind=image 且 supportsImageGeneration）+ 填提示词 + 选尺
### platform-scripts
- 🧪 无测试 F-038 秒悟 Meoo 每日登录积分自动巡检 — Meoo 无签到按钮，每日积分由 GET /api/mc/entitlement/init 服务端自动发放；会话为 httpOnly+签名，Node 直接带 c
- 🧪 无测试 F-039 小浣熊 token 自动巡检与重建 — 小浣熊 xhx_token 设备绑定且上游禁用旧刷新接口，失效后引擎无法续期；引擎 PATCH {token} 返 200 但不落地，必须删旧号+顶层 toke
### onboarding
- ✅ F-040 QuWork 托管（llmToken→Agent2API 自定义提供商） — 幂等脚本读取本机 QuWork 客户端已登录的 llmToken（只读 SQLite，不改源库），按 baseUrl/name 去重地在 Agent2API 建
### provider-routing
- ✅ F-042 TokenRouter 五 Key 轮换池 — 通过 Magpie 自定义 OpenAI 兼容 provider 接入 api.tokenrouter.com/v1，托管五把 Key，rotate 轮换，仅暴
### Coding Hub 网关与自动路由
- ✅ F-050 网关积分临期优先路由 — 按真实正余额和到期时间为模型配置7天临期优先，临期账号并发及失败时保留普通账号回退；新模型首请求前按需准备路由，临期候选压过会话粘性与跨引擎轮询。
- ✅ F-052 临期优先的性能底线与额度可信度 — 扩展网关临期优先：只读账号×同模型请求记录，足量样本下以调用稳定性/首响应/生成速度作底线，合格或待验证候选仍按积分到期排序；低于底线只取消优先、不清空备用池。
### server
- ✅ F-053 管理面板快照查询并发合并与 CJS 根路径兜底 — 并发管理面板账号网与每日推荐快照共享进行中查询，同时保持缓存时长、强制刷新和数据失效语义；CJS bundle 从模块位置推导平台根目录。
- ✅ F-054 ZCode smart-route 临期优先账号路由入口 — 配置入口：ZCode 本机 provider_config.json 新增 smart-route（coding-hub），网关持久化精确别名指向 Agent2
- ✅ F-056 智能路由跨模型故障转移 — 仅对裸模型名的纯文本 chat/Responses 请求启用：先穷尽原模型可用账号和引擎候选；仅在模型级明确可切换失败后，按新鲜临期额度与近期真实成功证据选择最

## 🏛️ 架构决策（最近）
- [ADR-033-Tabstack-不入池（无对话端点，仅工具型-API）](.pm/decisions/ADR-033-Tabstack-不入池（无对话端点，仅工具型-API）.md)
- [ADR-032-星驰链路韧性：证据与轮换位置落库、流内错误检测、524-缩窗重试](.pm/decisions/ADR-032-星驰链路韧性：证据与轮换位置落库、流内错误检测、524-缩窗重试.md)
- [ADR-031-星驰-100-model-turn-上限：双预算截断-+-文案面吃宽](.pm/decisions/ADR-031-星驰-100-model-turn-上限：双预算截断-+-文案面吃宽.md)
- [ADR-030-20-轮上限改「证据驱动截断」，截断从截肢改折叠](.pm/decisions/ADR-030-20-轮上限改「证据驱动截断」，截断从截肢改折叠.md)
- [ADR-029-QuWork-自定义提供商别名不带-pool-前缀（网关自动加命名空间）](.pm/decisions/ADR-029-QuWork-自定义提供商别名不带-pool-前缀（网关自动加命名空间）.md)

## 📜 最近会话
- 2026-11-28 [?] T-095 智能路由增加跨模型故障转移：已完成跨模型备用模型故障转移：原模型候选优先；基于近期成功及新鲜临期额度证据选择最多 2 个兼容文本模型；显式路由、多模态、结构化输出、永久拒绝等场景不跨模型重试；保留完整请求参数并限制重试预算，增加审计日志与响应标记。原先怀疑的 404 缺口经核查不存在：模型级 model_not_found 已允许回退，普通 route not found 则不跨模型重放。未重启 8480，源码改动尚未在当前运行实例生效。
  - 改动: platform/apps/server/src/gateway.ts, platform/apps/server/src/service.ts, platform/apps/server/src/recommendations.ts, platform/apps/server/src/model-fallback.ts, platform/apps/server/test/gateway-session-rotation.test.ts, platform/apps/server/test/model-fallback.test.ts, platform/README.md
- 2026-11-28 [?] T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十四轮（D-0073，重启 08:10:04）：池里混有 chat-only 账号，带 tools 的请求会被 400；网关之前直接透传。现在识别该文案就换号（复用 canRetry 预算门），不把 invalid_request 甩给客户端。160/160 轮次集成、602/602 全量；重启后 16/16 请求 200。
- 2026-11-27 [?] T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十三轮（D-0071，重启 07:53:59）：星驰自身流超时（~3分10秒）杀长回答，而重试预算已被首次尝试耗尽——新增「超时→狠裁（6锚/30assistant/48KB）+ 新会话重试一次」专用分支，不受预算限制。全量 602/602，线上流式正常。
- 2026-11-27 [?] T-094 Coding Hub 控制台外壳与总览视觉改版（仅 UI）：完成控制台外壳、分组导航、独立总览、七日引擎请求趋势与模型 Token Top 5，保留现有12页入口和已有未提交功能。页面级503故障模拟确认保留旧图表并显示失败提示；撤销临时拦截后重新加载真实数据，失败提示消失。未重启网关、未改账号/密钥/路由配置、未部署构建产物。
  - 改动: platform/packages/ui/src/App.tsx, platform/packages/ui/src/Overview.tsx, platform/packages/ui/src/console.css, platform/packages/ui/src/main.tsx, platform/packages/ui/test/overview.test.ts
- 2026-11-27 [?] T-095 智能路由增加跨模型故障转移：已确认现有网关仅同模型级联，显式路由已有不可跨引擎测试；测试使用临时HTTP假引擎，不需触碰8480。两个只读子agent均因provider认证失败未获得结果，主agent继续。工作区有大量既有改动，将只做小范围补丁。

---
stack: TypeScript, Node.js, React, Fastify, SQLite, Electron, Docker · modules: platform, engines, deploy · exposure: local · license: 未声明
