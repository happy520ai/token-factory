# 变更日志（自动生成，来自 sessions.json）

## 2026-11-18 — 未知

T-025 修 readiness：magpie 自更新后不再被误判为 binary incomplete（清偿 T-024）：已修：service.ts 的 readiness 不再按字节数精确比对 engines/manifest.json，改为「二进制存在且非空即就绪」，缺失才提示 run npm run fetch-engines。依据：fetch-engines 下载后已校验 publisher sha256 与精确大小并原子 rename，平台侧无需重复完整性校验。重启平台后 /api/status readiness={magpie:null,agent2api:null}，magpie running/healthy（pid 56816，version 0.1.4445），agent2api running/healthy。

改动文件（1）: platform/apps/server/src/service.ts

## 2026-11-18 — zcode

排查并恢复 Coding Hub：19:09 左右平台+两引擎进程被整体终止（原因未核实），导致控制台 8480 打不开。用计划任务入口 schtasks /run CodingHub-Autostart 重启平台与 agent2api，再 POST /api/engines/magpie/restart 绕过 readiness 校验拉起 magpie。现 8480/3425/3430/3065 全部就绪，两引擎 running/healthy。未改源码；遗留 readiness 对 magpie 自更新版本的误报（债务 T-024）。

下一步: 观察 19:09 的全栈终止是否复发（系统日志无崩溃记录，原因未定）；决定是否正式修 readiness：让 service.ts 的二进制校验容忍 magpie 自更新（T-024 候选修法）

## 2026-11-18 — zcode

Coding Hub 侧：POST /api/agent2api/models/refresh 同步上游目录（11 刷新/20 跳过/1 失败=qwenwork，保留原清单），合并目录仍 1000（magpie 30 + 池 970），无新增/下线。ZCode 侧（~/.zcode/v2/provider_config.json，已备份 .bak-update-models-20261118105805808）：把 coding-hub 供应商模型清单从写死 31 个重建为近30天真实调用的 38 个（路由策略集合，规范名，按用量排序），并移除失效的 openxlab-pool/xfyun-pool（代理 8793/8794 已停）。

改动文件（1）: platform/data/tmp/update-zcode-models.mjs

下一步: 重启 ZCode 后确认模型列表加载为 38 项、openxlab/xfyun 已消失；若被内存配置回写需退出 ZCode 后重跑 platform/data/tmp/update-zcode-models.mjs；qwenwork 上游目录刷新失败，可在控制台再点一次「立即同步上游目录」或检查该账号登录态

## 2026-11-18 — zcode

按用户要求给两个 CatPaw 账号做「前缀隔离」，并纠正之前的错误结论。1) 纠正：之前几次「CatPaw 端到端验证」实际落在 workbuddy/trae 账号（日志 provider=workbuddy，priority 7/26），因为同名模型被高优先级 provider 抢走；CatPaw 账号 priority 87/88 被压住。2) 隔离机制：给 10 个 catpaw 模型建引擎别名 catpaw-<模型>（provider=catpaw），请求只走 catpaw 账号；已出现在 /gw/v1/models，裸名与 pool/catpaw-<模型> 均可调用。实测日志 provider=catpaw、account=catpaw-account-45bcf25f…。3) 限制器：catpaw 账号余额读数为 0（体验版 plan_free），引擎默认 balance 限制器会把账号全拦；已对两个账号 PATCH {limiterGroups:[]} 清空。4) 额度：体验版只覆盖 LongCat-2.5（实测返回美团「妙手」回复，通）；glm-5.3-flash/kimi-k3/MiniMax-M3.1-Flash 上游回「当前余额不足，请购买」。5) 另核实会话粘性：同一会话（相同 x-session-id 或相同开头消息）连续请求落在同一账号，不同会话才换。

下一步: CatPaw 第三方模型（glm/kimi/MiniMax/deepseek）需升级付费套餐才能用；LongCat-2.5 可用；若后续拿到付费 CatPaw 账号，同样需要清 limiterGroups 并建 catpaw- 前缀别名

## 2026-11-18 — zcode

追加接入第二个 CatPaw 账号。OAuth 入池后账号 catpaw-account-2c3cc6bdef...，name OFX680880166，provider catpaw，enabled，priority 88；与已有 xfE888133863（priority 87）是两个不同账号，不是重复。Agent2API 账号总数 88→89（平台 /api/accounts 计 92）。网关实测 pool/MiniMax-M3.1-Flash 仍正常（返回「1+1=2。」）。注意：平台默认 spread/rotate 策略会把这些模型名在多个 provider（含 catpaw 两个账号）之间轮流，与用户「按次计费、不做分流」的意向需对齐。

下一步: 确认是否要把 catpaw 相关模型从自动 rotate 里排除或改用固定主账号；观察两个 catpaw 账号的对话次数消耗

## 2026-11-18 — zcode

把 CatPaw 账号迁入 Coding Hub 并跑通端到端调用。核实：Agent2API 的 providers 插件含 catpaw（oauth），Magpie 无 catpaw provider。发起 OAuth（/api/onboard/start，loopback 回调 127.0.0.1:62141），用户完成授权后账号入池：engineId catpaw-account-45bcf25f...，name xfE888133863，provider catpaw，priority 87，enabled。模型目录刷新出 10 个 CatPaw 模型（pool/LongCat-2.5、glm-5.3 系列、deepseek-v4 系列、MiniMax-M3 系列、kimi-k3 系列）。网关实测：pool/MiniMax-M3.1-Flash 返回「1+1等于2。」，token 319，finish=stop；glm-5.3-flash 亦通。注意：模型目录刷新在登录前会一直报「未找到 ~/.meituan-catpaw/auth.json」，登录后即恢复，该报错不影响接入。

下一步: CatPaw 账号已可用；如需让 CatPaw 参与跨引擎分担，需在 Magpie 侧接入 catpaw（当前不可行）；留意该账号额度/到期，必要时加入每日推荐与签到观察

## 2026-11-18 — 未知

T-023 修复 Magpie 引擎自更新后脱离监管（gave up after 11 restarts）：已恢复：结束 16:04:57 由 magpie 自更新拉起的孤儿进程树（PID 35408 + bun 子进程 20392/54068/51904），释放 3425/3430；再 POST /api/engines/magpie/restart，Supervisor 重新拉起并接管。现 magpie running、pid 39304、restarts 0、detail=healthy；/api/hello 返回 version 0.1.4445；platform.log 新增 [magpie] starting / [magpie] healthy；agent2api 不受影响（pid 34644）。根因与复发风险已记入债务 T-024。

改动文件（1）: platform/packages/core/src/supervisor.ts

## 2026-11-18 — zcode

引擎更新：Magpie 通过 magpie update 升级到 0.1.4445（原 0.1.3711），重启后健康检查 200、网关模型 30 个不变。Agent2API 未能核实更新：本地 v3.4.2，GitHub API 直连/代理返回空 body，gh-proxy 镜像不稳定（size 0），无法确认最新版本；且 fetch-engines.mjs 的版本号是硬编码常量，更新需先确定版本再改常量重拉。

下一步: 网络恢复后用 gh-proxy 镜像或 fetch-engines 的 mirror 参数核实 Agent2API 最新版本；确认版本后改 scripts/fetch-engines.mjs 的 AGENT2API_VERSION 并重新下载校验

## 2026-11-18 — zcode

打开 MiniMax 每日签到：Magpie 的 pluginCheckins 原先只有 zcode，已给 minimax-code 置 true（settings.json）并重启生效。验证 magpie accounts checkin：两个账号各 +400（MiniMax203994 1-day streak、MiniMax313676 3-day streak，幂等返回 already）。今后 Magpie 会每账号每天自动签到一次。

改动文件（1）: platform/data/engines/magpie/config/magpie/settings.json

下一步: 额度数字为 Magpie 本地缓存，可用 magpie quota/额度刷新读取最新

## 2026-11-18 — zcode

为 minimax-code 添加第二个 MiniMax 账号：CLI 插件登录（设备码 6QM6-MF34，微信扫码）成功，账号 MiniMax203994（Free，1.39/1600）与原有 MiniMax313676（570.08/2000）并存于 Magpie 的 minimax-code 插件，一个 active、一个“用完接管”。验证：Magpie 网关调用 minimax-code/MiniMax-M3.1-Flash HTTP 200；magpie accounts switch minimax-code MiniMax203994 成功（现用 203994）。路由组 group/minimax（smart，含 M3.1-Flash/M3/H3）已建。

下一步: 如需第三个账号重复 plugin login minimax-code 即可；Magpie 网关不广告自建路由组，Agent 通过 group/minimax 使用

## 2026-11-18 — zcode

MiniMax Code 订阅托管打通：Magpie 网页登录流程（微信扫码，仅支持扫一扫）成功后，providers-state 注册 minimax-code，网关 /v1/models 23→30，含 MiniMax-M3.1-Flash/M3/Image/H3/H3-Max/Hailuo-2.3。真实调用验证：Magpie 网关 3425 与 Coding Hub 网关 8480 的 magpie/minimax-code/MiniMax-M3.1-Flash 均 HTTP 200 返回「可用」。账号 MiniMax313676（Free，积分 570.04/2000）。

改动文件（1）: platform/data/engines/magpie/config/magpie/plugins.json

下一步: 如需 MiniMax Code (Global) 可再走一次插件页登录；后续可在控制台/路由组里把 minimax-code 模型纳入自动路由

## 2026-11-18 — zcode

MiniMax Code 托管排查继续：插件宿主已加载（plugin-providers.json 含 minimax-code/minimax-code-global）；发现 CLI plugin login 的登录态不落盘（plugin-auth.json 自 11/14 未变），改走 Magpie 网页登录流程（插件页→登录→选 MiniMax Code，已弹出 account.minimax.cn 登录页，码 W5JQ-2M4E）等用户完成。另：CLI plugin add 未写入 plugins.json，已手动补入 @magpie-community/opencode-minimax-auth（包已在 plugins/node_modules）。当前卡点：providers-state.json 仍只有 zcode,workbuddy，网关 /v1/models 仍 23 个，minimax-code 未注册为供应商。

下一步: 等用户在浏览器完成 MiniMax 登录后，复查 providers-state 与网关 /v1/models；若网页登录成功但仍不注册，考虑升级 Magpie 或检查该插件是否需要额外启用开关

## 2026-11-18 — zcode

调研并接入 MiniMax Code：确认 Agent2API 的 32 个 provider 无 minimax-code（订阅无法从那里托管）；改走 Magpie——插件市场有 @magpie-community/opencode-minimax-auth（提供 minimax-code / minimax-code-global）。已 magpie plugin add 安装，设备登录成功（账号 MiniMax313676，Free，积分 570.04/2000，6 个模型：MiniMax-M3.1-Flash/M3/Image/H3/H3-Max/Hailuo-2.3，另有一组原生工具）。遗留：Magpie 网关 /v1/models 仍只广告 23 个模型（providers-state.json 仅 zcode,workbuddy），minimax-code 未注册进 provider 列表，待排查（疑似需在 Magpie 页面启用/插件宿主重载）。

下一步: 排查 Magpie 网关未广告 minimax-code：试 Magpie web 界面启用 provider，或插件宿主重载；打通后通过 Coding Hub 网关 magpie/minimax-code/* 对外提供

## 2026-11-18 — zcode

把用户提供的 50X API key 追加到「50X AI」密钥池（provider custom-bb5d8b691c7c，baseUrl https://api.ai.50x.energy/v1）：账号 6→7，新账号名 50X-7，hasApiKey=true；真实调用 deepseek-ai/DeepSeek-V4.1-Flash-1017 返回 200（引擎轮换到 50X AI 6），确认新 key 已进池参与轮换。

下一步: 如需可在控制台「配置 → 自定义提供商」查看 50X AI 行（账号数 7）

## 2026-11-18 — zcode

停掉 openxlab-pool(:8793) 与 xfyun-pool(:8794) 的计划任务：Stop-ScheduledTask + Disable-ScheduledTask（任务名 OpenXLabPoolProxy / XfyunPoolProxy，保留定义可恢复）。端口 8793/8794 已释放；8790/8791/8792（key-pool/tierflow/sim）保留运行。停代理后复验引擎侧：书端 glm-5.3 与讯飞 spark-x2.6 直连上游均 200 正常，确认这两个池子已不依赖本地代理。

下一步: 重启 ZCode 后确认 lyrouter 已从模型列表消失；若被回写需退出 ZCode 后重写配置；需要时可 Enable-ScheduledTask 恢复 openxlab/xfyun 本地代理

## 2026-11-18 — 未知

T-004 控制面缺少「自定义提供商」创建入口，接入任意 OpenAI 兼容密钥只能直连引擎 API：配置页新增「自定义提供商（密钥池）」面板：列出 provider（名称/Base URL/账号数/模型数）、新建（名称+Base URL+首把 key+模型）、追加 key、拉取上游模型、保存模型清单、删除（含账号数二次确认）。后端补齐 GET/POST /api/agent2api/custom-providers、/models、/fetch-models、/remove 与 adapter.removeCustomProvider。

改动文件（3）: platform/packages/ui/src/CustomProvidersPanel.tsx, platform/packages/ui/src/App.tsx, platform/apps/server/src/routes.ts

## 2026-11-18 — 未知

T-022 四个密钥池全量托管到 Coding Hub（sim/openxlab/xfyun/lyrouter）：四个池子已迁入 Coding Hub：书端 OpenXLab 21 把 key/13 模型（custom-0fe6dbef68c4）、讯飞 2 把/1（custom-5059c351dc95）、LyRouter 1 把/41（custom-ec03c7660fea）、sim密钥池走本地代理入口 14 模型（custom-c6672c425a3b）。均为 Agent2API 自定义 provider + 引擎账号池，多 key 由引擎轮换。真实调用验证四池全部 OK（glm-5.3 / spark-x2.6 / deepseek-v4-flash / claude-sonnet-5-5）。新增控制台「配置 → 自定义提供商」面板（新建/追加 key/拉取并保存模型/删除），并补齐 5 个后端端点与 adapter.removeCustomProvider。lyrouter 已从 ZCode provider_config 移除（备份 provider_config.json.bak-remove-lyrouter-*）。

改动文件（5）: platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/CustomProvidersPanel.tsx, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-18 — 未知

T-021 每日推荐模型（临期积分优先 + 多账号分摊）：总览页新增「今日推荐」：后端 recommendations.ts 聚合账号额度与候选队列、纯函数 rankModels 打分（临期紧急度 0.5 + 可用账号数 0.3 + 积分量 0.2，同分按可用账号数）；service 集成 + GET /api/recommendations、POST /api/recommendations/refresh；前端 RecommendationsPanel 实时刷新 + 手动刷新。推荐窗口默认 30 天（独立于路由策略 3 天），可用 PLATFORM_RECOMMEND_WINDOW_DAYS/LIMIT/MAX_MODELS 调整。

改动文件（8）: platform/apps/server/src/recommendations.ts, platform/apps/server/src/service.ts, platform/apps/server/src/routes.ts, platform/apps/server/test/recommendations.test.ts, platform/apps/server/package.json, platform/packages/ui/src/RecommendationsPanel.tsx, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-17 — zcode

T-020 控制台模型目录展示固定/可选思考挡位：控制台模型目录卡片现在展示挡位状态：绑定已固定的显示绿色徽标「固定 <档>」，仅支持可选的显示「可选 low/high/max」。用与网关一致的对外名归一化匹配绑定别名，同名跨引擎共享展示。离线核验 943 个模型中 100 个显示固定、251 个显示可选、592 个无挡位；构建/typecheck/测试全绿。用户刷新控制台页面即可看到（dist 已更新，无需重启平台）。

改动文件（2）: platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-17 — zcode

把网关内已登记模型的推理挡位固定到各自可选最高档：通过 Agent2API 官方 HTTP API（POST /api/models/mappings，带 reasoning 参数）逐条写入，共 87 条成功、复核 87/87。分布 max 48 / xhigh 23 / high 15 / medium 1；另 27 条本就固定且等于其最高档，55 条无可选挡位、6 条不支持绑定，均跳过。操作前已用 sqlite3 .backup 备份引擎库。抽样请求 pool/glm-5.3-flash 返回 200 且带 reasoning_content。

改动文件（2）: platform/data/engines/agent2api/agent2api.db, platform/data/tmp/a2a-backup-20261117-110535.db

下一步: 已固定挡位的绑定在引擎下次目录刷新时可能被上游重置，若发现 reasoning 回落需重跑固定脚本（逻辑见会话记录）；如需让控制台模型目录也显示每模型的固定挡位，可在 App.tsx 模型卡片加一行（未做，等确认）

## 2026-11-17 — zcode

T-019 网关模型广告补充可选思考挡位（reasoning levels）：已让 /gw/v1/models 对下游广告每个模型的可选思考挡位：EngineModel 增加 supportsReasoning/reasoningLevels/reasoningSource，Magpie 与 Agent2API adapter 分别透传上游字段并归一化（normaliseReasoningLevels）。重启控制面后实测 943 个模型中 351 个带挡位（magpie/auto/glm-5.3 -> low/high/max；pool 侧 source=modelsdev）。构建、typecheck、core 测试全部通过。

改动文件（3）: platform/packages/engines/src/types.ts, platform/packages/engines/src/magpie.ts, platform/packages/engines/src/agent2api.ts

## 2026-11-17 — 未知

控制面异常退出后重启踩坑：旧 hub 的 tsx server 变成孤儿进程占住 8480，且另有一个重复 server 进程，新实例报 EADDRINUSE 启动失败。清理孤儿/重复 node 进程并确认四个端口释放后重新启动，hub 与两引擎 healthy，账号数据完好（qwenwork 5、workbuddy 11）。另外：第 6 个千问办公账号的 OAuth 授权在等待期间超时失效，未落库。

下一步: 等用户确认后重新发起千问办公 OAuth（第 6 个账号）；若再次出现 npm start 报 EADDRINUSE，先排查是否有孤儿 tsx server 占用 8480

## 2026-11-17 — 未知

添加第 5 个千问办公账号：前两次 OAuth 均因设备授权任务过期且引擎未收到完成回调失败（账号保持 4），第三次发起后用户在浏览器完成登记，引擎落库成功。复核 /api/accounts：qwenwork 账号 4→5，新账号 name=1695、enabled=true。已停掉轮询脚本并清理临时文件。

下一步: 与用户确认新账号 1695 是否为本次要接入的目标账号（页面显示主体为「聊城市巨隆恒浩商贸有限公司」）；如非目标账号，用对应千问办公账号重走一次 OAuth

## 2026-11-17 — 未知

重启本机 Coding Hub 使 T-018 的 onboard.ts 分类修正生效：停掉旧控制面（其监督器一并优雅停止两引擎）后用 npm start 重新拉起，8480/3065/3425/3430 全部恢复，agent2api 与 magpie healthy。线上 /api/onboard/capabilities 复核：qwenwork=oauth(4)、zcode=oauth、officeace/codearts/atomcode/lobsterai/doubaowork=oauth、autoclaw/astudio/modelscope=token、loomy=sms，与引擎实测一致；路由策略已按 59 个账号重算。

下一步: 无。若 ECS 生产实例也要同步此修正，需在部署新代码后同样重启（等域名拍板再动）

## 2026-11-17 — 未知

T-018 修正 onboard.ts 接入方式漂移：qwenwork 等误列为 TOKEN_ONLY：按引擎 /api/session/login/start 逐 provider 实测重写 onboard.ts 接入方式：qwenwork/zcode/zcode-intl/officeace/codearts/atomcode/lobsterai/doubaowork 移入 OAUTH_CAPABLE；TOKEN_ONLY 仅保留 modelscope/modelscope-intl/autoclaw/autoclaw-intl/astudio/qwenwork-intl（均实测明确不支持网页登录或引擎不认识）。onboardModeFor 对 21 个 provider 全量比对通过；server 构建 + npm test 6/6 + 质量矩阵 10/10 全绿。

改动文件（1）: platform/apps/server/src/onboard.ts

下一步: 无；后续新增 provider 时先实测 startLogin 再归类（已写入代码注释）

## 2026-11-17 — 未知

帮用户在本机 Coding Hub 接入第 4 个千问办公账号：发起 qwenwork OAuth 授权，用户在浏览器完成登录后自动落库。引擎实测新账号「黄银波」enabled=true，qwenwork 账号数 3→4。发现 onboard.ts TOKEN_ONLY 名单与引擎实际能力（oauth）不一致，待用户确认后修复。

下一步: 确认是否修正 apps/server/src/onboard.ts 的 provider 接入方式漂移（qwenwork 等应为 oauth）；需要时在控制台「账号」页对新账号刷新余额/设置签到

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：用户暂停域名步骤（「下次再弄」），但重要发现：ECS 上跑着用户的 Xray/iedian 代理节点，禁止停机（已记 D-0010）。当前状态：实例运行中、coding-hub 容器 healthy、平台数据完好（全新空库，账号未迁移）、CF 隧道 coding-hub-ecs 已建未用、R2 未开通。下次继续只需：选定域名（候选 dsai.stream / codinghub.stream，$4.18）→ CF 加 zone + Tunnel CNAME + cloudflared systemd + SECURE_COOKIE。

下一步: 等用户回来拍板域名；期间不动服务器开关机。若需省额度，只能停容器不能停实例。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：Phase A 基本完成：容器 coding-hub 运行健康（healthz ok、CST 时区）、magpie+agent2api 双引擎 running/healthy、控制台登录会话正常、网关 cp_ token 创建+/gw/v1/models 认证路由正常（模型列表空属预期，全新库）。期间修复三个仓库 bug（.dockerignore 误伤 packages/engines、fetch-engines tar strip-components、service.ts manifest 平台取值），均入 D-0007~D-0009。cloudflared 已装、隧道 coding-hub-ecs 已建、systemd unit 已备好（含 token，未安装）。另发现本地 data/ 有 59 个账号的完整配置（本地平台正在运行中），是否迁移待用户确认。

下一步: 等用户提供：①域名（及 DNS 所在地）→ 加 zone、建 tunnel CNAME、装 cloudflared systemd、开 SECURE_COOKIE；②CF 控制台登录 → 开通 R2 建桶做加密快照备份；③确认是否把本地 59 个账号迁移到服务器。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：镜像首次构建成功并已启动容器：healthz 健康、时区 CST、agent2api 引擎就绪。随后发现并修复第三个构建期问题：service.ts 校验 magpie 大小时只读顶层 manifest.magpie.bytes（仅 win32），Linux 下回退到 Windows 默认值导致误报告警；已改为优先读 assets["magpie-<platform>"]。正在重建（第 4 次）。已修复的三处：.dockerignore engines 锚定、fetch-engines tar strip-components、service.ts manifest 平台取值（均已记 D-0007/D-0008/D-0009）。Cloudflare 隧道 coding-hub-ecs 已建，cloudflared 已装。

下一步: 重建完成后重启容器，验证 magpie/agent2api 双引擎健康；然后开 SSH 隧道本机验收控制台；等用户提供域名后配置 Tunnel DNS + cloudflared systemd + SECURE_COOKIE。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：重大进展：通过 ZCode 内置浏览器登录阿里云控制台（用户扫一次码），在 WorkBench 旧版终端里给 ECS 装上了本机公钥，现已可用本机 SSH 直连 root@47.238.241.194。部署已启动：源码打包上传至 /opt/coding-hub，.env 三行密钥已生成（600 权限），docker-compose.prod.yml 就位，镜像构建后台进行中。AutoGLM 扩展因额度用尽不可用，改用 ZCode 内置浏览器完成全部控制台操作。

下一步: 等镜像构建完成后：docker compose up -d → 健康检查 → 本机 SSH 隧道验收控制台/引擎；随后处理域名加入 CF 账号①、Tunnel API 创建、R2 开通与备份脚本。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：执行手册已写好：仓库根目录 隧道托管方案-Cloudflare.md（含 ECS Docker 部署、R2 加密快照脚本、Tunnel/DNS API 全流程、验收/回滚）。尝试浏览器自动化驱动控制台时被挡在 AutoGLM 扩展登录（未登录状态，一次性手动步骤）。前置条件进度：Tunnel 写权限实测通过；SSH 公钥待加入 ECS；域名待加入 CF 账号①；R2 待开通建桶。另登记债务 T-017（引擎面板 loopback 链接）。

下一步: 等用户完成 AutoGLM 扩展登录（或改用手动提供 SSH/R2/域名），随后按手册 Phase A→C 逐项执行：ECS 部署 → R2 备份 → Tunnel 上线。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：路线已按用户选择切换为 Cloudflare Tunnel（CF 仅作入口，平台仍跑香港 ECS Docker）。新增阻塞：1) SSH 直连 47.238.241.194 被拒（publickey），需用户授权本机公钥或代为执行；2) Tunnel 需要已接入 CF 的域名，但四个账号均无任何 zone，需确认用户是否持有域名（或注册/先用 trycloudflare 临时域名）；3) R2 权限缺失：现有令牌 r2/buckets 返回 403，加密快照上云需要后台建桶+API 密钥或换令牌；4) 账号选择上用户答「其他」待澄清。另发现小改动点：engineUiLinks() 暴露 http://127.0.0.1:3065/ 面板链接，公网形态下不可用。

下一步: 等用户澄清：目标账号、「其他」含义、域名情况、SSH 授权方式、R2 凭据来源；随后产出 Tunnel 迁移实施步骤并逐项落地。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：令牌排查完成（纠正此前误判）：4 个 cfat_ 均为有效账号级令牌，分属 4 个今天新建的 CF 账号（Chenjiongjiong1993 / Weiwu19930202 / Tiantian19930202 / S3021571704），各账号均为空白（无 zone / worker / D1 / tunnel）。新阻塞项：1) Containers 需 Workers Paid（$5/月），wrangler containers list 实测返回明确升级提示；2) 账号1 未激活 workers.dev 子域；3) 本机无 Docker 且 WSL/VMP 均未启用，镜像无法本地构建，需远程构建（香港 ECS 有 Docker）；4) 容器磁盘为临时性——wrangler 4.162 config-schema 确认 ContainerApp 无任何 storage/volume 字段，/data 持久化必须外挂方案（R2 定时同步 + 启动恢复）。

下一步: 等用户确认：目标账号、是否升级 Workers Paid、持久化方案、镜像构建管线（远程 ECS vs 本机启用 WSL），随后输出详细迁移方案文档。

## 2026-11-16 — 未知

T-016 Coding Hub 迁移 Cloudflare 托管：已完成：1) 用 Node fetch 逐个调用 Cloudflare /user/tokens/verify，4 个 cfat_ 令牌全部返回 HTTP 401 code=1000 Invalid API Token（重试 2 次一致）；字符集/长度校验正常（53 字符，cfat_ 前缀合法），判定为令牌被撤销或失效而非格式问题。2) 调研 CF 产品线：Workers/Pages 无法运行原生引擎二进制（magpie 74MB + agent2api 约 14MB zip）且本地 SQLite 无法持久；Containers 可跑 Docker 镜像但磁盘重启即失（仅快照/FUSE-R2），需保活与持久化改造；Tunnel+现有 ECS Docker 是改动最小的路线。令牌暂存于 D:\Temp\cf-hosting\tokens.env（未入仓库）。

下一步: 等用户提供有效 Cloudflare 令牌并确认托管路线（Containers 全量 vs ECS+Tunnel），随后输出详细改造方案文档。

## 2026-11-16 — zcode

T-015 补齐每日签到覆盖：qwenwork / loomy：每日签到覆盖已补齐。原有 5 条调度（WorkBuddy/Qoder/Trae/ModelScope/CodeArts）之外，新增「Loomy 每日签到」（12:30，providers=[loomy]）并验证生效：手动触发后 checkin-records 出现 Loomy 4 条记录。qwenwork 尝试排程被引擎拒绝（「至少勾选一家签到提供商」）——它不在引擎的签到支持列表（providerOptions 无此项），上游没有签到能力，无法排程，已在结果中如实标注。当前 master 自动签到 enabled=true，6 条调度全部启用，nextRunAt=2026-11-17 12:00。有账号的内置提供商覆盖：workbuddy✅、qoder✅、qoder-intl✅、trae✅、codearts✅、loomy✅、modelscope✅，仅 qwenwork ❌（上游不支持）。质量矩阵全绿。

改动文件（1）: platform/README.md

## 2026-11-16 — zcode

T-014 接入 ModelBest OCR 模型到 Coding Hub：ModelBest OCR 已接入 Coding Hub 并端到端跑通。产物：① onboard.mjs 新增 modelbest 子命令（可重复执行，exit 0）：逐把校验 sk-live key → 写入 D:\密钥\modelbest-pool\pool.json（按值去重、热重载）→ 确保自定义提供商指向 http://127.0.0.1:8795/v1 且账号就绪 → 登记 10 个模型与别名 modelbest-ocr-jev / modelbest-ocr；② 新建本地池代理 proxy.mjs（端口 8795），做流式归一化（强制上游 stream=false + 整包转 delta chunk 帧）与多 key 轮转/熔断。验证：质量矩阵全绿（test/build exit 0）；网关 pool/modelbest-ocr-jev 非流式调用返回 verdict=scored、prob_yes=0.9957309913945775、usage.prompt_tokens=237；stream=true 客户端的 SSE 帧拼接后同样解析出 scored；同池 MiniCPM5-2B 文本模型正常。关键坑已记入 D-0005 / ADR-014：引擎对自定义提供商无条件改写 stream=true，而 ModelBest OCR 不支持 SSE。

改动文件（1）: platform/scripts/onboard.mjs

## 2026-11-16 — zcode

成功接入第三个秒悟 Meoo 账号：退出旧 Meoo 会话后让新阿里云账号（nick9705434648，openid=mou_hNLfL2dO…）完成 OAuth 授权；脚本走全新建路径创建项目 ikguvcnes440、开通云服务、取服务 AK，注册为「秒悟 Meoo 3」（custom-acct-b26e24c3a5c6，priority 57）。验证：平台池内共 3 个 Meoo 账号且均启用；网关 pool/meoo-qwen3.8-flash 返回 HTTP 200「OK」。本次未再产生重复提供商（baseUrl 匹配修复生效）。

下一步: 如需继续加号：先退出 Meoo 旧会话或用无痕窗口，避免复用旧登录态；遗留清理：空重复提供商 custom-378bf641eb9c 与早期失败留下的空 coding-hub 项目无引擎删除接口，可在 Meoo 控制台手动删

## 2026-11-16 — zcode

T-012 固化秒悟 Meoo 接入：onboard.mjs 新增 meoo 子命令（内置 OAuth）：真机端到端已完成：OAuth 授权成功；因免费版上限改走复用路径取到项目服务 AK；命令 exit 0。关键结论：当前登录的阿里云账号（nick2814461754）凭证已经在池中——引擎对同 key 的 POST 去重并返回既有账号「秒悟 Meoo 2」（custom-acct-eb478dfd3434），账号总数保持 57 未新增，所以用这个登录无法再加“第三个”不同账号。池中共 2 个 Meoo 账号（秒悟 Meoo / 秒悟 Meoo 2），网关 pool/meoo-qwen3.8-flash 调用 200。误改的名称已改回「秒悟 Meoo 2」。遗留：空重复提供商 custom-378bf641eb9c 与数个空 coding-hub 项目（引擎无删除接口，账号清空后基本不可见）。

改动文件（2）: platform/scripts/onboard.mjs, platform/README.md

## 2026-11-16 — zcode

T-013 T-013 onboard.mjs meoo 支持复用已有云项目（免费额度上限）：已实现并验证：onboard.mjs 的 meoo 流程现在（a）解析引擎 data.providers 形状并按 baseUrl 复用既有提供商，（b）OAuth scope 增加 project.read，（c）先探测账号下已开通云服务的项目，免费额度满了直接复用其服务 AK（不再新建空项目）。真机重跑 exit 0；同时发现当前登录阿里云账号的凭证早已在池中（POST 被引擎去重返回既有账号，总数不变），因此没有新增第三个不同凭证。质量矩阵 10/10 全绿。

改动文件（2）: platform/scripts/onboard.mjs, platform/README.md

## 2026-11-16 — 未知

T-012 固化秒悟 Meoo 接入：onboard.mjs 新增 meoo 子命令（内置 OAuth）：真机 e2e 已执行：OAuth 授权成功（openid=mou_…）；但 provisioning 在「开通云服务」处失败——Meoo 免费版每账号限 1 个云服务实例，该账号已有实例。同时发现池中已有 2 个可用 Meoo 账号（custom-dc282ea90086 下「秒悟 Meoo」「秒悟 Meoo 2」），实测 pool/meoo-qwen3.8-flash 经网关返回 HTTP 200（OK，账号 custom-acct-362768077929，5.8s）。失败的尝试可能留下一个空项目 coding-hub（无云实例，无害）。

下一步: 等用户选择：①到 Meoo 控制台释放一个免费云实例后重跑 `npm run meoo`；②提供该账号现有项目服务 AK，用 `npm run meoo -- --ak meoo_ak_…` 直接入池第三个账号；③保持现状（已有 2 个可用账号，不再加）。

## 2026-11-16 — 未知

T-012 固化秒悟 Meoo 接入：onboard.mjs 新增 meoo 子命令（内置 OAuth）：已实现并加固：onboard.mjs 新增 meoo 子命令（内置 OAuth + 建项目 + 开云 + 取服务 AK + 注册入池），package.json 加 onboard/meoo 快捷脚本，README 补文档。加固项：openBrowser 改为 explorer.exe 优先 + cmd/powershell 回退并回报失败；授权等待默认超时 300→600s 且每 30s 打印剩余时间；修复 Windows 上 fetch 后 process.exit 触发 libuv 断言的问题。本地验证：node --check 通过、list 回归正常、无效 --ak / 授权超时路径 exit 1 且报错清晰、npm test 6/6 通过、_probe 临时目录已清理。两次真机 OAuth 尝试均因用户未完成授权而超时，尚未验证真机链路。

下一步: 等用户有空时完成一次真机端到端：运行 npm run meoo（或 --ak <meoo_ak_>），确认新账号入池且 pool/meoo-qwen3.8-flash 返回 200；然后置 done。若用户改用 --ak，直接用第 3 个账号的 Key 跑一次即可。

## 2026-11-16 — zcode

T-010 控制台新增「立即同步模型目录」按钮（调用引擎 /api/models/refresh）：已完成并端到端验证。改动：Agent2ApiAdapter.refreshModels() 透传引擎 POST /api/models/refresh；控制面 POST /api/agent2api/models/refresh 返回 refreshed/skipped/failed/total + 32 条 provider results，并在刷新后立即 refreshEngineCatalog()；UI「网关 → 模型目录」新增「立即同步上游目录」按钮与结果提示；api.ts 增加客户端方法。验证方式（不打断在线网关）：另起 8499 端口旁路实例（独立数据目录 + 移植主实例引擎密钥），复用正在运行的两套引擎实测——POST 返回 200（37s，refreshed 10/skipped 21/failed 1/total 908，WorkBuddy 状态 refreshed），GET /api/models 931 条，UI 正常服务新 bundle；主实例 :8480 状态与请求数不变。质量矩阵 platform 单元 test+build 全绿。详见 ADR-011/ADR-012。

改动文件（4）: platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-16 — 未知

T-012 固化秒悟 Meoo 接入：onboard.mjs 新增 meoo 子命令（内置 OAuth）：代码与文档已完成；本地验证通过；遗留的 _probe 临时目录（aliyun-meoo-cli 解压探针，3.1MB）已清理。质量矩阵恢复全绿。

下一步: 真机端到端：用第 3 个阿里云账号跑一次 `npm run meoo`（需用户完成 OAuth 授权），核对账号入池与 pool/meoo-qwen3.8-flash 调用 200；随后把任务步骤 6 勾上并置 done。

## 2026-11-16 — zcode

T-010 控制台新增「立即同步模型目录」按钮（调用引擎 /api/models/refresh）：已完成运行时验证：重启控制面加载最新代码后，POST /api/agent2api/models/refresh 实测返回 refreshed=10/skipped=21/failed=1/total=908；浏览器在「网关 → 模型目录」点击「立即同步上游目录」，提示「同步完成：刷新 10 家、跳过 21 家、失败 1 家；当前目录 908 个模型。」，目录数量保持 931（刷新不改变既有名单），同步中状态与成功反馈均正常。质量矩阵 10/10 全绿。顺手清掉了阻塞矩阵的遗留临时目录 F:\token管理工厂\_probe（T-012 的解压探针，3.1MB）。

改动文件（4）: platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-16 — 未知

T-012 固化秒悟 Meoo 接入：onboard.mjs 新增 meoo 子命令（内置 OAuth）：onboard.mjs 已新增 meoo 子命令（内置 OAuth：PKCE+loopback；建项目→开云→取服务 AK→注册入池），package.json 加了 onboard/meoo 快捷脚本，README 补了「接入秒悟 Meoo 账号」章节。本地验证：node --check 通过、list 回归正常、无效 --ak 报错干净（exit 1）、授权超时路径干净；并修掉了 Windows 上 fetch 后 process.exit 触发 libuv 断言的问题（改 exitCode + 可清理超时器）。

下一步: 真机端到端：用第 3 个阿里云账号跑一次 `npm run meoo`，核对账号入池与 pool/meoo-qwen3.8-flash 调用 200；随后清理 _probe 临时目录并更新任务为 done。

## 2026-11-16 — zcode

T-011 记录 WorkBuddy 模型目录同步机制与禁用名单结论（ADR + 知识库）：已落地记录：ADR-011（详细机制与实测证据：引擎约 15 秒一轮自动刷新、控制面 60 秒缓存、modelRules.disabled 黑名单导致 41 个 WorkBuddy 目录模型中 21 个两边不可达、Magpie 独立第二套目录）+ pm 台账决策 ADR-012（record_decision 自动生成，引用 ADR-011）。同步登记 annotate_file：routes.ts、App.tsx、api.ts、agent2api.ts。

改动文件（5）: .pm/decisions/ADR-011-WorkBuddy-模型目录自动同步链路与引擎禁用名单缺口.md, platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-16 — 未知

T-010 控制台新增「立即同步模型目录」按钮（调用引擎 /api/models/refresh）：代码与文档已完成：适配器 refreshModels()、路由 POST /api/agent2api/models/refresh、Gateway 页「立即同步上游目录」按钮、ADR-011/012。build:ui + server tsc + core 6 个单测全绿；新路由的响应整形已用真实引擎 payload 模拟通过（refreshed/skipped/failed/total/32 条 provider results）。

下一步: 重启控制面让改动生效（当前进程是 node --import tsx apps/server/src/main.ts 直跑，无 watch）：先停掉监听 8480 的进程，再执行 platform/scripts/autostart.cmd（或触发计划任务 CodingHub-Autostart）；重启后点「网关 → 模型目录 → 立即同步上游目录」并确认 /api/models 数量不变但 notice 出现。

## 2026-11-16 — 未知

T-009 接入第 2 个阿里云账号的 Meoo（多配额）：第 2 个阿里云账号已接入。Meoo 侧：coding-hub-probe-2（url_id cvh9sjj8kvqq，云服务 instance 182834）；引擎侧：custom-acct-eb478dfd3434「秒悟 Meoo 2」（priority 56，enabled），与既有 custom-acct-362768077929「秒悟 Meoo」（priority 55）同属提供商 custom-dc282ea90086。验证：① pool/meoo-qwen3.8-flash → 200；② pool/meoo-qwen3.8-max → 200；③ 临时停用账号 1 后再调 meoo-qwen3.8-flash → 200，引擎日志 [Upstream] account=custom-acct-eb478dfd3434 确认账号 2 独立服务，随后已恢复账号 1。注：第 2 账号为 Free 免费版（12,000 积分、每秒并发 5）。临时脚本目录 _probe 已清理。

## 2026-11-16 — 未知

T-008 秒悟 Meoo 接入路径决策：先验证 Service AK 可获取性，再选 A/B/C：结论：秒悟 Meoo 可以作为模型出口，但用户自建的 meoo_ak_ 不行——compatible-mode 端点只认「项目服务 AK」（用 meoo_ak_ 实测返回 401 SERVICE_AK_FORMAT_INVALID）。可行路径：开通某项目的云服务后，GET /open/v1/cli-compat/projects/{urlId}/cloud/environment 会返回 meooProjectApiKey；用它调 https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions 实测 200（qwen3.8-flash 真实回复）。已落地：Agent2API 新增自定义提供商「秒悟 Meoo」(custom-dc282ea90086) + 账号 custom-acct-362768077929（priority 55），注册 10 个文本模型，并加独占别名 meoo-qwen3.8-flash / meoo-qwen3.8-max。端到端实测（平台网关 pool/meoo-qwen3.8-flash）：非流式 200、正文为真实补全；流式 200 text/event-stream 正常分块。详见 ADR-010。

## 2026-11-16 — 未知

T-007 签到状态与积分变化可视化（控制面代理 checkin-center/records + 刷新前后对比）：已完成签到状态与积分变化可视化：控制面新增代理 GET /api/agent2api/checkin-center 与 /api/agent2api/checkin-records；两个 refresh 路由改用 refreshUsageDetailed，返回 before→after 的 changes（数值来自引擎 snapshot 行级读数）；EngineQuota 增 updatedAt（行级查询时间）。前端账号页新增「今日已签 X/Y」概览条（含各 provider 进度与范围外原因聚合）、账号表「今日签到」列（badge+上次时间+连签）、30s 轮询；checkinMessage 展示获得积分与失败账号；refreshMessage 展示前后数值变化；额度快照每行显示查询时间；新增最近签到记录面板（20 条分页+刷新）。另修复 platform/.gitignore 的 engines/ 误伤，packages/engines 源码恢复可跟踪。证据：质量矩阵 10/10 全绿；在 8490 端口用共用数据目录起第二实例实测——checkin-center 返回真实 daily/providers/todayDone 与每账号 checkinAt/checkedInToday/streakDays，checkin-records 返回 271 条台账，单账号 refresh 返回 changes=[{name, before:"可用 483", after:"可用 483", changed:false}]。注意：用户当前运行的 8480 控制面是旧代码，需重启才能看到新功能。

改动文件（7）: platform/packages/engines/src/types.ts, platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx, platform/packages/ui/src/CheckinRecordsPanel.tsx, platform/.gitignore

## 2026-11-16 — zcode

T-006 T-006 WorkBuddy 一键签到默认时间改为 12:00（含现有任务）：已把「一键开启 WorkBuddy 每日签到」的默认时间从 00:01 改为 12:00（按钮 title/提示文案同步），README 两处说明更新；并通过平台 API 把现有任务 schedule-1794453254957 改为 time=12:00、timeEnd=12:09（引擎自动重算窗口）。期间发现 PowerShell Invoke-RestMethod 会把中文 label 写成「????」，改用 Node fetch UTF-8 重发修正。UI 重建后浏览器核对：账号页该行显示 12:00，按钮 title 为「创建 WorkBuddy 每日 12:00 签到」。nextRunAt 暂显示今日 16:00（retryTime），因今天已通过补签完成 11/11；providerRows firedToday=true，明天起按 12:00–12:09 窗口执行。

改动文件（2）: platform/packages/ui/src/CheckinSchedulePanel.tsx, platform/README.md

## 2026-11-16 — zcode

T-005 F-010 模型别名管理：控制台设置页 + 透传 Agent2API mapping API：已完成模型别名管理并上线验证：设置页新增「模型别名」面板（实时列出引擎映射、筛选、添加、删除；默认绑定与 custom-* 只读保护）；后端新增 GET/POST /api/agent2api/model-mappings 与 POST .../remove，透传 Agent2API mapping API，写操作后 refreshEngineCatalog 使 /api/models 立即可见。实测：UI 内添加 zz-diag-ui→workbuddy/hy4std 成功（引擎 177→178），删除后回到 177；平台网关 pool/hy4free 调用仍 200。质量矩阵全绿（10/10）。另修复 platform/apps/desktop 无质量命令导致矩阵不完整的问题（补 node --check main.js）。注意：packages/engines 被 platform/.gitignore 的 engines/ 规则误伤，本次 adapter/types.ts 改动尚未纳入 git。

改动文件（8）: platform/packages/engines/src/types.ts, platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/ModelMappingsPanel.tsx, platform/packages/ui/src/App.tsx, platform/README.md, platform/apps/desktop/package.json

## 2026-11-15 — zcode

完成 Telnyx AI 接入 Coding Hub 的三步：

1) 设消费限额：POST https://api.telnyx.com/v2/spend_limits，product=inference、period=monthly、amount=5（周期 2026-11-01~12-01），origin=self_service；另有一个无上限的 daily 记录未动。超限行为：新请求返回 403 / 10039 Inference spend limit reached，进行中请求跑完。

2) 接入账号池：Agent2API 新建自定义提供商 custom-c01ce67eb0bd「Telnyx Inference」，protocol=chat_completions，baseUrl=https://api.telnyx.com/v2/ai/openai，apiKey=KEY01…；同时创建账号 custom-acct-7bc1c6d4f7f8（priority 54，ENABLED）。平台账号总数 56 → 57。

3) 注册模型：上游 /v2/ai/openai/models 共 30 个，其中 owned_by=Telnyx 的 17 个（deepseek V4/V4.1 系列、google gemma-4、Llama-3.3-70B、MiniMax-M3-MXFP8、Kimi-K2.6/K3/K3.1-Pro、NVIDIA Nemotron VoiceChat-11B、gpt-oss-120b、poolside Laguna-S-2.1、Qwen3.8-27B、GLM-5.2/5.3/5.3-Flash）已写入并启用；其余 13 个（openai/*、anthropic/claude-haiku-4-5、google/gemini-3.7-flash、Groq/gpt-oss-120b）属第三方 BYOK，调用需在请求体传 api_key，故未注册。

验证：引擎候选队列显示该账号在列（如 moonshotai/Kimi-K2.6 有 5 个候选含 Telnyx；poolside/Laguna-S-2.1、MiniMaxAI/MiniMax-M3-MXFP8、nvidia/NVIDIA-NemotronLabs-VoiceChat-11B 为 Telnyx 独供）；走平台统一网关 POST /gw/v1/chat/completions + model=pool/poolside/Laguna-S-2.1 返回 HTTP 200，正文「1+1等于2。」，tokens 63。官方文档确认认证用账户 API v2 key、base URL https://api.telnyx.com/v2/ai/openai。本次未改动任何仓库文件。

下一步: 观察月度推理花费（GET /v2/spend_limits，spend_usd 可能滞后数分钟），接近 $5 时会被封锁；$5 额度有限，GLM-5.3 / Kimi-K3.1-Pro / DeepSeek-V4.1-Flash-1017 与其他提供商同名混轮，注意高频模型烧额度；T-004：控制台仍缺自定义提供商入口，本次仍是直连引擎 API 完成

## 2026-11-15 — zcode

追加接入 5 把 50X AI 密钥：在 Agent2API 既有自定义提供商 custom-bb5d8b691c7c 下新建 5 个账号（50X AI 2~6，id custom-acct-f190bcc62eb0 / 20df4e747e7e / 33e38c4cab57 / c3c11ddfcab9 / 9de2862dd4d3，priority 49-53，均 ENABLED）。密钥先逐把直连上游 /v1/models 验证（5/5 有效，其中一把首次撞 503，重试即 200）。接入后平台路由策略自动给 deepseek-ai/DeepSeek-V4.1-Flash-1017 下发 rotate 画像，引擎候选队列从 4 条增至 9 条。实测：同会话连续 8 次调用全部落在魔搭A（sticky=session 生效，符合设计）；改用 9 个不同 x-session-id 后确认轮转——日志显示依次命中 Hugging Face、50X AI 2/3/4/5/6，其中 50X AI 3 与 50X AI 5 返回 HTTP 200，50X AI 4/6 因上游 503 失败并按队列顺延到魔搭A（降级成功）。账号池总数 51 → 56。本次未改动任何仓库文件。

下一步: 50x 上游容量不稳定（约 50% 503），但顺延机制保证请求最终成功；可观察是否需要降低 50x 账号优先级或加更短熔断；若希望 50x 六把钥匙各自独立承接而非与其他三家混轮，可加显式别名路由规则；T-004：补控制台自定义提供商入口

## 2026-11-15 — zcode

把 50X AI 的 API Key 接入 Coding Hub 账号池：走 Agent2API 自定义提供商路径（平台无对应 UI 入口，见 T-004）。新建 provider custom-bb5d8b691c7c「50X AI」（baseUrl https://api.ai.50x.energy/v1，protocol chat_completions），同时创建账号 custom-acct-70ea9787b43a；拉取并写入模型 deepseek-ai/DeepSeek-V4.1-Flash-1017。验证：账号已在 /api/accounts 且 enabled；/api/routing/queue 显示该账号在列（第 4 位，priority 48）；平台网关 POST /gw/v1/chat/completions（pool/deepseek-ai/DeepSeek-V4.1-Flash-1017）返回 200。上游 50x 当前约 50% 概率返回 503「the API is at capacity right now」，属上游容量问题，非接入配置（直连与经引擎均复现，重试可成功）。本次未改动任何仓库文件，仅变更运行中的引擎状态。

下一步: 是否需要让 50X AI 真正参与该模型的流量：当前同模型 ID 被 ModelScope（魔搭A/B）、Hugging Face 共用，策略为 order，50X 排第 4 基本吃不到量；可选给该模型写 rotate 路由画像或加显式别名规则；上游 503 频繁，观察是否需要给该账号配更低优先级或失败熔断外的重试；T-004：补控制台自定义提供商入口，避免下次再直连引擎 API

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

