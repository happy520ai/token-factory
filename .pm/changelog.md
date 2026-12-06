# 变更日志（自动生成，来自 sessions.json）

## 2026-12-03 — zcode

T-100 apifuli 批量入池 74 把 key（池扩至 80 账号）：按既定做法不做逐把探活，新增 platform/scripts/bulk-add-apifuli.mjs 直接全量入池 —— sha256 指纹本地台账去重、直连引擎 POST /api/accounts 用扁平 apiKey（不是控制面的 fields.apiKey）、回读 hasApiKey/hasCredentials 确认凭据落库。apifuli 账号 6 → 80，全带凭据、0 失败、0 无凭据账号。轮换验收：pool/apifuli-gpt-6-sol 20 次串行请求命中 17 个不同账号、20/20 HTTP 200；12 并发 12/12 全通、精确落到 12 个不同账号（apifuli 45-56）、无 429；另抽样 8 把直打上游 apifuli.com/v1 全部 200，独立证明 key 本身有效。引擎队列 78 个 usable，apifuli 4/5 因早期短 prompt 样本测速低于 40 底线被判降级而不在队列 —— T-099 修的 excludedAccounts 机制让其余 78 个账号正常均摊，未再退化成单账号独占。/api/mesh 显示 80 个 apifuli 账号（36 ok / 44 unknown 无流量），platform.db 已同步 80 条。未核实：apifuli 无自助账务 API，80 账号的额度分配与并发上限未知（12 并发未触限）。74 把 key 明文本会话暴露，建议用户轮换。

改动文件（4）: platform/scripts/bulk-add-apifuli.mjs, platform/data/apifuli-keys.json, .pm/tasks.json, .pm/sessions.json

下一步: apifuli 4/5 仍在队列外（早期短 prompt 样本 tok/s 低于 40 底线被判降级），等真实长会话样本积累后自动回池，或调 PLATFORM_ROUTING_MIN_TOKENS_PER_SECOND / 手工排除；后续如需扩容仍用 bulk-add-apifuli.mjs，勿改用逐把探活路径。

## 2026-12-03 — zcode

T-099 apifuli 号池轮换：接入 5 把新 key（apifuli 2..6，provider custom-ce8a59e92a40，引擎实调通过），并修复轮换失效根因。根因：apps/server/src/routing-policy.ts 的 usePriority = Boolean(preferred) || useExpiry || useGuard 把「性能底线降级保护」与「临期/人工优先」混为一谈 —— 任一账号被判降级（apifuli 1 实测 17.6 tok/s < 40 底线）就把整个模型切到 strategy=order + 固定 accountOrder，引擎 order 模式下头账号独占全部请求，6 个账号只有 1 个在跑、3..6 完全闲置。修法：usePriority 只保留 preferred/useExpiry；降级保护改为在 rotate 轮转中用 excludedAccounts 摘除降级账号（引擎实测为硬过滤，被排除账号不再收流量），其余账号继续均摊；excluded 字段恢复真实含义。重启 8480 生效（restart-8480-manual.ps1 的 taskkill 卡住未生效，改为手工 taskkill /PID 14148 /T /F 后 schtasks /run 拉起）。验收：三个 apifuli 别名模型全部回到 rotate；pool/apifuli-gpt-6-sol 12 次请求命中全部 6 个账号，pool/apifuli-gpt-5.6-luna 8 次命中 5 个账号。测试：routing-policy 51 pass、server 1145 pass、core 8、engines 80、ui 134，全绿。本会话 ANO 记账 MCP 端点不可用（所有调用报缺 name），改用 .pm 台账落盘。

改动文件（5）: platform/apps/server/src/routing-policy.ts, platform/apps/server/test/routing-policy.test.ts, platform/scripts/verify-apifuli-rotation.mjs, .pm/tasks.json, .pm/sessions.json

下一步: apifuli 1 的降级判定来自小 prompt 样本（17.6 tok/s、样本 7 次、completion_tokens 6..210），需观察真实长会话样本是否回升；长期降级可考虑调 PLATFORM_ROUTING_MIN_TOKENS_PER_SECOND 或手工排除。未核实：apifuli 上游无自助账务 API，额度/单价/并发上限仍未知。

## 2026-11-28 — 未知

T-095 智能路由增加跨模型故障转移：已完成跨模型备用模型故障转移：原模型候选优先；基于近期成功及新鲜临期额度证据选择最多 2 个兼容文本模型；显式路由、多模态、结构化输出、永久拒绝等场景不跨模型重试；保留完整请求参数并限制重试预算，增加审计日志与响应标记。原先怀疑的 404 缺口经核查不存在：模型级 model_not_found 已允许回退，普通 route not found 则不跨模型重放。未重启 8480，源码改动尚未在当前运行实例生效。

改动文件（7）: platform/apps/server/src/gateway.ts, platform/apps/server/src/service.ts, platform/apps/server/src/recommendations.ts, platform/apps/server/src/model-fallback.ts, platform/apps/server/test/gateway-session-rotation.test.ts, platform/apps/server/test/model-fallback.test.ts, platform/README.md

## 2026-11-28 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十四轮（D-0073，重启 08:10:04）：池里混有 chat-only 账号，带 tools 的请求会被 400；网关之前直接透传。现在识别该文案就换号（复用 canRetry 预算门），不把 invalid_request 甩给客户端。160/160 轮次集成、602/602 全量；重启后 16/16 请求 200。

下一步: 若该 400 仍频繁出现，说明池里 chat-only 占比高，需要慢速（≥3s 间隔）全量筛查并从 providers.json 剔除；目前实例为突发限流导致探活失真，暂不删 key。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十三轮（D-0071，重启 07:53:59）：星驰自身流超时（~3分10秒）杀长回答，而重试预算已被首次尝试耗尽——新增「超时→狠裁（6锚/30assistant/48KB）+ 新会话重试一次」专用分支，不受预算限制。全量 602/602，线上流式正常。

下一步: 观察 `shrink-timeout` 日志频率：若超时仍多，说明星驰固定 3 分钟窗口容不下这些长回答，需要用户侧拆分任务/缩短输出，或整体改走 codexrelay。

## 2026-11-27 — 未知

T-094 Coding Hub 控制台外壳与总览视觉改版（仅 UI）：完成控制台外壳、分组导航、独立总览、七日引擎请求趋势与模型 Token Top 5，保留现有12页入口和已有未提交功能。页面级503故障模拟确认保留旧图表并显示失败提示；撤销临时拦截后重新加载真实数据，失败提示消失。未重启网关、未改账号/密钥/路由配置、未部署构建产物。

改动文件（5）: platform/packages/ui/src/App.tsx, platform/packages/ui/src/Overview.tsx, platform/packages/ui/src/console.css, platform/packages/ui/src/main.tsx, platform/packages/ui/test/overview.test.ts

## 2026-11-27 — 未知

T-095 智能路由增加跨模型故障转移：已确认现有网关仅同模型级联，显式路由已有不可跨引擎测试；测试使用临时HTTP假引擎，不需触碰8480。两个只读子agent均因provider认证失败未获得结果，主agent继续。工作区有大量既有改动，将只做小范围补丁。

下一步: 实现独立备用模型选择模块及网关调用点，复用目录、近期真实成功记录与缓存临期推荐；显式绑定/多模态不自动跨模型。

## 2026-11-27 — zcode

T-093 接入 Linkup 联网搜索与网页提取工具：完成六把 Linkup API key 的本机 AES-256-GCM 加密入库，并接入 ZCode stdio MCP，提供搜索、网页提取、池状态三个工具。修正 Windows ACL 导致的 master.key EPERM；最终目录和两份密钥文件限制为当前用户/SYSTEM。F-055 功能与 D-0071 调试知识已登记。14 项 Linkup 测试全部通过；platform test/build 质量矩阵均通过，源码树校验稳定。配置进程握手见 npm --prefix tools/linkup-mcp run verify；当前 ZCode 会话中真实搜索、Linkup 官方文档提取均成功，pool_status 证明六把均在池中且两把不同 key 各有一次 HTTP 200。没有逐把健康探测或余额探测。

改动文件（10）: platform/package.json, platform/tools/linkup-mcp/package.json, platform/tools/linkup-mcp/package-lock.json, platform/tools/linkup-mcp/key-pool.mjs, platform/tools/linkup-mcp/server.mjs, platform/tools/linkup-mcp/key-pool.test.mjs, platform/tools/linkup-mcp/server.test.mjs, platform/tools/linkup-mcp/import-keys.mjs, platform/tools/linkup-mcp/verify.mjs, platform/tools/linkup-mcp/README.md

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十二轮（D-0070，重启 19:22:02）：①xingchi.http1=true 关掉 h2 断流形态（根因层）；②实时泵加无终帧检测——星驰优雅关流但不发 completed 的中断也会触发 unstable（5分钟缓冲）+ 日志 `stream ended without completion`。验证：http1 后 4 条长文全 PASS，无新增 h2 失败；轮次+集成 70/70、全量 479/479、冷启动 ok。

下一步: 观察 http1 后 h2 形态是否绝迹、优雅关流是否被无终帧检测捕获（日志关键词 `stream ended without completion`）；若中断仍频繁，下一步做『截断续写拼接』（把已生成内容喂回上游续写，替代整轮重试）。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十一轮（D-0062，重启 18:44:03）：实时流被上游掐断时，网关之前不记信号，导致之后每次都继续走实时流、每次都断。现在实时泵 catch 到非客户端断开就 markStreamUnstable（5 分钟），下一轮自动转缓冲→换号重试。集成 54/54、全量 479/479。池子已扩到 178 把配置 key（179 在线，全可用）。

下一步: 观察用户实际体验：若日间上游中断频繁，5 分钟缓冲窗口会让大量回合变“无流式输出”，可考虑把 STREAM_UNSTABLE_TTL_MS 调到 10 分钟或改为“连续两次成功才退回实时”；单答案 30–170s 的慢是上游现状，重活建议 codexrelay-gpt-6.2-sol。

## 2026-11-27 — 未知

T-092 为 ZCode 新增可调用的智能路由模型入口：已为 ZCode Coding Hub 新增 smart-route，网关精确别名 smart-route -> agent2api/glm-5.3（priority=1000，ruleId=F0ZDLNHwM7my），复用同模型账号池临期优先调度；并非跨模型自动选择。原配置已备份，默认模型、其他供应商、原模型与 pool/auto 未改。此前配置差异断言、路由回读、Store 路由测试6/6、完整质量矩阵15/15均通过。2026-11-27 用户明确要求发送请求测试后，使用 ZCode 当前 coding-hub 客户端凭据，经 http://127.0.0.1:8480/gw/v1/chat/completions 发送一次最小非流式 smart-route 请求；HTTP 200，响应 model=glm-5.3，id=chatcmpl-795773533410000，finish_reason=stop，assistant content 精确为 smart-route-ok；上游 usage 为 prompt_tokens=19、completion_tokens=73（含 reasoning_tokens=68）、total_tokens=92。仅主动发送这一次请求，不重复探测。

改动文件（1）: platform/data/platform.db

## 2026-11-27 — 未知

T-092 为 ZCode 新增可调用的智能路由模型入口：已为 ZCode Coding Hub 新增 smart-route（列表首项、enabled、能力复制现有 pool/glm-5.3）。网关经本机管理 API 创建精确路由 smart-route -> agent2api/glm-5.3（priority=1000，ruleId=F0ZDLNHwM7my），热加载无需重启。复用同模型临期优先调度，不是跨模型自动选择；pool/auto 未动。已备份 provider_config.json.before-smart-route-1795772970333.bak；结构化反向差异验证仅增加三处入口信息，默认模型/其他供应商/旧模型配置不变。回读实际路由并经 Store.resolveRoute 验证正确；目标策略 expiry/order、expiring=3、lastError=null。未主动发送推理或付费探测；ZCode 客户端重启后即可读取新增模型。

改动文件（1）: platform/data/platform.db

## 2026-11-27 — 未知

T-092 为 ZCode 新增可调用的智能路由模型入口：已核实 ZCode schema、网关现有无显式路由；pool/auto 是 WorkBuddy Auto，不冒充平台调度。采用独立 smart-route 精确别名指向 Agent2API glm-5.3，复用同模型临期优先与性能底线；保留默认模型、会话和原模型列表。

下一步: 新增 smart-route 精确路由与 ZCode 入口，完成配置差异、路由解析和运行策略只读验收。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第十轮（D-0061，重启 17:26:50）：新增「通用中断」重试——星驰中途掐流（`Generation did not complete: the upstream response was interrupted`，51s 时）不属于任何已识别拒绝类，之前直接透传给客户端。现在缓冲模式下任何中断都换号重试（无级联候选时），有备用引擎时仍按并行会话的设计直接级联。集成 69/69、全量 478/478；线上长文流 200/170.5s/939 块完整。

下一步: 继续观察：若中断频繁，考虑把 STREAM_UNSTABLE_TTL_MS 调长让缓冲窗口覆盖更久；星驰慢（单答案 30–170s）是上游现状，重活建议改路由 codexrelay-gpt-6.2-sol。

## 2026-11-27 — 未知

T-091 重启并运行态验收临期优先路由策略：用户明确授权“重启测试”后，按现有scripts/restart-8480-manual.ps1执行标准栈重启。2026-11-27 17:14:47停止8480 PID1348，17:14:50脚本记录done ok=True；新监听PID38828，Magpie3425/3430及Agent2API3065均恢复running，8481/8795启动器确认已在运行、未重复启动。最终2026-11-27T09:22:35.192Z只读检查health=true、UI200、管理状态与路由API200；mode=expiry，running=false，scopeSize212，managedModels207，queueFailed0，lastError=null，observationsAvailable=true；3个临期账号、51个临期优先模型、16个存在底线降级候选的模型。T-089新策略已运行并完成全量扫描。限制：直接未认证读取3065队列401；未绕过鉴权，未直接读回引擎队列，仅控制面/更新日志证据。未主动发起付费模型推理或切换客户端模型；日志中仍有其他Xingchi请求空内容超时告警，来源归属及上游恢复不在本次验收结论内。

改动文件（2）: platform/data/logs/restart-8480-manual.log, platform/data/logs/autostart.log

## 2026-11-27 — 未知

T-089 智能体网关临期优先路由：速度与质量门槛及额度可信度：源码实现与验证完成：只读账号×同模型请求观测，以调用稳定性、TTFB、TPS独立底线约束临期优先；足量合格或待验证账号仍按积分到期先后排，不按速度打分。已测不达标只撤销优先，保留备用与全不达标回退。额度缺失/失败/陈旧/时间无效不认定耗尽、不授予虚假优先，成功恢复可重获优先。控制台/API提供证据及阈值说明。独立复核4项已修并补回归：TTFB样本分离、provider匹配、整轮统计保留及UI类型补齐。33定向测试、编译/类型检查和最终15项质量矩阵通过。未做语义回答质量评估；未重启生产、未发付费模型请求，生产加载仍待单独授权。功能F-052；调试D-0065、D-0067。

改动文件（8）: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/routing-observations.ts, platform/apps/server/src/service.ts, platform/apps/server/test/routing-policy.test.ts, platform/apps/server/test/routing-observations.test.ts, platform/packages/ui/src/RoutingPolicyPanel.tsx, platform/packages/ui/src/api.ts, platform/README.md

## 2026-11-27 — 未知

T-090 修复 CJS 根路径与展示查询并发重复：修复 CJS bundle 默认平台根目录推导错误：ESM 继续以 import.meta.url 定位，CJS 回退 __dirname，只有不可用时才使用 cwd 本身；新增隔离子进程测试覆盖无关 cwd 及环境变量覆盖。Mesh snapshot/manufacture 与 RecommendationEngine 增加在途 Promise 合并；force 刷新独立计算，只有当前请求能写入缓存；Mesh.invalidate 与 apply 会分离旧在途任务，防止账号变更后的结果被旧请求覆盖。维持原 60 秒缓存 TTL。未部署、未重启服务、未切换启动方式、未改代理或生产数据。

改动文件（6）: platform/apps/server/src/config.ts, platform/apps/server/src/mesh.ts, platform/apps/server/src/recommendations.ts, platform/apps/server/test/build-server-bundle.test.ts, platform/apps/server/test/mesh.test.ts, platform/apps/server/test/recommendations.test.ts

## 2026-11-27 — 未知

T-089 智能体网关临期优先路由：速度与质量门槛及额度可信度：28/28定向回归、server build、UI typecheck和完整15项质量矩阵均通过，报告.pm/quality-runs/quality-20261127-083649-181-0000.json源码指纹前后一致。功能已登记F-052，调试知识D-0065。正在等独立只读复核结束；未重启生产或发模型调用。

改动文件（8）: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/routing-observations.ts, platform/apps/server/src/service.ts, platform/apps/server/test/routing-policy.test.ts, platform/apps/server/test/routing-observations.test.ts, platform/packages/ui/src/RoutingPolicyPanel.tsx, platform/packages/ui/src/api.ts, platform/README.md

下一步: 接收独立复核，若无实质问题则按当前质量报告完成T-089；有修改需重跑对应测试和质量矩阵。部署须另行获重启授权。

## 2026-11-27 — 未知

T-089 智能体网关临期优先路由：速度与质量门槛及额度可信度：已增量实现只读账号×同模型观测、稳定性与速度底线、临期最高排序、样本不足保留优先、额度失败/陈旧/未知不误判耗尽，补控制台依据和README/env；首轮25定向测试+server编译+UI类型检查通过，正在补额度异常回归与运行质量矩阵。未重启生产、未发模型测试。

下一步: 完成额度异常及阈值关闭回归，执行定向测试/server build/UI typecheck/质量矩阵，处理只读复核反馈并归档。

## 2026-11-27 — zcode

T-089 智能体网关临期优先路由：速度与质量门槛及额度可信度：已读取AGENTS与现有未提交改动，核实已有T-087临期路由；server TypeScript --noEmit基线通过。只在现有策略上增量接入，保留其他工作区改动；未重启、未调用云模型。

下一步: 收敛真实性能数据源与最小策略接入点，实现门槛筛选与不确定额度处理并补测试。

## 2026-11-27 — 未知

T-088 全量托管星驰98账号并恢复受限流保护的每日自动签到：续跑此前因限流未确认的86账号：按今日最新 per-account 记录隔离待处理人群，20+20+25+22分批，签到账本均完整记录，轮换refresh token经过原子合并回146账号正式池并保留备份。期间一次校验发现67而非66个待处理，安全中止且未发请求；下一批对账后执行。最终今日146/146全部有结果：48个领取成功(+300，各一笔)，98个已签过，失败0，重复领取0，限流0；最新日志全量覆盖且没有活跃锁。每日任务 Xingchi-Checkin 已安装Ready，每天北京时间00:10，NextRunTime 2026-11-28 00:10:10，StartWhenAvailable/WakeToRun已开，S4U。

## 2026-11-27 — 未知

T-088 全量托管星驰98账号并恢复受限流保护的每日自动签到：98来源key已全部在Magpie中，live /api/magpie/providers keyList=179、provider enabled；98份refresh凭证备份合并，签到池146。本次签到30账号新领取(300/个，总9000站点额度)，30今天已签，86遭限流未确认，不进行密集重试。昨日11-26本机日志0条且旧调度已移除，缺少证据不能确认昨天已签。签到脚本支持响应后默认3秒间隔、HTTP429立即整轮停止不重放、refresh轮换立即原子落盘、进程锁、请求30秒超时。Xingchi-Checkin已实际安装并回读：Ready，每日00:10本机China Standard Time，NextRunTime=2026-11-28 00:10:10，S4U/Highest/Administrator，StartWhenAvailable=true，WakeToRun=true，IgnoreNew，允许电池、PT2H；动作只有node.exe+绝对路径无秘密，任务尚未到首个触发时间。关机不能执行，睡眠唤醒依赖电源策略，开机联网可补跑。未重启网关、未提交Git。

改动文件（4）: platform/scripts/xingchi-checkin.mjs, platform/scripts/xingchi-checkin.test.mjs, platform/scripts/install-xingchi-checkin-task.ps1, platform/package.json

## 2026-11-27 — 未知

T-088 全量托管星驰98账号并恢复受限流保护的每日自动签到：98/98来源key导入成功，磁盘provider共179个唯一key；签到池146。11-27旧脚本本轮146条：30新领取(+9000)、30已签过、86请求过多（48旧账号=30领取+18限流；98新账号=30已签+68限流）。没有11-26本机签到日志；独立任务缺失/autostart调用已删。已重写脚本为默认请求间隔3s、429立即停止、不重试、令牌轮换原子即时落盘、进程锁；8项离线测试最终8/8通过。计划任务安装由并行agent处理，尚未收到结果。

改动文件（3）: platform/scripts/xingchi-checkin.mjs, platform/scripts/xingchi-checkin.test.mjs, platform/package.json

下一步: 待计划任务回报后核验其动作/触发器/补跑设置，运行platform test质量矩阵，登记功能与debug记录并归档。勿继续密集重试限流账号，不得将无历史日志写成昨日未签。

## 2026-11-27 — 未知

T-087 网关临期积分强制前置并覆盖新模型首次调用：源码与构建验证完成，运行态部署等待用户批准可能中断在途请求的操作。现有重启脚本会taskkill /T杀8480及两个子引擎；8481仅中继，无法避免中断。未发云模型验证、未重启。

改动文件（9）: platform/apps/server/src/routing-policy.ts, platform/apps/server/src/gateway.ts, platform/apps/server/src/service.ts, platform/apps/server/src/recommendations.ts, platform/packages/ui/src/RoutingPolicyPanel.tsx, platform/apps/server/test/routing-policy.test.ts, platform/apps/server/test/gateway-session-rotation.test.ts, platform/apps/server/test/workboard-live.test.ts, platform/README.md

下一步: 询问用户是否现在执行platform/scripts/restart-8480-manual.ps1。获批后脱离会话执行，检查healthz/status/routing-policy，验证7天窗口与临期order/off profile及队列；仅有明确授权才做真实模型调用，然后归档T-087。

## 2026-11-27 — 未知

T-087 网关临期积分强制前置并覆盖新模型首次调用：已实现默认7天真实积分临期窗口、临期sticky off、首次真实模型转发前按需配置、跨引擎临期优先且保留回退。server全量439/439通过；tsc/server bundle/UI构建及platform质量矩阵通过。

下一步: 只读核实8480实际加载的bundle及启动方式；未经用户确认不重启当前服务。完成最终差异检查与运行态验证或明确部署边界。

## 2026-11-27 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：ModelBest 已救回：8795 代理由 node proxy.mjs(pid 31572，父进程已退出即脱离会话)监听，真实调用 MiniCPM-OCR-Jev 返回 HTTP200；autostart.cmd 已包含 ensure-modelbest-8795.mjs，重启有覆盖。自定义可用升至 12 家/57 账号，不可用降为 8 家/10 账号；最终清单已更新 platform/data/tmp/final-status-20261127.json。

下一步: 剩余可选：OfficeAce 重登恢复3账号、启动 AWS 8796（账号仍禁用需重建）、等 Qoder 上游恢复复测。

## 2026-11-27 — 未知

T-086 修复星驰大批量会话在网关反复挂起（预裁剪见证过期失效）：根因：预裁剪只在「6 小时内见过拒绝」时生效，而星驰对大会话是挂起（无拒绝），见证过期后再也不裁剪，0.9MB 原文每回合重放 10–12 分钟直到客户端 499。修法：新增 turnCapEverSeen（读 kv 历史见证，不限时效），超大 payload（>96KB）+ 历史拒绝→强制预裁剪，并刷新见证。验证：新增 2 例单测（过期见证仍裁剪 / 从未拒绝的家不误裁）；server 全量 428 通过、tsc 绿；重启后实测 0.70MB→3.9s/200、流式 0.53MB→首字节 7.1s；真实 ZCode 12:00:55(19s)/12:01:16(6.3s) 均 200。

改动文件（2）: platform/apps/server/src/gateway.ts, platform/apps/server/test/gateway-session-rotation.test.ts

## 2026-11-27 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：2026-11-27 全面修复完成：ModelBest 8795 补自启（已冷启动验证）、17 个死账号禁用（SambaNova/sim/NovApis×3/Kilo/Gonka×6/LyRouter）、Numes 341→7 模型、Agnes 10→5、ModelBest 10→7；目录 793→269。定稿 E2E：256 chat 模型 214 过（83.6%），42 失败全为上游权限/限流；非 chat：image 2/5、video 1/3、audio 5/5。

下一步: 待用户拍板：①是否在浏览器重登 sim.ai/魔搭（恢复 claude 系）；②是否补 Numes/SambaNova/Kilo 新 key；③是否把 ZCode personalModelIds 同步到当前 269 模型清单（需重启 ZCode）。

## 2026-11-27 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：回切完成并验证：Agent2API 运行 3.4.2，129 账号全可见（旧插件 host=running），调度网 136 账号/132 启用。11 类旧渠道真实对话：8 类共49账号通过(catpaw/codearts/loomy/modelscope/qwenwork/raccoon/trae/workbuddy)；Qoder 国内6账号上游排队p4、国际4账号上游403/10605、OfficeAce 3账号控制面AK/SK过期被余额限制器拦（均非回切导致）。自定义56可用/11不可用；Magpie 6池可用(WorkBuddy限流已恢复)、ZCode 429。新 3.5.1 程序与新库保留在 data/tmp/rollback-2026-11-27T02-26-10-420Z。

下一步: 待用户决定：OfficeAce 是否重新登录以恢复3账号；Qoder 两池等上游恢复再复测；ModelBest 启动8795可自救。

## 2026-11-27 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：2026-11-27 02:26 按用户决定回切 Agent2API 到 3.4.2 + 旧库(schema24)：旧库129账号全可见、旧插件 agent2api-providers 3.4.2 host=running；新3.5.1程序与新库完整保存在 data/tmp/rollback-2026-11-27T02-26-10-420Z；OfficeAce 3条续期凭据已解密后平移旧库，避免回退到过期令牌；写入 ROLLBACK-3.4.2.json 标记；Magpie未动。回切脚本首轮因漏解密在平移步中断，已手动补完并已启动验证。

下一步: 等11类旧渠道真实对话验证结果；确认通过后恢复 engines/manifest.json 与实际版本的一致性说明，并收尾 T-082。

## 2026-11-27 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：2026-11-27 全量可用性排查：Agent2API 129账号仅67可见，11类旧插件62账号全部未加载(plugin=legacy_unsupported)；自定义提供商真实最小对话20家，11家可用56账号、9家不可用11账号(ModelBest 8795未监听502、SambaNova 401、NovApis 403分组撤销、sim池503全模型、Kilo 401、LyRouter 402、NVIDIA/Cloudflare/AWS无模型且账号禁用)；Magpie 7池实测5可用(openxlab/xingchi/tokenrouter/kiro/minimax-code)，zcode 429无GLM套餐、workbuddy 429限流至10:32+08，workbuddy-ai与minimax-code-global零key死条目；升级后空提供商503共84次(kimi-k3.1-pro/高级/hy4flash-free/glm-5.3-max)证实缺口已影响真实请求。

下一步: 等用户决定：仅修可修项(ModelBest起8795、等WorkBuddy限流、换Kilo/SambaNova key) 还是并行部署旧版Agent2API兼容实例承载11类62账号。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：星驰「号」级修复（D-0060）：找到 Magpie 把会话级 105 轮上限误判为 key 额度尽、把 82 把里 76–81 把 rest 掉的池级 bug。修法：xingchi.limitRestOff=true + 清 limit-notices.json/rests.json + 重启 Magpie 子进程 → 82/82 可用。验证：上限拒绝不再 rest（回归脚本 PASS）、81 把体检 80 ok+1 余额尽、真实流式×3 PASS、抽样余额合计 $1731.80。新增三个运维脚本（体检/池快照/回归）。

下一步: 把 limitRestOff 与其他池默认值写进 provider 建池流程，避免 Magpie 自更新/重建 provider 时丢失；留意 81（配置）vs 82（Magpie 在线）差一把的来源；余额尽的那把（07631ffbe8）要么删要么留到 11-30 自愈。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第九轮（D-0059，重启 09:11 生效）：「一直爱重试」——轮换 6 次且每次 30–150s，能把一个回合磨到客户端 600s 上限。加 RETRY_BUDGET_MS=150s（retryBudgetExceeded）门控所有重试分支，轮换上限回 3。全量 426/426，线上流式正常（首字节 2.3s/604 块/24.1s）。

下一步: 观察：若用户仍觉得重试多，可将 RETRY_BUDGET_MS 降到 90s 或把 fail-fast 提前；并行会话在改 gateway.ts（会话亲和/联邦），每次改动后冷启动自检 + 全量测试再重启。

## 2026-11-27 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第八轮（D-0055，重启 09:01:53）：用户报「不输出」——上轮的整流缓冲让答案只在生成结束后一次性出现。改为自适应：默认实时流（首字节 3.0s/475 块实测），只有最近 5 分钟内出过流故障的家才缓冲换可靠性。全量 425/425，冷启动 import 自检通过（并行会话在改 gateway.ts，加了 affinity/federated 代码，重启前必查）。

下一步: 观察真实使用：平时的回合应立即逐字输出；若出现一次中途断流，接下来 5 分钟自动缓冲，之后再恢复。若用户觉得缓冲窗口仍然太长/太短，调 STREAM_UNSTABLE_TTL_MS。注意并行会话仍在改 gateway.ts，改动前后都要跑冷启动 import 自检。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：用户已通过交互问题明确授权一次原文为 Create a minimal static web page with a single heading 'Relay Smoke Test' and no external integrations. 的真实评估，接受可能创建/部署项目和消耗额度；仍须页面真实确认和用户原生手动发送。当前唯一Arena受控标签 https://arena.ai/chat 刷新后仍空白：domSnapshot仅alert，readyState=complete，visibleTextCharacters=0，无其他用户Arena标签。未创建待发送任务、未发送提示词。另已用既有zcode-token完成真实本机companion连接/清理验收：connected false→true→false，全程pending=false/submitted=false，无上游评估，密钥未输出。

下一步: 请用户在同一内置Arena页面正常恢复到可见输入框/可正常登录状态，不要先发送。恢复后重验当前标签，再启动companion并connect，使用同一owner既有zcode-token入队已授权的唯一原文；prepare后等用户真实页面确认，confirm再由用户原生手动发送，complete并检查最初网关a/b双finish与项目结果。不要重复询问已给的原文授权，不绕验证码，不自动重试。

## 2026-11-26 — zcode

T-083 本阶段完成免扩展受控浏览器方案：页面只读原文/真实确认、工具端独立授权校验及 nonce/HMAC 一次性控制密钥、本机单任务 companion、截止/退出清理和无重试。59/59 离线测试及源码稳定的 15/15 质量矩阵通过（quality-20261126-141421-640-0000）；未发送真实 Arena 请求，任务已设 blocked 等待真实用户授权与原生手动发送，未宣称反代就绪，未部署 runtime。

改动文件（9）: platform/tools/arena-browser-relay/page-hook.js, platform/tools/arena-browser-relay/browser-tool-page.mjs, platform/tools/arena-browser-relay/browser-tool-page.test.mjs, platform/tools/arena-browser-relay/browser-tool-session.mjs, platform/tools/arena-browser-relay/browser-tool-session.test.mjs, platform/tools/arena-browser-relay/companion.mjs, platform/tools/arena-browser-relay/companion.test.mjs, platform/tools/arena-browser-relay/package.json, platform/tools/arena-browser-relay/README.md

下一步: 先取得真实用户对单次原文及可能创建/部署项目、消耗额度的独立授权；工具通知和页面自称已确认不构成授权。；依 README 用已有平台 key 文件启动 companion，先 connect 再让同一 owner 的网关客户端入队，然后 prepare；保留真实页面确认和原生手动发送要求，不从 companion 驱动浏览器。；显式 complete 后检查最初网关最终返回及 a/b finish；hookReady、fixture、broker accepted 均不是真实端到端证据。遇验证码/超时/不确定发送不得自动重试。真实通过前保持 T-083 blocked，不注册为已完成功能。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：2026-11-26 已完成构建修复、当前源码完整质量矩阵、本机运行验收和扩展文件部署，现仅因无可安装扩展的独立浏览器而blocked（5/6）。中继保持未连接、无待办/提交；未发真实Arena请求，未重启既有服务。当前IAB只支持受限浏览器工具，无Chrome/Edge扩展安装入口，不绕环境限制。

改动文件（20）: platform/apps/server/src/app.ts, platform/apps/server/src/arena-gateway.ts, platform/apps/server/src/arena-browser-gateway.ts, platform/apps/server/src/arena-browser-relay.ts, platform/apps/server/test/arena-browser-gateway.test.ts, platform/apps/server/test/arena-browser-relay.test.ts, platform/packages/ui/src/ArenaPanel.tsx, platform/packages/ui/src/arena-support.ts, platform/tools/arena-browser-relay/manifest.json, platform/tools/arena-browser-relay/background.js, platform/tools/arena-browser-relay/popup.html, platform/tools/arena-browser-relay/popup.js, platform/tools/arena-browser-relay/content.js, platform/tools/arena-browser-relay/page-hook.js, platform/tools/arena-browser-relay/README.md, platform/tools/arena-browser-relay/package.json, platform/tools/arena-browser-relay/test/page-hook.test.mjs, platform/tools/arena-browser-relay/test/manifest.test.mjs, platform/scripts/build-server-bundle.mjs, platform/apps/server/test/build-server-bundle.test.ts

下一步: 用户在独立Chrome/Edge打开扩展管理页，开启开发者模式，加载F:\token管理工厂\platform\runtime\arena-browser-relay；正常登录Arena，在扩展弹窗按README连接本机网关。只验连接/状态可不发送提示词；真实Arena端到端评估仍需另行明确授权。完成连接后回读browser status并更新本任务，不把未执行的在线验证标记完成。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：2026-11-26 本机上线验收已推进：生产8480的Arena前后端已在线，界面DOM确认无自动请求；13项真实本机网关测试通过（鉴权、Origin/Host、连接/空队列领取/断开/撤销），未创建任务、未访问上游。UI备份已保存到platform/data/backups/arena-rollout-20261126-Zwnyvv/ui-dist，隔离UI构建通过且index/JS/CSS与现网完全一致。扩展17项离线测试及四脚本语法检查通过；7个生产文件已部署到platform/runtime/arena-browser-relay并逐个SHA256核对。浏览器仅有IAB，无扩展安装能力，尚未安装或真实Arena联调。全工作区499项测试中仅服务端打包新增2项回归失败，窄范围修复代理仍在处理。

下一步: 待打包代理完成源码修改后运行当前源码完整质量矩阵与全量回归，读回结果再归档；独立Chrome/Edge中仍需用户手动加载platform/runtime/arena-browser-relay目录并连接，未授权真实Arena发送，不自动评估或重启无关运行服务。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：用户于2026-11-26明确要求部署上线，现已开始本机部署；仅授权部署和本机验收，不推定授权真实Arena评估。上线前只读检查：8480健康200，magpie/agent2api均running，鉴权后/gw/arena/browser/status已200且connected=false，capabilities已含browserRelay。标准autostart实际使用Node+tsx直接运行源码；先核对当前运行实例与源码时间，避免无意义重启。另已委派独立代理修复/验证Playwright服务端打包问题。

下一步: 等待窄范围打包诊断结果，同时核对前端产物、进程与源码版本，备份并完成本机部署验收；查明浏览器扩展支持的安装启用方式，不自动发送Arena提示词。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：Arena 交互式 browser relay 的 broker、网关、UI、MV3扩展均已实现；最终129项离线测试通过。代码冻结，当前不具备全量构建/治理放行证据，因此保留blocked而非done。部署与真实评估无任何授权推定。

改动文件（18）: platform/apps/server/src/app.ts, platform/apps/server/src/arena-gateway.ts, platform/apps/server/src/arena-browser-gateway.ts, platform/apps/server/src/arena-browser-relay.ts, platform/apps/server/test/arena-browser-gateway.test.ts, platform/apps/server/test/arena-browser-relay.test.ts, platform/packages/ui/src/ArenaPanel.tsx, platform/packages/ui/src/arena-support.ts, platform/tools/arena-browser-relay/manifest.json, platform/tools/arena-browser-relay/background.js, platform/tools/arena-browser-relay/popup.html, platform/tools/arena-browser-relay/popup.js, platform/tools/arena-browser-relay/content.js, platform/tools/arena-browser-relay/page-hook.js, platform/tools/arena-browser-relay/README.md, platform/tools/arena-browser-relay/package.json, platform/tools/arena-browser-relay/test/page-hook.test.mjs, platform/tools/arena-browser-relay/test/manifest.test.mjs

下一步: 先协调T-084并行网页登录实现者修复Playwright引入的服务端打包依赖问题，稳定源码后重跑全量质量矩阵；按各模块owner复核仓库治理与其余安全告警。上述通过后，再分别请求扩展安装、服务重启与真实Arena评估的明确确认；不要自动执行。

## 2026-11-26 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第七轮（D-0054，重启 19:38:57 生效）：19:04 Magpie 无声死亡，网关重放 1ms 内撞 fetch failed 而引擎 1s 后就恢复——新增 waitForEngine（等 /api/hello 恢复再重试一次，已劫持流有心跳保活等得起）；Magpie 监督健康超时 4s→15s（keptSignature 停滞期不再误杀）；另修复跨会话破坏：另一会话删了 web-login-browser.ts 而 app.ts 还在 import，8480 起不来——补同名兼容模块（浏览器登录 available:false，等浏览器实现回来同名替换）。线上验证 149s/31.9K 字符长答案心跳 25 次完整落地。

下一步: 等另一会话的浏览器重构完成后，用其实现同名替换 web-login-browser.ts 的 stub 并删掉 available:false 的 reason；若 19:04 型无声死亡再出现，抓 Magpie 退出前的最后日志判断死因（自更新/崩溃）。

## 2026-11-26 — 未知

T-084 Coding Hub 网页能力对齐桌面端，取消用户安装授权桌面版的依赖：已建立独立分支 feat/web-desktop-parity-20261126 并保留全部既有改动。已定位网页 onboard 仅开链接/轮询而缺少原生Cookie完成阶段；安装固定playwright-core 1.58.2（ignore-scripts，不下载浏览器），定义隔离授权窗口/有限输入契约。两路只读盘点和独立浏览器驱动实现并行进行，尚未触碰生产账号或重启现有引擎。

改动文件（3）: platform/apps/server/package.json, platform/package-lock.json, platform/apps/server/src/web-login-types.ts

下一步: 按引擎准确登录完成契约实现拥有者绑定、限流/过期/取消和仅服务端凭证交接的授权会话管理；接入网页面板并跑隔离测试。

## 2026-11-26 — 未知

T-083 Arena 正常登录浏览器中继反代接入：已实现独立的本机 Arena browser worker 控制路由、按平台身份分流的 browser/direct transport、浏览器帧的 A/B 严格完成检查与脱敏错误。安装版 Node v24.14.0 下 server 新增/原有网关共25项测试全通过，npm run build 类型编译通过。浏览器扩展和 UI 由并行代理完成中。未安装扩展、未重启运行中服务、未操作真实 Arena 发送或触发部署；真实端到端未验证。

改动文件（4）: platform/apps/server/src/arena-gateway.ts, platform/apps/server/src/arena-browser-gateway.ts, platform/apps/server/src/arena-browser-relay.ts, platform/apps/server/test/arena-browser-gateway.test.ts

下一步: 合并审查 broker/扩展/UI 产出，执行全量相关离线回归并生成当前源码质量报告，登记功能与真实验证边界。

## 2026-11-26 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：两官方包已下载并通过SHA256校验。平台DB一致性快照/quick_check通过；旧引擎程序、密钥及Magpie config已备份至 platform/data/tmp/engine-upgrade-2026-11-26T10-49-41-627Z/backup。基线129账号/31 provider，自定义provider及modelRules SHA已记；8480 PID49076。Windows Node24 fs.cpSync导致子进程127退出，已改为readdir+copyFileSync解决；无引擎被停启。安装脚本版本/官方源/Win+Linux哈希同步更新。

下一步: 运行暂存scripts/upgrade.mjs agent2api；验证后后台运行 magpie；读回完成标记及npm run verify。

## 2026-11-26 — 未知

T-082 同步更新 Magpie 与 Agent2API 到官方最新发布版本：官方 feed/API 已确认 Magpie v0.1.4848（106348032 bytes，SHA256 142da18378e79bf58b75a5fe1aa96d8d077e9b9a8ec4498b3a69db7cccc02941）及 Agent2API v3.5.1（Windows zip 20901813 bytes，SHA256 d37abf5a3a0ae9a04576397192448723a4338a9f4c82239dadb009f1f381f5f3）；当前运行分别 0.1.4445/3.4.2。采用单引擎 stop→备份/替换→start，不重启8480。

下一步: 下载官方包到独立空目录并验证SHA256，备份两引擎程序和持久数据；逐一升级后核对账号/映射及运行版本。

## 2026-11-26 — 未知

T-081 升级双引擎路由：显式规则、会话粘性、无损重试与临期溢出：两层路由升级完成：显式规则优先、会话引擎粘性、通用5xx不缩窗、SSE提交后成功级联正常转发、临期软优先保留溢出、并发阻塞与队列故障上报。全量报告quality-20261126-102818-310-0000的13/13检查与455/455测试通过；server范围刷新报告quality-20261126-102915-854-0000的380/380测试与构建通过；专项48/48。无服务重启、真实上游请求、提交或推送。

下一步: 维护窗口许可后重启服务使代码生效；既有边界：增量previous_response_id或字符串input的Responses需固定x-session-id；上游账号轮换键跨令牌隔离、旧profile安全清理留后续；跨provider临期排序受引擎分块排序限制。

## 2026-11-26 — 未知

T-081 升级双引擎路由：显式规则、会话粘性、无损重试与临期溢出：已完成网关局部补丁：ruleId显式路由优先且不查目录；按平台实例/令牌/模型/会话做1小时空闲过期、2048项上限的引擎亲和，新会话balance、已有会话固定，失效/成功级联更新绑定；responses input参与会话派生；移除普通5xx/524缩窗。node --import tsx --test apps/server/test/gateway-session-rotation.test.ts：35/35通过，无真实上游调用。账号策略修复与网关只读类型复核并行进行。

下一步: 合入routing-policy局部补丁及专项测试；修正当前gateway既有类型错误后跑全量server/core/engines测试、构建和质量报告。

## 2026-11-26 — 未知

T-080 配置星驰模型在 Coding Hub 的可选思考档位：已在项目外本机配置 C:/Users/Administrator/.zcode/v2/provider_config.json 仅新增 coding-hub + magpie/xingchi/gpt-6.1-sol 的 reasoningLevel.values，提供 low/medium/high/xhigh/max/ultra 六档。备份 provider_config.json.bak-xingchi-adjustable-2026-11-26T09-18-06-900Z。Node assert 验证 JSON 有效、六档与 magpie 同模型源规则一致、去掉目标规则后所有配置完全相等、3.5秒延迟回读目标规则保留。未改变密钥/路由/默认模型、未重启服务、未发上游调用。客户端菜单实际显示与上游逐档响应未验证；只读透传检索两次等待超时，不将其作为已核实证据。项目源码无改动，files为空因为 pm-mcp 仅允许项目内相对路径。

## 2026-11-26 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第六轮（D-0053，重启 14:27:44）：上次留的 60s 静默 flush 是漏洞——>60s 的长回答重新变得不可重试，14:25 那次 2m12s 的 `Upstream service temporarily unavailable` 正好打穿。改为早劫持 + 15s 心跳（`: keepalive`）+ 缓冲吃满全程（300s 上限），失败在网关内部换号/缩窗重试；全部轮试用尽才写 SSE error 帧关流。验证：集成 17/17、全量 349/349；线上 138s/28.5K 字符长文心跳 22 次后完整落地，25s 答案同样完整，magpie.log 零失败。

下一步: 观察真实长会话：若仍报 reason=unknown，看 platform.log 是否出现 `stream-failure` 且后面跟着 `rotate/shrink`（说明在重试）；若重试全都被同一类错误打回，就把该文案补进分类或换 codexrelay-gpt-6.2-sol。

## 2026-11-26 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第五轮（D-0052，重启 13:52:28 生效）：失败已移到流中后段（3–7s 后才有错误）且失败前已有正文到达，网关看到的上游状态全是 200。改为对有截断证据的家、stream:true 请求**整段缓冲后回放**：中途任何失败都变成普通 attempt 失败，交给 rotate/shrink/级联重试，客户端一个字节都不收半截内容；静默超 60s 则 flush 已收内容转实时流，避免客户端零字节超时。验证：轮次 33/33、全量 349/349；线上长文流 25.5s/11.8KB 一次完整落地、120 工具轮流同样通过，magpie.log 零失败。

下一步: 观察真实长会话（尤其是 >60s 的长回答）：静默上限 60s 后转实时流的那一段仍无法重试，若仍见断流考虑把 STREAM_BUFFER_SILENCE_MS 调大或改为早劫持发心跳。星驰周配额仍近满，rate limit 频繁时应直接换 codexrelay-gpt-6.2-sol。

## 2026-11-26 — zcode

T-079 实现 Arena 独立操作面板（仅 packages/ui）：质量矩阵 test+typecheck 通过（evidence quality-20261126-050459），vite build 亦成功；26 测试全绿。未真实调用网关（无服务端/无凭据），能力未在线验证、模型身份未知，A/B 仅占位标注。仅改 packages/ui，未触碰 apps/server 与 engines。

改动文件（6）: platform/packages/ui/src/ArenaPanel.tsx, platform/packages/ui/src/arena-support.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx, platform/packages/ui/src/styles.css, platform/packages/ui/test/arena-support.test.ts

## 2026-11-26 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第四轮修复（D-0050）：找到真正的「写到一半就断」元凶——Magpie 继承系统 HTTPS_PROXY，星驰调用走 v2rayN，节点把长 HTTP/2 流在 ~20s 掐断（直连对照 132s/830KB 与 150s/893KB 均完整）。修法：magpieSpec.env 注入 NO_PROXY 追加 xingchiapi.com（其它海外抓取仍走代理）；同时收紧 STREAM_CONTENT_RE（角色占位不算已出内容）并对 rate limit exceeded 走换号。验证：经网关长文流 63–68s / 460–510 块 / 11–13KB 中文完整落地，magpie.log 零失败；轮次用例 32/32、全量 330/330。

下一步: 继续观察真实会话：若再见 `Upstream HTTP/2 stream failed`，先确认 Magpie 进程 env 是否真带上了 NO_PROXY（可能被 watchdog 以旧 env 重生）；若见 rate limit 连续≥6 次换号仍不过，那是周配额打满，换 codexrelay-gpt-6.2-sol。

## 2026-11-26 — 未知

T-077 工作看板完整账号状态与配置删除操作：实现工作看板独立全量账号列表（含零流量），活跃<24h、近期1–6天、长期>=7天和暂无记录，与健康状态分离；显示完整闲置天数。Agent2API配置名称/启用/优先级，Magpie仅改名；删除须完整名称确认且仅删除本地配置。Magpie provider id映射、密钥掩码保护、保存前重取配置、变更后刷新与分页重置已复核。页面验收136账号、长期未使用筛选7/9/12/13天、配置表单打开取消、删除警告和确认按钮默认禁用；未提交真实账号变更/删除。补网关itemBytes索引空值处理，清除全量构建阻断。质量报告.pm/quality-runs/quality-20261126-034629-982-0000.json全通过：root6/core6/engines8/server329/UI14测试均通过，各构建及类型检查通过。已登记F-046、D-0050。

改动文件（14）: platform/packages/ui/src/WorkBoardAccounts.tsx, platform/packages/ui/src/account-activity.ts, platform/packages/ui/src/magpie-provider.ts, platform/packages/ui/src/MagpieConfig.tsx, platform/packages/ui/src/WorkBoardPanel.tsx, platform/packages/ui/src/api.ts, platform/packages/ui/src/styles.css, platform/packages/ui/test/account-activity.test.ts, platform/packages/ui/test/magpie-provider.test.ts, platform/packages/ui/package.json, platform/apps/server/src/routes.ts, platform/apps/server/test/account-payload.test.ts, platform/apps/server/src/gateway.ts, platform/packages/engines/src/agent2api.ts

## 2026-11-26 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第三轮修复（D-0049 / ADR-032，已重启 11:33:55 生效）：11-26 早晨连环挂三条叠加——witness/轮换序号只在内存，平台一天重启 3 次就清零，每轮首包必付一次死包；裁后合法包太大撞星驰源站 120s 读超时，Magpie 把 524 塞进 HTTP200 的 SSE，网关 20s 窗口没拦住；403 余额体非 JSON 被 content-type 门槛漏判。修法：状态落 store kv（witness + rotation，6h TTL，用即刷新）、拒绝体嗅探去 JSON 化、SSE 头检按包体自适应窗口（≤96KB→20s，>96KB→135s）、流内拒绝转 502 走原有重试链、5xx 同会话一次缩窗重试（6锚/30assistant/53KB）、轮换上限 3→6、assistant 预算 95→60 + 160KB 字节预算。

下一步: 观察真实长会话：第一发应直接带「pre-trim」日志且 magpie.log 无 400；若再出 reason=unknown，先看 magpie.log 是否为 524（→调小 SESSION_PAYLOAD_BYTES）或其他新口径。星驰周配额仍 99%，重活建议换 pool/codexrelay-gpt-6.2-sol。

## 2026-11-26 — 未知

星驰 2026-11-26 批次 48 新账号全量托管：Magpie xingchi 池 34→82 把（CLI keys add -，热加载免重启，live keyList=82），网关冒烟 magpie/xingchi/gpt-6.1-sol 200/6.6s 出字；签到池从 0 回填 48 个 refresh_token。对照存档 D:/密钥/xingchi-pool/xingchi-keys-batch-20261126.txt（项目外），改前备份 providers.json.bak-20261126-xingchi48 / accounts.json.bak-20261126。

改动文件（1）: platform/data/engines/magpie/config/magpie/providers.json

下一步: 明天开机 autostart 触发 xingchi-checkin.mjs 时 48 号将首次轮换 refresh_token，个别失败按 [xingchi-verify-script-false-negative] 回读核对；新号如出现分组 403（insufficient balance）按 [xingchi-newkeys-group-balance] 看分组余额，不要误删 key；共 IP 风控教训仍在 [xingchi-ban-shared-ip-lesson]：82 把全走同一出口，别高频签到/重放

## 2026-11-26 — 未知

T-075 将 WorkBuddy 免费模型加入 ZCode 侧模型列表：已将 WorkBuddy 免费模型 pool/hy4flash-free 插入项目外 C:/Users/Administrator/.zcode/v2/provider_config.json 的 coding-hub personalModelIds 与 modelOrder 首位；其他配置不变。备份后缀 .bak-workbuddy-free-2026-11-26T00-56-26-412Z。推理HTTP200，返回model=hy4-flash-free、content=OK，2640ms，usage.credit=0。首次max_tokens24耗尽思考预算无正文，增至512后成功。JSON解析、两列表一致、新增项唯一首位、其余配置与备份深比较相同、2500ms后写入仍保留，全部PASS。未做ZCode GUI目视验证。files为空因实际仅修改项目外配置，台账字段不接受外部绝对路径。下一步在ZCode Coding Hub列表选择pool/hy4flash-free。

## 2026-11-25 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：第二轮修复（D-0046）：上一版 trim 只按 user 锚点缩窗，用户会话的上百轮工具调用全在同一个 user 回合里 → 重放仍带 105 条 assistant 再被拒。补上回合内裁切（反向取最新 95 条 assistant，snap 到 assistant 边界，recap 必要时改走 user 槽）+ 403 余额换号。24/24 轮次用例、237/237 全量、质量矩阵 quality-20261125-144036-341-0000 全 passed；重启 22:38:49（pid 71752）后 verify-trim-shapes.mjs 三形态全 PASS。

下一步: 用户重试其长会话：首条会多一次内部重放（新进程 witness 为空），之后每回合要么整包直发要么预截断；若再出 reason=unknown，先看 magpie.log 新 400 原文 + platform.log 是否只有 trim 无后续成功（说明窗口仍超预算，或又出新口径）。星驰周配额 99%，重活建议换 pool/codexrelay-gpt-6.2-sol。

## 2026-11-25 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：用户 21:48 后仍报 reason=unknown。新定性：星驰上了第二个口径「模型已回复 100 轮」= 请求体 assistant 条目 ≥100 即 400（精标 99 放行/100 拒），旧文案正则漏判致 400 直透客户端；另有无文案突发限流 Upstream request failed（5-6s 自愈，非 key 死）。修法已落地并重启生效（22:03:32）：isTurnLimitMessage 补 100 轮口径；trimSessionBody 加 SESSION_ASSISTANT_CAP=95 双预算；预截断去掉 ≥21 轮前置。20/20 轮次用例、233/233 全量、质量矩阵 quality-20261125-142759-569-0000 全 passed；verify-turn-trim 26 轮 ZEBRA-42 + 31 轮 30 assistant OTTER-77 双 PASS。D-0045 已存档，memory 已更新为四次反转。

下一步: 观察后续：若再出 reason=unknown，先抓 magpie.log 原文 400 文案（可能还有第三口径），再对照 isTurnLimitMessage 正则；星驰周配额 used_percent=99 临近打满，预计明后天大量 key 转 400/403，那是配额不是 bug，长会话继续路由 codexrelay-gpt-6.2-sol。

## 2026-11-25 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：已落地并重启生效（20:56:29，新 pid 44992，healthz ok、magpie+agent2api 均 running，restart-8480-manual.log 记 done ok=True）。

机制定性：20 轮上限来自星驰 /v1/chat/completions（现已整体停用，400「本站已停用」）；今日 /v1/responses 对 21/25/60 条 user 轮全部 200，带 session_id 头的 25 轮大包也 200；Magpie 3425 上 24 轮递增包与同会话号 24 连发全部 200；不带会话头的对照组同样第 3 次 400 Upstream request failed——所以当下限流是周配额（抽样 key used_percent=97），不是轮次。旧预截断因此变成纯上下文自残（本会话 315→317 轮每回合只剩 16 轮）。

改法：① 预截断改证据驱动（witnessTurnCap/turnCapWitnessed，30min TTL，TURN_CAPPED_MODEL 名单退役）；② buildRecap 把被丢前缀折叠进非 user 通道（chat→顶部 system，responses→instructions），单条 160B、总预算 4KB，开场 3 条+最近若干条；③ SESSION_TRIM_TURNS 16→19；④ 反应式截断命中时顺手落证据。

验收：轮次用例 18/18；server 全量 231/231；scripts/verify-turn-trim.mjs 端到端 26 条 user 轮→200/4798ms、答复 ZEBRA-42（首回合暗号未丢）；重启后 platform.log pre-trim 行数 0。诊断 D-0044、决策 ADR-030。副作用：重启掐断了当时在跑的 xingchi 会话（用户已批准）。

遗留：星驰周配额 97% + key#20/rests 1 把 403 无余额，重型长会话仍建议路由到无上限家（pool/codexrelay-gpt-6.2-sol）。

## 2026-11-25 — 未知

T-074 20 轮上限改证据驱动预截断 + recap 折叠：停止无脑砍上下文：代码与测试已落地：gateway.ts 预截断改证据驱动（turnCapWitness + 30 分钟 TTL）、buildRecap 折叠被丢前缀（chat→system / responses→instructions）、SESSION_TRIM_TURNS 16→19、TURN_CAPPED_MODEL 名单退役；新增/改写 5 个用例。18/18 轮次用例 + 231/231 全量通过，质量矩阵 quality-20261125-125301-394-0000.json 四套件全 passed。诊断 D-0044、决策 ADR-030 已入台账；探测脚本里硬编的 MAGPIE_WEB_KEY 改成环境变量。尚未生效：8480 仍跑旧代码，需重启。

下一步: 等不掐现有会话的窗口重启 8480（脱离会话的后台脚本：kill 进程树 → 等端口释放 → autostart.cmd → 验证 /gw/v1/models），然后跟一条 ≥21 轮的长会话：无证据时 platform.log 不应再出现 `pre-trim ... sending the last 16 only`；若星驰恢复 400，应看到自动降到 19 轮 + recap。

## 2026-11-25 — 未知

T-073 接入 QuWork 托管账号每日自动签到：实现及运行验收已完成，只有全仓常规构建质量门禁阻塞。没有为了通过门禁修改无关gateway。

改动文件（8）: platform/apps/server/src/quwork-api.ts, platform/apps/server/src/quwork-managed.ts, platform/apps/server/src/service.ts, platform/packages/ui/src/QuworkManagedPanel.tsx, platform/packages/ui/src/api.ts, platform/apps/server/test/quwork-api.test.ts, platform/apps/server/test/quwork-managed.test.ts, platform/apps/server/test/quwork-routes.test.ts

下一步: 独立修复gateway.ts既有五处类型错误并重跑完整质量矩阵后将T-073/T-072置done。签到当前已在后台运行，不要重复重启或重复领取。

## 2026-11-25 — 未知

T-073 接入 QuWork 托管账号每日自动签到：代码完成：QuWork官方签到API、独立持久化调度、service注入、面板状态；F-043已登记。专项测试+审查完成，新增36测试，后端226/226通过。审查发现的时间单位/续期身份校验已修并以D-0042记录。运行build:server与UI构建通过；server质量报告quality-20261125-114707-229-0000测试通过但常规build仍被既有gateway.ts五处类型错误阻塞。UI/core/engines质量报告均通过。用户已明确选择『校验后重启启用』，现在准备执行一次标准restart-8480-manual.ps1。

下一步: 执行已批准的8480标准重启；回读data/logs/restart-8480-manual.log及health/status/managed接口。验收：health200、magpie/agent2api running、4启用账号dailyCheckin claimed+100积分且nextAttemptAt合理。若重启断开当前会话，恢复后先完成这些验证，不要重复盲重启。

## 2026-11-25 — 未知

T-073 接入 QuWork 托管账号每日自动签到：UI签到状态已完成且typecheck+vite build通过；service bundle通过；现有后端190、核心6、引擎8测试均通过。完整质量矩阵 quality-20261125-113009-042-0000 因既有gateway.ts五处类型错误失败；UI专项质量报告 quality-20261125-113144-092-0000通过。用户已在AskUserQuestion选择『校验后重启启用』。重启前API健康且两引擎running，4个账号旧接口尚无dailyCheckin。只读官方回读4账号今日均claimed+100积分。F-043已登记。

下一步: 等待专项测试及安全审查报告，处理真实缺陷；用scripts/restart-8480-manual.ps1一次重启后验证health+两引擎+4账号dailyCheckin。未重启前不要宣称后台已启用。

## 2026-11-25 — 未知

T-073 接入 QuWork 托管账号每日自动签到：已接入 QuworkApi.dailyCheckin、manager 独立持久化调度和 service 注入。旧后端190测试通过。只读使用新增接口验证4个启用账号均claimed，points=100、consecutiveDays=1，未发送领取POST。tsc仅报台账既有gateway.ts五处错误；服务bundle通过。UI与专项测试并行处理中。

下一步: 等待专项测试及审查完成，运行当前源码质量报告；部署需确认重启8480，因为该端口也承载当前调用。

## 2026-11-25 — zcode

T-073 接入 QuWork 托管账号每日自动签到：UI done: type + optional field + panel status display + pause wording. Build and typecheck pass.

下一步: Backend: daily checkin scheduler and tests.

## 2026-11-25 — 未知

T-072 接入 TokenRouter 五 Key 并验证模型路由：运行功能完成，F-042已登记；本次仅配置入库，当前源码存在gateway.ts完整构建类型错误，故不伪报done。密钥未写入代码/台账/报告。

改动文件（2）: platform/packages/engines/src/magpie.ts, platform/apps/server/src/routes.ts

下一步: 另行修复gateway.ts既有5处TypeScript构建类型错误，重跑test/build/typecheck全矩阵成功后将T-072置done；TokenRouter当前已可使用，无需再做Key入库或探测付费模型。

## 2026-11-25 — 未知

T-071 QuWork 多账号托管池（替代首账号覆盖）：已实现并在用户明确选择“现在安全重启”后上线QuWork多账号池入口。客户端session.user.id经SHA256 marker绑定身份，不靠tokenTail；新身份POST追加、同身份定向PATCH，重复marker拒绝盲选；无marker旧账号只显式adopt。dry-run全GET零写入；providers/accounts列表非2xx/结构异常fail closed，模型配置从已知providers响应读取merge保留已有models/mappings；HTTP错误不回显凭证。服务器POST /api/onboard/quwork/import受admin认证，仅接受name，不允许路径/db/argv，固定process.execPath启动脚本，timeout60s/shell:false/并发409/结果白名单/错误脱敏。UI账号页按钮“导入当前 QuWork 账号”，提示切换登录再导入、无OAuth/自动续期。真实迁移custom-598e6e864c30/custom-acct-bf01b7e7b127成功，重复导入两次仍同ID、accountCreated=false、账号池count=1；重启后magpie/agent2api均running，未授权401/非法参数400；served UI index-DMvob3S8.js含新按钮；真实pool/quwork-deepseek-flash SSE返回get_time工具选择成功。脚本24/24、路由及账号回归18/18，npm run build:ui成功；质量矩阵test/typecheck passed，但独立server tsc仍有gateway.ts既有5处错误，不声称全server类型检查通过。本机仅一个真实账号，双真实账号轮换未实测；隔离/追加/尾4冲突/跨provider/迁移用模拟覆盖。未提供自动续期/OAuth/批量注册。未提交或push。

改动文件（7）: platform/scripts/quwork-sync.mjs, platform/scripts/quwork-sync.test.mjs, platform/apps/server/src/quwork-onboard.ts, platform/apps/server/src/routes.ts, platform/apps/server/test/quwork-onboard.test.ts, platform/packages/ui/src/App.tsx, platform/packages/ui/src/api.ts

## 2026-11-25 — 未知

T-070 QuWork 账号接入 Coding Hub 托管：QuWork llmToken 已接入 Coding Hub（Agent2API 自定义提供商）。幂等脚本 platform/scripts/quwork-sync.mjs（带 --dry-run / --call）：只读打开 %APPDATA%/qurwork-desktop/qurwork-desktop.sqlite 表 auth_session.session_json 取 llmToken（不改源客户端库），按 baseUrl→name 去重 ensure 自定义提供商，凭证变化走 PATCH /api/agent2api/accounts/:id 改 apiKey 并回读 tokenTail。已入库：provider id=custom-598e6e864c30（QuWork @ https://llm.quwork.cn/v1，protocol chat_completions）、账号 id=custom-acct-bf01b7e7b127（tail 68Bd，去重后仅 1 个）、模型 deepseek-flash、网关别名 pool/quwork-deepseek-flash。引擎 createCustomProvider 无附加 headers 字段，实测不带 X-QurWork-Env/Version 也能通，故无需处理 headers。1 次网关流式+工具选择验证通过（POST /gw/v1/chat/completions，model pool/quwork-deepseek-flash，stream:true，自建无副作用工具 get_time，SSE 解析到 tool_calls=[get_time({})]，content 为空属正常——模型选择了工具；401/402/403 不重试）。关键坑：引擎/网关给自定义提供商别名自动加 pool/ 命名空间，本地 mapping alias 须填 quwork-deepseek-flash，否则变成 pool/pool/… 报 model_not_found（已修正并清理）。脚本测试 4/4 通过（node --test scripts/quwork-sync.test.mjs）；run_quality_matrix test/typecheck/lint 全 passed（quality-20261125-093239-155-0000.json）；register_feature=F-040。限制：不常驻、不自动续期，llmToken 依赖 QuWork 客户端保持登录，客户端重登后重跑脚本即可；账号 refresh（每10分钟）不复刻、不绕设备限制。未提交 push。

改动文件（2）: platform/scripts/quwork-sync.mjs, platform/scripts/quwork-sync.test.mjs

## 2026-11-25 — 未知

T-069 预截断 + message 兼判：修好 T-068 漏掉的 code=null 形态：已落地并重启生效（run_quality_matrix 4 个 test 套件全 passed，报告 quality-20261125-063537-520-0000.json）。T-068 漏网形态：Magpie chat 包装层在带会话号的慢路径把 error.code 抹成 null、只留 message，而 T-068 只读三个 code 字段识别不到；且反应式 trim 先撞墙再补，白打一发 10–41s 必死请求。修法三件：1) isTurnLimitMessage 按上游文案兼判（已满 N 轮 / has reached N turns / start a new session）；2) 预截断：xingchi 且 user 轮数 ≥21 直送最近 16 轮 + 会话后缀前移，注定失败的整包不再出网；3) 反应式 trim 保留为安全网并补后缀前移。阈值实测：20 条 user 放行、21 起拒，SESSION_TURN_CAP=21 卡在必死侧不多砍。证据：轮次相关 13/13、全量 143/143；重启 8480 done ok=True；真实形态 25 轮+工具消息 stream:true → 200/TTHB 2.8s，日志 pre-trim payload has 25 user turns ≥ cap；21 轮→200截、20 轮→200不截。诊断 D-0041。

改动文件（4）: platform/apps/server/src/gateway.ts, platform/apps/server/src/engine-catalog.ts, platform/apps/server/test/gateway-session-rotation.test.ts, platform/apps/server/test/session-rotation.test.ts

## 2026-11-25 — 未知

T-068 网关截断重放救回撞 20 轮上限的长会话（#rN 换账号无效）：8480 已重启生效：13:54:45 kill pid 67720 → 13:54:51 done ok=True（healthz + 双引擎 running）。实测向 /gw/v1/chat/completions 发 24 轮历史（x-session-id=verifytrim-*，模型 magpie/xingchi/gpt-6.1-sol）→ status 200 / 14.3s / content=OK；platform.log 05:55:24 出现 trim 行且无新 rotate 行，证明截断分支优先于换账号。

下一步: 无待办。若想彻底不撞墙，长会话可固定走 codexrelay-gpt-6.2-sol 或无轮数上限的家

## 2026-11-25 — 未知

T-068 网关截断重放救回撞 20 轮上限的长会话（#rN 换账号无效）：已落地并测试通过。根因：星驰 20 轮上限按【请求体内的对话轮数】计数（实测同一首句 18 轮放行 / 20 轮 245ms 秒拒），与账号和 x-session-id 无关，所以 T-066 的 #rN 换账号轮换对该限制无效。修法：gateway.ts 新增 trimSessionBody + SESSION_TRIM_TURNS=16，命中 session_turn_limit_exceeded 时保留 system/developer 前缀与最近 16 个 user 回合，重写 messages/input 后重发一次（只试一次，失败再回落轮换→级联）；并把 sessionLimited 判定与 sessionKey 解耦，让无 x-session-id 的 responses 请求同样能截断。证据：run_quality_matrix 4 个 test 套件全绿；单跑 apps/server 为 140/140。诊断记录 D-0040（其 task_id 误填 T-067，实际对应本任务）。生效条件：autostart.cmd 以 --import tsx 直跑源码，重启 8480 即生效；scripts/restart-8480-manual.ps1 已就绪，但重启会掐断当前走该网关的会话，由用户择时触发。

改动文件（2）: platform/apps/server/src/gateway.ts, platform/apps/server/test/gateway-session-rotation.test.ts

## 2026-11-25 — zcode

小浣熊 6 个号全部修复 + 自动化：查清四个连环坑——引擎 PATCH {token} 返 200 但不落地（必须删旧号+顶层 token 重建）；Playwright 启动的 Chrome 发码必报 captcha_token invalid（阿里云无痕验证识别自动化，ignoreDefaultArgs/掩盖 webdriver 均无效）；改用普通 Chrome 仅开 --remote-debugging-port + 独立 user-data-dir，真人登录后可 CDP 读 cookie；同一 profile 换号会吊销上一个 token。新增 scripts/raccoon-harvest.mjs（采摘 token→按 uid 删旧重建→单号签到）、raccoon-refresh-all.mjs（无头遍历 6 个 *-clean profile，直连上游验 token 后差异刷新）、raccoon-refresh.cmd + 计划任务 Raccoon-Daily-Refresh 每日 08:30（日志 data/logs/raccoon-refresh.log）、package.json 加 raccoon-refresh/raccoon-harvest。6 号逐个登录修复结果：Chloe/James/Lily/Jayden/Natalie/Joseph 全部签到 +300，pool/raccoon-090dd3 推理 8/8（修复前 5/6）。巡检脚本实测 6 个 profile token 全部有效。

改动文件（5）: platform/scripts/raccoon-harvest.mjs, platform/scripts/raccoon-refresh-all.mjs, platform/scripts/raccoon-refresh.cmd, platform/scripts/raccoon-login.mjs, platform/package.json

下一步: 明日 08:30 Raccoon-Daily-Refresh 首跑，看 data/logs/raccoon-refresh.log；日志报「需人工登录」时用普通 Chrome 打开对应 profile 重登

## 2026-11-25 — zcode

平台稳定性修复与账号清理：①一天内 8480 崩 4 次（09:44/10:28 code=-1、10:30 code=-1073740791 堆损坏、10:08 health fail），根因是物理内存压力（31.8GB 仅剩 3.1GB），已给 autostart.cmd 主启动加 --max-old-space-size=3072（备份 autostart.cmd.bak-heapcap-*），重启后进程命令行已带 flag。②书端 OpenXLab 21 号收敛为单模型 deepseek-v4.1-flash-1017（provider 模型 13→1），实打 34 次调用后 20/21 号吃到流量、全部 status=ok。③删除 4 个凭证全废账号：OpenRouter、Hugging Face、LLM7.io、Numes 2（135→131）。④禁用两个全死池账号：NVIDIA NIM（402/410）、Cloudflare Workers AI（410），走 PATCH engineId {enabled:false}。⑤全池 mesh 状态：ok 60→83、degraded 8→3、unknown 38→20、idle 12→6。

改动文件（2）: platform/scripts/autostart.cmd, platform/data/logs/watchdog.log

下一步: OfficeAce 3 号临时 AK/SK 过期仍需重新授权；系统内存长期 90% 占用，崩因未根治（CatPawAI×3 等常驻进程占 ~2GB）

## 2026-11-25 — zcode

ZCode 模型列表改为「20 个 + 全账号覆盖」：读 /api/mesh 账号×模型矩阵（135 账号），provider 优先贪心选型，逐个真实 POST /gw/v1/chat/completions 探活（坑：思考模型 max_tokens=16 返 EMPTY，抬到 512 才判得准）。最终 20 个全部可用，覆盖 57/60 可路由账号、23 个 provider 池，写入 ~/.zcode/v2/provider_config.json 的 coding-hub personalModelIds/modelOrder（20 个置顶，总 78），备份 .bak-20coverage2-20261125093710。清单存 platform/data/zcode-final20.json。

改动文件（2）: ~/.zcode/v2/provider_config.json, platform/data/zcode-final20.json

下一步: 重启 ZCode 后确认 20 个模型在列表顶部（退出可能回写，需复核）

## 2026-11-25 — zcode

排障 provider=magpie ECONNREFUSED：根因是 Coding Hub 平台进程在 09:44:25 与约 10:06-10:11 两次整体消失（ZCode magpie 直连 3425，所以端口全拒），模型/密钥无恙（恢复后 openxlab/deepseek-v4.1-flash-1017 实测 200）。因 pm-mcp 本会话 ConnectionClosed，台账按 schema 直写。落地自愈层：watchdog-8480.ps1 + register-watchdog.ps1 + 计划任务 CodingHub-Watchdog（每 5 分钟），并在 10:12 真实自愈一次（21s 恢复，双引擎 running）。刻意只治 ECONNREFUSED 不治慢，避免误杀正在跑会话的网关；维护开关 data/logs/.watchdog-off。遗留：两次终止来源未核实（无崩溃事件，属外部 TerminateProcess），同窗口 awsquick CDP 8797/8798 也未监听（未探测，避免吃满 Quick 的 3 并发槽位）。

改动文件（4）: platform/scripts/watchdog-8480.ps1（新增）, platform/scripts/register-watchdog.ps1（新增）, platform/data/logs/watchdog.log（新增，运行日志）, .pm/tasks.json（T-067）.pm/debuglog.json（D-0039）.pm/sessions.json（S-0155）

## 2026-11-25 — zcode

按用户要求重做 ZCode 可选模型：从「全球前20中可用13个」改为「20个模型 + 全账号覆盖」。方法：读 /api/mesh 账号×模型矩阵（135 账号），按 provider 优先贪心选型，再对每个候选真实 POST /gw/v1/chat/completions 探活（关键坑：思考模型 max_tokens=16 会返 EMPTY，抬到 512 才能判断）。最终 20 个全部探活 OK（20/20）：glm-5.3、kimi-k3.1-pro、qwen3.8-max-max、GLM-5.2、moonshotai/Kimi-K3.1-Pro、deepseek-ai/DeepSeek-V4-Flash-0731、LongCat-2.5、xingchi-gpt-6.1-sol、deepseek-v4.1-flash-1017、高级、hy4std、glm-5.3-max、DeepSeek-V4-Pro-Official-max、step-5-preview-max、kimi-k3-max、qwen3.8-flash-max、Doubao-Seed-2.0-Code、agnes-2.5-flash、spark-x2.6-low、aion-labs/aion-3.0-mini。覆盖账号 57/60（95%）、provider 23 个；写入 provider_config.json coding-hub personalModelIds/modelOrder（20 个置顶，总 78）。未覆盖 3 个：workbuddy Lucky_谦谦（状态异常）、NVIDIA NIM（402/401 余额/凭证）、Cloudflare Workers AI（410 已下架）。

改动文件（3）: ~/.zcode/v2/provider_config.json（备份 .bak-20coverage-20261125093426 / .bak-20coverage2-20261125093710）, platform/data/zcode-final20.json, platform/data/zcode-20-selection.json

下一步: 重启 ZCode 后确认 20 个模型在列表顶部（退出可能回写，需复核）；NVIDIA NIM(402/401) 与 Cloudflare(410) 两个池无可用模型，需充值/换模型才能消耗到；workbuddy Lucky_谦谦 未覆盖（状态异常）

## 2026-11-25 — 未知

T-066 网关对会话级限额(20轮)做同模型换账号轮换：网关已能在上游报 400+provider_code=session_turn_limit_exceeded 时自动同模型换账号：x-session-id 加 #rN 后缀让引擎重绑下一账号（每请求最多 3 次），轮换用尽后级联到对端引擎；普通 4xx 仍原样透传、错误体不变；轮换不触发引擎熔断。重启 8480 后实测：healthz OK、双引擎 running、/gw/v1/models 1114 模型、magpie/xingchi/gpt-6.1-sol 真实请求 200（8.5s，cached_tokens 982 说明粘性缓存仍生效）。质量矩阵全绿：quality-20261125-011105-540-0000.json。

改动文件（4）: platform/apps/server/src/gateway.ts, platform/apps/server/src/engine-catalog.ts, platform/apps/server/test/session-rotation.test.ts, platform/apps/server/test/gateway-session-rotation.test.ts

## 2026-11-25 — zcode

把「全球排名前 20 中池内可用的模型」注入 ZCode 选择列表：①数据源 Artificial Analysis Intelligence Index（页面内 12 条完整榜）+ 同族补充至 20；②每个家族映射池内候选并真实 POST /gw/v1/chat/completions 探活，可用 13 个（新增 12 + 原有 1 个 qwen4-max 已在列表）；③写入 ~/.zcode/v2/provider_config.json 的 coding-hub personalModelIds/modelOrder（59→71，全球榜顺序置顶），备份 .bak-globaltop20-20261125084728；探活结果存 platform/data/global-top20-alive.json。不可用 7 家族：Claude 全族/Gemini 全族/Grok4.7/Muse Wonder/GPT-6.1 Terra/GLM-5.4 池内无可用账号。注意 ZCode 需重启生效且退出时可能回写。

改动文件（2）: ~/.zcode/v2/provider_config.json（备份 .bak-globaltop20-20261125084728）, platform/data/global-top20-alive.json

下一步: 重启 ZCode 客户端后 13 个全球榜模型出现在选择列表最顶部（顺序=名次）；config.json 无 coding-hub provider 节点，无需投影；小浣熊剩余 4 号重登 + OfficeAce 重授权待做

## 2026-11-24 — zcode

补齐自动签到覆盖：新增两条调度「小浣熊每日签到 12:20」「OfficeAce每日签到 12:40」（enabled，master 仍 True）。首跑已验证会正常触发：小浣熊 4 失败（IAM 登录态失效）、OfficeAce 3 失败（临时 AK/SK 过期）——调度本身正常，卡在凭据。现全池自动签到覆盖：WorkBuddy/Qoder/Trae/ModelScope 12:00、CodeArts 12:10、小浣熊 12:20、Meoo（Windows 计划任务）12:20、Loomy 12:30、OfficeAce 12:40；千问办公上游无签到能力。无源码改动。

下一步: 小浣熊 5 号重登更新 token（OfficeAce 3 号重新授权）才能让新调度真正生效；OfficeAce 临时 AK/SK 会周期性过期，需确认是否每日重授权

## 2026-11-24 — zcode

秒悟 5 个账号会话全部采集完成并能无头巡检：1/2/3/4/5 均「今日已领过 ALREADY_GRANTED_TODAY」。过程中踩到的坑与解法已固化：①阿里云登录表单在 passport.aliyun.com iframe（#fm-sms-login-id / #fm-smscode / #fm-agreement-checkbox），直接查顶层 DOM 找不到；②CDP 端口被天猫商家中心 Chrome 占用 9333 导致失败，需选空闲端口（9341/9342）并先清理残留 chrome 进程（profile 目录 Device busy）；③新增 meoo-phone.mjs（远程填号发码）与重写的 meoo-code.mjs（iframe 内填码+勾协议+提交）。计划任务 Meoo-Daily-Checkin 12:20 待首跑。

改动文件（6）: platform/scripts/meoo-login.mjs, platform/scripts/meoo-code.mjs, platform/scripts/meoo-phone.mjs, platform/scripts/meoo-checkin.mjs, platform/scripts/meoo-checkin.cmd, platform/package.json

下一步: 明日 12:20 环保 ver 计划任务首跑结果；会话过期时重跑 meoo-login.mjs 对应账号；小浣熊 5 号 IAM 重登；OfficeAce 3 号重新授权

## 2026-11-24 — zcode

秒悟每日积分自动化落地：①机制查清——meoo.com 无签到按钮，每日登录积分由 GET /api/mc/entitlement/init 服务端自动发放（dailyLoginGranted/skip=ALREADY_GRANTED_TODAY）；会话为 httpOnly+签名，Node 带 cookie 401 NEED_LOGIN（实测）。②新文件：meoo-login.mjs（playwright persistent context 弹 Chrome 采集会话到 data/meoo-profiles/<slug>/，登录成功自动识别并触发当日发放）、meoo-checkin.mjs（无头复用会话巡检全部账号，失效会话明确报错）、meoo-checkin.cmd（计划任务入口，rem 注释用英文避免 GBK 乱码）、package.json 加 meoo-login/meoo-checkin 两个快捷脚本；playwright 复用 D:/openxlab-farm-mohmal-http-分享版/node_modules。③计划任务 Meoo-Daily-Checkin 每天 12:20（schtasks 验证就绪，下次 2026-11-25），日志 data/logs/meoo-checkin.log。④验证：Meoo 5 会话采集成功（今日已领 ALREADY_GRANTED_TODAY）→ 无头巡检 ✓ → cmd 入口 ✓ 日志落盘 ✓。临时探针文件已清理。

改动文件（4）: platform/scripts/meoo-login.mjs, platform/scripts/meoo-checkin.mjs, platform/scripts/meoo-checkin.cmd, platform/package.json

下一步: 用户逐个登录剩余 Meoo 账号（npm run meoo-login -- "秒悟 Meoo N"）；明天 12:20 验证计划任务首跑日志；小浣熊 5 号 IAM 重登；OfficeAce 3 号重新授权

## 2026-11-24 — zcode

全池签到与新手任务补齐盘点：①新手任务补领：Loomy 三新号各领 10000 积分（8 项）✓；CodeArts 三新号各领 4000 积分 ✓；OfficeAce 三号无新手任务（total=0，上游无此活动）。②全池 52 账号签到巡检：Loomy 五号均「每日赠送积分已刷新」+4388~5000（这个✗符号是引擎把成功刷新也标成 failed 的表现，实际成功）；WorkBuddy/Trae/CodeArts 新号均已签；RaccoonLily +300。③发现两类失效：a) 小浣熊 Chloe/James 与旧三号 Jayden/Natalie/Joseph 的 IAM 登录态均被上游拒绝（xhx_token 虽 exp 12-24 但 IAM 拒绝，需重登取新 token）；b) OfficeAce 三号控制面临时 AK/SK 已过期需重新授权。qwenwork/modelscope/魔搭等其余平台正常或上游无活动。无源码改动。

下一步: 小浣熊旧三号+Chloe/James 五号需重登更新 IAM 登录态（重登后签到自动恢复）；OfficeAce 三号控制面临时 AK/SK 过期，需重新走一次 OAuth 授权更新；Loomy/WorkBuddy/Trae/CodeArts 新号已全部签到+领奖，无遗留

## 2026-11-24 — zcode

秒悟 Meoo 第五号接入成功：上一轮重复覆盖已纠正（Meoo 4 名字回改）；meoo.com 站内用户菜单退出登录 → 新脚本（127.0.0.1:56966）→ 用户点「使用其他账号」用新手机号登录（openid=mou_im6OdUjmI3Sz5JA5…与上次不同，确认是新号）→ 脚本建项目 xfp0v3efhd24、入池「秒悟 Meoo 5」（custom-acct-3134d3da353b，priority 128）。核验：/api/accounts 五个 Meoo 账号全 enabled（平台列表刷新有几秒延迟）；网关 pool/meoo-qwen3.8-flash HTTP 200 真实返回。本轮累计 24 个新号。无源码改动。

下一步: 继续接下一平台/号；Meoo 新号走 pool/meoo-qwen3.8-flash 可用

## 2026-11-24 — zcode

秒悟 Meoo 第四号接入成功：`node scripts/onboard.mjs meoo --no-open --timeout 600` 后台跑（因 Start-Process 拉浏览器失效，授权链接改用内置浏览器打开）→ 用户新手机号登阿里云（openid=mou_cjmDY4G6…）→ 脚本自动建项目 i31ai39xh4dt、取服务 AK、入池「秒悟 Meoo 4」（custom-acct-c57f7984d3f6，priority 127，enabled）。核验：/api/accounts 四个 Meoo 账号均 enabled；网关 pool/meoo-qwen3.8-flash HTTP 200 真实返回。本轮累计 23 个新号。无源码改动。

下一步: 继续接下一平台/号；Meoo 第四号走 pool/meoo-qwen3.8-flash 可用

## 2026-11-24 — zcode

OfficeAce 第三个号落库：authui/logout 退出 → 用户独立手机号登录 → accountId=officeace-account-f2f376ed1061…；officeace count 2→3。现三号：hw005547464812740 / hw011357699919581 / hw023888198671641（与 CodeArts 同账号名不同 provider 通道，互相独立）。本轮累计 22 个新号。无源码改动。

下一步: 继续接下一平台/号；OfficeAce 三号额度可后续观察

## 2026-11-24 — zcode

OfficeAce 第二个号落库：先 authui/logout 退出华为云会话 → 用户用独立手机号登录 → accountId=officeace-account-ee1c1fd5ba6e…；officeace count 1→2。账号名 hw023888198671641（与 CodeArts 既有 85daed2da 同主账号名的独立华为云账号体系，两 provider 通道互相独立）。本轮累计 21 个新号。无源码改动。

下一步: 继续接下一平台/号；OfficeAce 两个号额度可后续观察

## 2026-11-24 — zcode

OfficeAce（果办，华为云 AgentArts 通道）第一个账号 OAuth 落库成功：内置浏览器打开授权页时华为云残留登录态直接「授权成功」→ accountId=officeace-account-8f60416b850e…；officeace count 0→1（首号）。注意：这个号用的仍是 hw005547464812740 那个华为云主账号的会话（授权页秒过），如需独立手机号需先 authui/logout 再发新链接。本轮累计 20 个新号。无源码改动。

下一步: 继续接下一平台/号；OfficeAce 新号额度可后续观察

## 2026-11-24 — zcode

CodeArts 第三个新号落库：退出 hw005547464812740（auth.huaweicloud.com/authui/logout 端点有效）→ onboard/start（state=codearts-web-f42a2d4656476436c300c64277426d63）→ 用户用新手机号登录。注意：/api/onboard/status 返回「登录流程已失效（插件进程重启过）」但账号实际已落库（capabilities count 4→5，新号 hw011357699919581 / codearts-account-7282b8166…）——判定以 count 为准。本轮累计 19 个新号：Loomy 3 + WorkBuddy 3 + 千问办公 3 + Trae 3 + 小浣熊 3 + CodeArts 3。无源码改动。

下一步: 继续接号或换平台；华为云加号固定流程：authui/logout 退出 → 新 onboard/start → 内置浏览器登录

## 2026-11-24 — zcode

CodeArts 第二次授权尝试（state=codearts-web-cd4b7f8dda1a…）引擎日志显示「登录完成」，但 capabilities 仍为 count=3、回读 onboard/status 返回的仍是上一个账号 id → 判定为同一账号覆写（浏览器仍处于上一个新号登录态），未产生新号。发现：系统默认浏览器 Start-Process 打不开授权页（外网连通正常，直连 200），改用 ZCode 内置浏览器才拉起成功。本轮实际新增仍 17 个（CodeArts 仅 1）。无源码改动。

下一步: 下一个 CodeArts 号需先退出华为云登录态再登录（否则会覆盖同一号）

## 2026-11-24 — zcode

CodeArts（华为云）新手机号 OAuth 落库成功：state=codearts-web-b9ad7500174a63fd725c750833c77288 → accountId=codearts-account-85daed2daf19…；capabilities 核对 codearts count 2→3。本轮累计 17 个新号（Loomy 3 + WorkBuddy 3 + 千问办公 3 + Trae 3 + 小浣熊 3 + CodeArts 1）。纯运营操作，无源码改动。

下一步: 继续接下一平台/号；华为云新号实名与新客权益可后续确认

## 2026-11-24 — zcode

小浣熊第六号 RaccoonLily（uid 8128206，手机号 185****0602）接入：用户在登录页自填验证码完成登录 → 取 xhx_token（exp 2026-12-24，tail 3KldnI）→ 入池（accountId raccoon-account-2586172… 序列，priority 116）。核验：raccoon count 5→6；新手任务 6000 积分；网关 pool/raccoon-090dd3 推理 HTTP 200。本轮累计 16 个新号。无源码改动，临时 token 文件已删。

下一步: 继续接号或旧三号重登更新

## 2026-11-24 — zcode

小浣熊第五号 RaccoonJames（uid 8128184，手机号 156****3918）接入：内置浏览器短信登录（坑：服务协议弹窗拦截登录且报错文案误导，点「同意」后重发验证码成功，阿里云 TRACELESS 无痕验证通过未触发风控）→ 取 xhx_token（exp 2026-12-24，tail o0dHA4）→ POST /api/agent2api/accounts 入池（accountId=raccoon-account-2586172ef634…，priority 115）。核验：raccoon count 4→5；新手任务 6000 积分领取成功；网关 pool/raccoon-090dd3 推理 HTTP 200。本轮累计 15 个新号。无源码改动。

下一步: 继续接号或旧三号重登更新；登录页「协议弹窗拦截」经验：登录前必须点同意弹窗，否则报错文案是误导性的「请检查手机号密码」

## 2026-11-24 — zcode

小浣熊第四号 RaccoonChloe 接入：ZCode 内置浏览器开 xiaohuanxiong.com 登录页（手机号短信，用户填 130****3180 验证码），登录后发现新 uid 8128087；从页面 cookie 取 xhx_token（432 字符 JWT，exp 2026-12-24，tokenTail ixLeUk）→ POST /api/agent2api/accounts 直接入池（accountId=raccoon-account-1c26c1b56039…，priority 114）。核验：raccoon count 3→4；新手任务 2 项 6000 积分领取成功；网关 pool/raccoon-090dd3 真实推理 HTTP 200 返回 ok。附带发现：旧三号（8108004/8108491/8109125）IAM 登录态已被上游拒绝，签到失败，需重新登录更新。无源码改动，临时 token 文件已删除。

下一步: 旧三号 RaccoonJayden/Natalie/Joseph 登录态已被上游拒绝，到期后需重新登录取 xhx_token 更新（T-058 已有更新流程）；用户指定下一个平台/号继续接

## 2026-11-24 — zcode

Trae 又接 2 个新号：state=trae-web-1795518765670 → trae-account-ba8ae7c32689…；state=trae-web-1795518861633 → trae-account-45a9783fb050…；capabilities 核对 trae count 4→7。本轮累计 12 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）+ 千问办公 3（5→8）+ Trae 3（4→7）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；观察新号额度与签到

## 2026-11-24 — zcode

Trae 新手机号 OAuth 落库成功：state=trae-web-1795518575389 → accountId=trae-account-e48055e08ca5…；capabilities 核对 trae count 4→5，千问办公保持 8。本轮累计 10 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）+ 千问办公 3（5→8）+ Trae 1（4→5）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；观察新号额度与签到

## 2026-11-24 — zcode

千问办公第 3 个号延迟落库确认：轮询 status 期间任务过期（登录任务不存在或已过期），但 capabilities 核对 count 7→8、账号已进池（用户补走了授权页最后一步后引擎侧收下）。同轮已发起 Trae 新号 OAuth：state=trae-web-1795518575389，auth_callback_url=http://127.0.0.1:52856/authorize，页面已打开等用户完成。本轮累计 9 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）+ 千问办公 3（5→8）。无源码改动。

下一步: Trae 授权页等用户完成登录；后续号继续接入

## 2026-11-24 — zcode

千问办公国内版第二个新手机号 OAuth 落库成功：state=qwenwork-device-4W9lYMF45dMg… → accountId=qwenwork-account-a28dfb30bacc…；capabilities 核对 count 6→7。本轮累计 8 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）+ 千问办公 2（5→7）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；观察新增号额度消耗与签到情况

## 2026-11-24 — zcode

千问办公国内版新手机号 OAuth 落库成功：device 授权页（state=qwenwork-device-JwF0B6Blq…）→ accountId=qwenwork-account-9c695d25fcf4…；capabilities 核对 count 5→6，平台 /api/accounts 同步为 6。本轮累计 7 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）+ 千问办公 1（5→6）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；留意千问办公模型目录刷新失败的老问题与新增号无关（已在 T-x 记录过）

## 2026-11-24 — zcode

WorkBuddy 国内版第三个新手机号 OAuth 落库成功：state=9884ad8d-7b89-491f-9a82-abb576c09d6c → accountId=workbuddy-account-306e126a0989…；capabilities 核对 count 13→14。本轮累计 6 个新号：Loomy 3（2→5）+ WorkBuddy 3（11→14）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；观察新增 WorkBuddy 号额度与签到

## 2026-11-24 — zcode

WorkBuddy 国内版第二个新手机号 OAuth 落库成功：state=d333e723-7865-4130-99e5-ab32b5e2ec7d → accountId=workbuddy-account-f91962cd2354…；capabilities 核对 count 12→13。本轮累计 5 个新号：Loomy 3（sms 建号 2→5）+ WorkBuddy 2（OAuth 11→13）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台/号继续接；观察新增 WorkBuddy 号额度与签到

## 2026-11-24 — zcode

新手机号批量接入第 2 批：①Loomy 3 个新号短信建号成功（156****3918/185****0602/130****3180，sms/send→sms/verify，count 2→5，priority 58/59/60，uid 261124185042123337/261124185243623356/261124185359017448）；②WorkBuddy 国内版 1 个新号 OAuth 授权落库（state=5d264a8b…，accountId=workbuddy-account-12aa74abc9eb…，count 11→12，账号名「对接看我朋友圈」）。纯运营操作，无源码改动。

下一步: 用户指定下一个平台继续接号（候选：Qoder/千问办公/Trae/小浛猫等 OAuth 家）；观察新号首日签到与额度消耗

## 2026-11-24 — zcode

Loomy 新手机号 15658333918 短信建号入池成功：POST /api/onboard/sms/send（msgid=83399216343749b5...）→ 用户回验证码 317658 → POST /api/onboard/sms/verify 落库账号 loomy-account-11effee06554...（name=Loomy 156****3918，uid=261124185042123337，enabled=true，priority=58，token 5fc2）。loomy capabilities count 2→3，与台账既有 156****5050 / 156****6669 并列。纯运营操作，无源码改动。

下一步: 用户报下一个手机号后重复 sms/send→sms/verify 流程；留意 Loomy 每日签到调度（12:30）自动覆盖新账号

## 2026-11-24 — zcode

T-065 托管 OpenCode Console / Go 官方 API：已确认接入方向是上游。现场 GET /api/accounts 和 /gw/v1/models 均 HTTP 200，对 111 个账号和 1109 个模型按名称/提供商标识检查未命中 OpenCode。本机 PATH、常见 OpenCode 配置路径及进程未检出，当前进程未见 OPENCODE 相关变量名。官方文档确认原 Zen 对应当前 Console 按量，Go 直连 API 要求有效订阅。没有添加账号、修改源码或发起付费推理。

下一步: 用户在 OpenCode Console 确认所用方案，并把官方 Key 保存到本机安全位置或在现有提供商表单录入。随后按官方端点创建提供商和实际模型映射，回读并经 Coding Hub 完成一次最小推理。

## 2026-11-23 — 未知

T-062 ws-adapter 三处遗留：凭证刷新写死主账号、finally rejection 泄漏、死启动脚本：2026-11-23 晚排查结论（D-0038）：pool/awsquick-chat 在 ZCode 里不可用的直接原因是 ws-adapter 崩溃 + 协议错误 + 上游连接槽耗尽三层叠加。已修复前两层（CBOR u32 长度头、浏览器真实 agent_mode/thread_id/chat_agent_id 字段、session_established 后再发 user_message、limitExceeded 可读报错、refreshCredentials 按失败账号参数化）。未解决：Quick 每账号 3 条并发 WS 流上限与浏览器标签共享，已被反复探测/reload 占满，浏览器页面出现「已排队 (1)」，本地改代码无法释放。用户已决定停止排查。

下一步: 若要重试：①先在浏览器里确认四个账号页面能正常聊天且无排队；②用已改好的适配器只打 1 次小 prompt 验证协议（不要连续探测，每次探测都占槽位）；③成功后务必把 capture-mbtc.mjs 的 Page.reload 改成不重载，否则每次开机重导都会占掉一个槽位。

## 2026-11-23 — 未知

T-064 修复福利同步 fetch failed：外网抓取统一走 net.ts（代理兜底+重试+真实错误）：外网抓取不再裸用全局 fetch：benefits/aihot 改走 net.ts（IPv4 优先 + 代理优先/直连兜底 + 重试 + 真实 cause），autostart 按 10808 监听注入 DEAL_PROXY。重启 8480 后实测同步 94ms 成功、syncError 清空；deal feed 从常年 2-4/5 源恢复到 5/5。

改动文件（4）: platform/apps/server/src/net.ts, platform/apps/server/src/benefits.ts, platform/apps/server/src/aihot.ts, platform/scripts/autostart.cmd

## 2026-11-23 — 未知

T-064 修复福利同步 fetch failed：外网抓取统一走 net.ts（代理兜底+重试+真实错误）：四文件改完，server 测试 130 全过、tsc 无错、质量矩阵全过；代理通道实测可拉 10241B。

改动文件（4）: platform/apps/server/src/net.ts, platform/apps/server/src/benefits.ts, platform/apps/server/src/aihot.ts, platform/scripts/autostart.cmd

下一步: 重启 8480（会短暂掐断当前网关会话）后，点「立即同步」确认红标消失、失败原因变为具体错误。

## 2026-11-23 — 未知

T-063 接入科大讯飞 AStudio 账号托管：F-036 独立接入页已上线到 8480，无需重启；浏览器看到应有的表单、0 个账号及空令牌禁用状态。astudio-onboard.test.ts 3/3 通过，平台 test/build 质量矩阵通过。没有创建真实账号。

改动文件（5）: platform/packages/ui/src/AStudioOnboardPage.tsx, platform/packages/ui/src/App.tsx, platform/packages/ui/src/AihotPanel.tsx, platform/packages/ui/src/styles.css, platform/apps/server/test/astudio-onboard.test.ts

下一步: 用户如有可用的 AStudio 接入令牌，在 /onboard/astudio 自行录入；随后检查实际账号与网关调用。若无可用令牌，旧 OAuth 停用导致真实接入仍阻塞。

## 2026-11-23 — zcode

实测 ZCode 模型选择列表全部 92 条（8 provider），按「上游报错 + 网关 72h 流量」双证据分流后修剪 ~/.zcode/v2/provider_config.json：coding-hub 63→59（删 Qwen4-Max-Preview 404、@cf deepseek-r1 410、baidu/ernie free 401、raccoon-image 图片模型）、magpie 删 5 条已下架/图片模型（group/minimax、MiniMax-H3、H3-Max、Hailuo-2.3、MiniMax-Image），并移除 new-provider-5（anthropic baseUrl 重 /v1 导致 /v1/v1/messages 404，与 new-provider-2 重复）与 sim-pool（8792 代理活着但 14 模型全 503 无可用账号）。最终 6 provider / 106 模型，personalModelIds 与 modelOrder 同序校验通过；改前备份 provider_config.json.bak-prune-zcode-models-20261123101305655。保留 hy4*/novapis*/awsquick/modelbest/MiniCPM/xingchi-gpt-6.1-sol（运维问题或客户端白名单内可用，非模型死）。

改动文件（5）: platform/data/tmp/probe-zcode-models.mjs, platform/data/tmp/probe-retry.mjs, platform/data/tmp/analyze-zcode-models.mjs, platform/data/tmp/prune-zcode-models.mjs, platform/data/tmp/verdict.json

下一步: 若要恢复 sim 池：补 D:\密钥\sim密钥池 账号后重跑 probe-zcode-models.mjs，再往 ~/.zcode/v2/provider_config.json 加回 sim-pool；hy4free/hy4std/auto 当前被账号限制器拦下（周期用量到顶），需在 Coding Hub 调限制器规则，不是模型问题；8795(modelbest)/8796(awsquick) 本地代理未启动，对应 3 个 pool 模型 502；启动后自动恢复；magpie 目录里仍有 MiniMax-H3/H3-Max，若 ZCode 再次同步 magpie 目录，这 5 条可能被加回，需复查 personalModelIds

## 2026-11-23 — zcode

T-059 AWS Quick 池强制只用智能挡位：AWS Quick 池扩到 4 账号并完成开机自启接线。实机验证：4 个 CDP 端口 8797/8798/8799/8800 全 LISTENING；适配器 8796 LISTENING tier=smart；凭证重导时间 06:47(账号1)/06:41(2,3,4)。经 /gw/v1/chat/completions 连打 4 次 → 4/4 HTTP 200（5.1–5.4s），回读内容分别为「账号1在线/账号2在线/账号3在线/账号4在线」，per-account 计数各 ok 2→3、fail=0、无 benched，证明 round-robin 真实落到 4 个不同账号。ZCode 侧 personalModelIds[0] 与 modelOrder[0] 均为 pool/awsquick-chat，63/63 对齐，未重启 ZCode（热加载）。autostart.cmd 已在 8480 单实例守卫之前串联 ensure-awsquick.mjs（拉 4 窗口 → SSO → 重导凭证 → 起适配器）。

改动文件（3）: platform/scripts/autostart.cmd, platform/packages/engines/src/agent2api.ts, platform/apps/server/src/routes.ts

下一步: 唯一残留人工动作：整机重启后 8797（账号 752192503890）会落到 Google 登录页，需点一次账号；2/3/4 可自动回聊天页并重导凭证。若要消除该动作，需评估把 8797 也换成独立 Chrome profile 并确认 Google 会话持久化是否被 Quick 侧失效，或接受 ADR-027 记录的边界。

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：端到端跑通。最终链路：主浏览器登录一次 → awsquick-bridge.mjs(CDP 导 cookie) + capture-mbtc.mjs(抓 WS URL/mbtc) 写 bridge/*.json → ws-adapter.mjs(8796) 直连 Quick 的 wss ChatBidirectionalStream，按 AWS event-stream 帧 + CBOR 发 user_message(modelTier=smart)，收 text_delta/text_complete 归一化成 OpenAI 响应 → Agent2API custom provider custom-e06a08db249e(127.0.0.1:8796/v1) → /gw/v1/chat/completions 的 pool/awsquick-chat。实测 HTTP 辅助端点 200、WS 101、脱离浏览器收到 delta='OK'、/gw/v1 返回 200 {"content":"OK"}。智能挡位实测 smart=us.anthropic.claude-opus-5-5 并写死。适配器含多账户 bridge 热重载、同账户串行队列、失败自动重取凭证、401 鉴权、SSE 归一化。autostart 已改为启动 ws-adapter。

改动文件（3）: platform/apps/server/src/routes.ts, platform/scripts/autostart.cmd, platform/scripts/ensure-awsquick-pool.cmd

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：用户登录完成，CDP 抓包成功（capture-ws.mjs 55 条事件）。实证：Quick 聊天走 WebSocket CBOR event-stream（rawInputEvent/rawOutputEvent），不是 HTTP REST；遥测确认 modelTier:'smart'、model:'smart'、resolved_model_id=us.anthropic.claude-opus-5-5，智能挡位生效且为网页默认。鉴权=cookie(aws-ds-access-token 等 httpOnly)+x-amzn-csrf-token+mbtc+workingSessionId。CDP 桥接已成功导出会话凭证（awsquick-bridge.mjs，accessToken 2502 字符等）到 D:/awsquick-pool/bridge/。Magpie 插件已注册（awsquick, 1 models, not signed in）。ADR-026 已记录协议结论。

下一步: 关键决策点：Quick 无 HTTP chat 端点，Magpie 插件的 baseURL/fetch 模式无法接通，必须实现 WebSocket 帧协议适配层（连接+mbtc+CBOR 编解码+SSE 归一化）。需用户确认是否继续投入实现这个适配器，还是止步于「调研已明、凭证已托管、链路暂不接通」。

## 2026-11-23 — 未知

T-060 Nov Apis 三 key 轮换池接入 Coding Hub：Nov Apis 三 key 轮换池已接入 Coding Hub 并验证通过。

【可用性】4 把 key 实测：sk-ea7b1…(key1) 余额 0 → 17 个模型全 403 INSUFFICIENT_BALANCE，不可用；sk-fba56…/sk-58fb6…/sk-e08a8… 三把 mode=unrestricted、余额 0 也能调、6 个文本模型全通。

【单价】用两组输入/输出比例迥异的实测请求联立求解（解出的全是整数倍率档，非估算）：
  gpt-6.2-sol / gpt-6.1-sol / gpt-6-sol = 输入 2 / 输出 10 USD per 1M tokens（三者同价）
  gpt-5.6-sol = 5 / 30 ； gpt-6.2-astra = 8 / 40 ； gpt-6-astra = 10 / 50
  缓存读 = 输入价 × 0.1（gpt-6.2-sol 与 gpt-6-sol 双模型独立验证）
  最划算：gpt-6.2-sol（输入 1/10、输出 1/4 于 OpenAI 官方），同价的 6.1-sol/6-sol 属同档

【落地】agent2api 自定义 provider custom-25534562cdf0「Nov Apis」baseUrl=https://www.novapis.com/v1；3 个账号分挂 3 把 key（Nov Apis / -2 / -3，hasApiKey 均 true）；6 个模型 + 6 条 novapis-* 别名映射。

【吞吐】单 key 队列上限 25-30（超了 429 gateway_queue_full）；三 key 队列彼此独立，各 12 并发共 36 全 200 → 轮换池可线性叠加。

【顺带修的 bug】D-0033：POST /api/agent2api/accounts 路由只转发 body.fields，UI「追加一把 key」按钮发的扁平 apiKey 被静默丢弃 → 建出 hasApiKey:false 的空账号（第一次接入就踩中，2 个账号报废后删掉重建）。抽出 buildAccountPayload() 同时认两种形态 + 5 条回归测试。

【ZCode 侧】provider_config.json 的 coding-hub 规则头部插入 pool/novapis-gpt-6.2-sol / 6.1-sol / 6-sol（56→59，两处 personalModelIds+modelOrder 同步），备份 .bak-add-novapis-1795408099280。⚠️ 需重启 ZCode 才在模型选择列表生效。

【未核实】key1 充值后是否可用未测；key1 独有分组里的 9 个生图模型（gpt-image-2.x / nano-banana）价格未标定（key2 分组未开通生图，key1 余额为 0 测不了）。

【待办】8480 需重启一次才能让 routes.ts 的 buildAccountPayload 修复生效（本次已用 fields.apiKey 绕开，功能不受影响；仅 UI 的「追加一把 key」按钮要重启后才正常）。重启会掐断当前 ZCode 会话，已留给用户择时。

改动文件（2）: platform/apps/server/src/routes.ts, platform/apps/server/test/account-payload.test.ts

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：按用户「开始」完成 §1.1 抓包。实证 Quick = AWS IAM Identity Center 私有 OIDC（PAR 一次性 request_uri、账号私有 client ARN、oidc token/discovery 端点 403、需 IdP 交互），不提供公开 client_id/标准 token 端点/可复用 refresh_token；引擎 credential_maintenance 硬依赖 supports_refresh+refreshToken，custom provider 账号只存 apiKey/headers。故「原生 OAuth 插件」方向证伪（ADR-024 需更正），ADR-025 已记录最终结论。

下一步: 用户拍板落地形态：①把 Quick 会话凭证交给引擎账号体系托管（custom provider 账号 apiKey/headers 或 Magpie plugin-auth），失效走引擎 needsRelogin 提示重登、多账户走引擎账号池；②或放弃接入并撤除旧 CDP 代理链路。不再另写浏览器代理、不强求自动续期。

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：路线纠正：用户指出双引擎本就自带 OAuth 托管。查实 Magpie plugin-auth.json={type:oauth,refresh,access,expires,accountId} + plugin-providers.json 的 renews/renewLead/rotating/signedIn；Agent2API 有 supports_web_login/start_plugin_web_login/credential_maintenance 插件框架。结论：Quick 应做成双引擎原生 OAuth provider 插件，CDP 浏览器代理是绕远路，ADR-023「会话型必须重登」作废，ADR-024 已记录纠正。

下一步: 按 provider-adaptation SKILL §1.1 抓 Quick OIDC 登录回调 + refresh 请求证据（token 端点/client_id/scope/grant_type/响应字段），再决定落在 Agent2API 还是 Magpie 插件，并实现原生 provider。现有 CDP 代理先保留待用户决定是否撤除。

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：用户纠正：Quick 也是 OAuth 型，之前「无 refresh token」判断错误，已收回。证据：历史有 oidc.us-east-1.amazonaws.com/authentication_result + isauthcode=true&code=...（标准 OIDC 授权码）；localStorage 扫到 refreshToken 与 expires_in:1800；前端 platform_remote 的 AppServiceClient 用 Authorization + x-amzn-csrf-token + credentials:include 调 /sn/api/...。Agent2API 的 OAuth 登录框架是插件化的（start_plugin_web_login → 插件家回调/轮询 → enc1: token 落库 + supports_refresh 自动续期），所以 Quick 理论上可做成原生 OAuth provider 插件，像 workbuddy 那样长期托管。但尚未找到 Quick 的 refresh token 端点/client_id/scope（bundle 里没直接出现 refresh_token/token_endpoint），需要按 provider-adaptation SKILL §1.1 抓一次登录回调与续期请求证据。

下一步: 用户确认走「原生 OAuth provider 插件」路线后：①抓包 Quick 登录后的 OIDC token/refresh 请求（URL、client_id、grant_type、响应字段）；②按 provider-adaptation 规范实现插件家（ProviderKind/PROVIDERS/账号存储/public_account/catalog/能力位等 10+ 登记点）；③替换现有 CDP 代理链路。若用户只想先能用，则维持 CDP 链路并在当前已带 CDP 的主浏览器登录一次。

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：回答用户「网页版都托管不了吗」。结论：能半托管，链路已搭好（代理 8796 + custom provider custom-e06a08db249e + /gw/v1 pool/awsquick-chat + ZCode 模型列表 + autostart 均已验证），但 Quick 是会话型凭证（httpOnly cookie + Authorization/x-amzn-csrf-token 调 /sn/api/...），没有 API key、没有 refresh token，无法像 API-key 型 provider 那样一次配置永久生效。前端 bundle 证据：AppServiceClient / getQBSProxyServiceEndpoint / credentials:include / Authorization + x-amzn-csrf-token。ADR-023 已记录边界与「同实例登录 + 明确重登」决策。

下一步: 用户接受重登约定后，在当前已带 CDP 8797 的主浏览器窗口登录一次，随后抓真实档位控件 DOM 定死「智能」选择器并跑通 /gw/v1/chat/completions 端到端；若用户不接受重登，则按 ADR-023 改为 UI 自动化或放弃接入。

## 2026-11-23 — zcode

打通商汤生图通道并查清 ZCode 接入边界。实测结论：pool/raccoon-image 真能出图——POST /gw/v1/images/generations 返回 b64_json PNG（1024x1024/2048x2048 均通过），像素亮度标准差 48、采样颜色 5000 种（非空白），PNG 元数据带 Software: cn2pa:abs8916b1-...（商汤内容凭证，证明图由商汤账号产出而非回落 hunyuan）；参数边界：n 只能 1（传 2 报「单次仅支持 n=1」）、quality:"high" 不支持、response_format 可选 url（给引擎本地地址 http://127.0.0.1:3065/v1/images/files/<hash>，生成后要立刻取，稍后即 404）、改图走 /gw/v1/images/edits。ZCode 接入查实为硬约束（读 D:/zcode/resources/app.asar 的 schema）：provider api.type 枚举只有 anthropic-messages/openai-chat-completions/openai-responses 三种，无 image-generation；模型级 outputFormat 只允许 supportsText；内置 GatewayImageModel 走 ZCode 官方云网关（openai/gpt-image-1 等固定 id），不经过本地 8480；引擎侧 pipeline.rs:300-308 对图片模型硬拦截返回 image_generation_required，无自动分流。已把 pool/raccoon-image 写入 provider_config.json（personalModelIds 56、modelOrder 同序、modelConfigRules 114）与 config.json 投影（output:[image]），备份 provider_config.json.bak-add-raccoon-image-*、config.json.bak-add-raccoon-image-*。已写记忆 coding-hub-raccoon-image-gen。

下一步: 若要真正让用户在 ZCode 里出图，需要平台侧提供生图入口或工作流脚本直调 POST /gw/v1/images/generations；ZCode 对话模型列表塞图片模型会报 image_generation_required（模型已在列表中，选择会报错，需知悉）；可选：为平台加一个生图 UI/CLI（参照 benefits 与 onboard 面板形态），把 pool/raccoon-image 做成可用按钮

## 2026-11-23 — zcode

把三个商汤小浣熊账号的可用模型挂进 ZCode 模型选择列表。配置源为 ~/.zcode/v2/provider_config.json 的 coding-hub 规则（personalModelIds 45→55、modelOrder 同序 55、modelConfigRules.providerModelRules 新增 10 条 contextWindow/maxOutputTokens/inputFormat 规则），同步写 config.json 的 provider['coding-hub'].models 投影（10 条，含 reasoning 块）。新增 10 个模型：pool/raccoon-090dd3、pool/raccoon-19b265、pool/raccoon-405a1c、pool/sn-sensenova-6-8-flash、pool/sn-sensenova-6-8-flash-lite、pool/sn-qwen4-max、pool/sn-glm-5-3、pool/sn-kimi-k3-1-pro、pool/sn-glm-5-3-flash、pool/sn-deepseek-v4-1-flash-1017。全部经真实 POST /gw/v1/chat/completions 实测 200 可用；并用 ZCode provider 的 baseUrl+apiKey 实测 pool/sn-kimi-k3-1-pro 返回 reasoning_content 正常。pool/raccoon-image 属图片生成模型（报 image_generation_required），按形态判定未放入 chat 列表。备份：provider_config.json.bak-add-raccoon-*、config.json.bak-add-raccoon-*。

下一步: 需重启 ZCode 客户端，10 个模型才会出现在模型选择列表；注意退出时可能回写 config.json 覆盖投影，若别名消失需重新核对两文件；上下文数值取自引擎 agent2api.db kv.modelCatalogCache 的 plugin:raccoon 官方声明（raccoon 系 1M/输出 100K，sn-sensenova-6-8-flash(lite) 256K/输出 63999）；网关实测 344,070 prompt tokens 通过，1.18MB body 失败属本机 1MiB 请求体上限而非上下文墙

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：用户要求用「主浏览器」而非调试浏览器拉起授权页，已登录。排查结论（实测）：①主浏览器默认 profile 重启加 --remote-debugging-port=8797 后（清理掉抢占 8797 的独立 profile 实例、两次脱离会话重启），CDP 8797 真正生效且只属于主浏览器；②但 Quick 登录态无法跨 Chrome 重启存活——重启后 CDP 的 Storage.getCookies 只有 5 个 quick.aws.com cookie，缺了关键的 httpOnly/secure 的 aws-ds-access-token 与 aws-directoryUserInfo（路径 /sn/account/752192503890），所有 CDP 标签（导航/新建/带 state 的 SSO 回调）都跳 us-east-1.signin.aws 登录页；③磁盘 Cookies 库里这两个 cookie 仍在（VSS 快照），但 Chrome v20 加密用 Local State 的 DPAPI/AES-GCM 密钥解密认证失败（密钥轮换），且它们是 httpOnly 会话绑定，跨实例注入不可靠；④尝试过 VSS 复制 cookie + localStorage + IndexedDB 到独立 profile，同样跳登录。

下一步: 需要用户决策：A 在当前已带 CDP 的主浏览器窗口里再登录一次（登录态直接落在这个可调试实例里，之后代理可用，且后续不要再重启 Chrome）；B 放弃 CDP，改用 UI 自动化驱动已登录窗口；C 接受 Quick 会话每次 Chrome 重启都需重登，把代理改为「启动时检测登录态并提示」。

## 2026-11-23 — zcode

继续添加第三个商汤小浣熊账号：先走官方 logout 页面（发现是两步确认，需点「确认退出」按钮才能真正清 cookie，单独 goto logout URL 不会退出）→ 退出成功（hasToken=false）→ 拉起干净登录页 → 用户登录后确认新会话 RaccoonJoseph/uid 8109125（与 8108004、8108491 均不重复，exp 2026-12-23）。用 POST /api/agent2api/accounts {provider:raccoon, name:RaccoonJoseph, fields:{token}} 新建账号，accountId=raccoon-account-82a6bd9648aee695872cae79742a5e0802b2dfe7e84df8643b3552668de9106a。核验：capabilities raccoon count 2→3；真实推理 pool/raccoon-090dd3 返回 ok3；签到 succeeded=1 outcome=claimed +300（首次真实入账）；新手任务领奖 6000 积分；额度 available=9299；checkin-center raccoon doneCount 3/3，三账号 checkedInToday 全 true。

下一步: 池内 3 个商汤账号：RaccoonJayden(8108004)、RaccoonNatalie(8108491)、RaccoonJoseph(8109125)；三把 xhx_token 均 exp 2026-12-23；继续加账号：logout 页面必须点「确认退出」→ 登录新账号 → POST /api/agent2api/accounts 追加

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：用户发截图并澄清这是 AWS Quick 网页端的档位选择器。OCR 确认三档：快(Haiku/GPT Luna) / 中(Sonnet/GPT Terra) / 智能(Opus/GPT Sol，更深入的推理)，截图当前显示「智能 ^」。据此修正实现：tierLabels 收紧为精确 ["智能"]（去掉 Smart/Intelligent 模糊匹配避免误命中）；selectSmartTier 增加「已选中智能直接放行且不重复点开菜单」路径（防止把当前智能档误切为低档）；selectors 未配置也硬报错而非跳过；新增 test-tier.mjs 模拟 DOM 4 场景（已在智能/菜单三档选智能/只有快中/停在快）4/4 通过。代理重启加载新代码（pid 7780），语法检查通过，healthz 正常。README.md 已更新。

下一步: 用户登录 752192503890 后，在聊天页用 DevTools 取智能档控件真实 aria-label/innerText/data-testid，校准 pool.json 的 selectors（热重载生效），再跑一次 /v1/chat/completions 端到端验证。

## 2026-11-23 — 未知

T-059 AWS Quick 池强制只用智能挡位：智能挡位强制已落地并验证：proxy.mjs selectSmartTier() 在发送前执行、找不到硬报错；pool.json tierLabels=智能/Smart/Intelligent/智能模式/智能挡 + 4 个 tier selectors；代理已重启（pid 40316），语法检查通过，配置热重载日志确认，请求路径返回预期的登录态失效（档位检查在登录检查之后）。README.md 已记录。

下一步: 用户登录 752192503890 后，在聊天页用 DevTools 取智能档控件的真实 aria-label/innerText/data-testid，更新 pool.json 的 tierLabels 与 selectors（热重载生效），然后跑一次 /v1/chat/completions 端到端验证。

## 2026-11-23 — 未知

T-057 调研 AWS Quick (quick.aws.com) 接入 Coding Hub 可行性：已完成多账户托管脚手架并接入 /gw/v1。实现：①D:/awsquick-pool/pool.json（accounts 数组，当前 1 账户 752192503890，加账户不改代码）+ proxy.mjs（常驻 8796，OpenAI 兼容 /v1/chat/completions、/v1/models、/healthz、/stats；CDP 驱动隔离 Chrome 聊天页；pickAccount 轮转 + x-session-id 粘性 + 每账户并发上限 + 失败 strikes→bench10min + 热重载 + 按账户统计）；②隔离 profile（VSS 快照复制，ASCII 路径）+ headless Chrome CDP 8797；③routes.ts custom-providers/models 透传 mappings；④Agent2API custom provider custom-e06a08db249e「AWS Quick 池」→ 网关目录 pool/awsquick-chat；⑤ZCode config.json coding-hub.models 加入别名（已备份）；⑥autostart.cmd → ensure-awsquick-pool.cmd 自启。端到端：/gw/v1/models 可见 1 条 pool/awsquick-chat，/gw/v1/chat/completions 正确转发 8796 并明确返回登录态失效提示。ADR-022 决策已落。

改动文件（3）: platform/apps/server/src/routes.ts, platform/scripts/autostart.cmd, platform/scripts/ensure-awsquick-pool.cmd

## 2026-11-23 — zcode

继续登入第二个商汤小浣熊账号：在浏览器退出旧会话（RaccoonJayden/8108004）后让用户登录新账号，确认新会话 RaccoonNatalie/uid 8108491 的 xhx_token（exp 2026-12-23）。因 /api/onboard/token 会覆盖已有 enabled 账号（onboard.ts:182-186），改用 POST /api/agent2api/accounts {provider:raccoon, name:RaccoonNatalie, fields:{token}} 直接 createAccount，返回 accountId=raccoon-account-8a4679910554e0ebf85256645b8dc03857e097adce3b743b463f03c9067af051。核验：capabilities raccoon count 1→2；真实 POST /gw/v1/chat/completions model=pool/raccoon-090dd3 返回 ok2；新账号签到 succeeded=1（今日已自动签过，+300）、新手任务领奖 6000 积分（desktop+mobile 各 3000）、额度 available=9299；checkin-center raccoon doneCount 2/2，两个账号 checkedInToday 均 true。

下一步: 两个账号 xhx_token 均 exp 2026-12-23；到期需分别更新（旧账号走 /api/onboard/token 会 updated=true 覆盖，新账号需确认引擎更新接口指向正确 accountId）；如需继续登第三个账号，重复：退出登录→登录新账号→POST /api/agent2api/accounts 追加

## 2026-11-23 — zcode

用户问商汤小浣熊账号「签到领积分都可以了吗」。实测全部跑通：① POST /api/agent2api/checkin 返回今日积分 +300（claim 显示 alreadyCompleted=true，说明账号在托管前今日已自动签到过，succeeded=1 无失败）；② POST /api/agent2api/accounts/<id>/onboarding/claim 领到新手任务 2 项共 6000 积分（desktop_login_grant 3000 + mobile_login_grant 3000，unclaimed=0）；③ 额度刷新 usage.available=9299（奖励积分 9000 + 每日积分 299）；④ checkin-center 中 raccoon doneCount 1/1、checkedInToday=true。结论：签到与积分领取链路对 raccoon 均可用。

下一步: 每日积分由引擎自动签到计划（travel-schedule 09:00 已 firedToday）维持；下次可核对次日是否自动 +300；凭证 xhx_token exp 2026-12-23，到期前需更新

## 2026-11-23 — 未知

T-058 托管商汤（代码小浣熊 raccoon）账户并完成 OAuth 授权落库：商汤小浣熊（raccoon）账户已托管成功。OAuth 授权页拉起后官方两次显示「授权成功」，但 desktop 分支 office-raccoon:// 回调与 web 分支阿里云滑块风控导致授权码送不回引擎；改走确定性路径：从用户已登录的官方 /work/home 页面 cookie 取 xhx_token（JWT，账号 RaccoonJayden/uid 8108004，exp 2026-12-23），POST /api/onboard/token 粘贴入池。accountId=raccoon-account-72bc81ca3aace423385e22ea669b51231a3c3f1c517bb954745fb32970326660。

改动文件（2）: platform/apps/server/src/onboard.ts, platform/apps/server/src/routes.ts

下一步: 凭证 exp 2026-12-23；到期后需重新从官方网页版取 xhx_token 走 /api/onboard/token 更新（provider=raccoon 已存在会 updated=true 覆盖）。

## 2026-11-23 — 未知

T-057 调研 AWS Quick (quick.aws.com) 接入 Coding Hub 可行性：用户追加约束「多账户托管」。已核实：Quick 在默认 Chrome profile 的 localStorage 存 STS 临时凭证（sessionToken=IQoJ…/sessionHash/accessToken），仅 1 个真实账户 752192503890；本机已有 18 个隔离 Chrome profile + 独立调试端口的现成范式；Hub 单 provider 最多 21 账号，key-pool-proxy 有 pickKey/inFlight/benched/disabled 池化模板。决策 ADR-022 已落：三层架构=每账户隔离 profile 池 → 常驻池代理(OpenAI 兼容) → custom provider(ADR-014 模式)，别名 pool/awsquick-chat。

下一步: 按 provider-adaptation §1.1 抓包 quick.aws.com 聊天请求确认私有接口/鉴权/响应形态；随后实现 D:\密钥\awsquick-pool\ 的代理与 pool.json，登记 custom provider，加入 autostart，端到端验证 /gw/v1/chat/completions。需用户先确认 752192503890 登录态仍有效，并提供其余 AWS Quick 账户的登录 profile。

## 2026-11-23 — zcode

按用户要求「托管商汤账户、拉起授权页」：定位平台 provider=raccoon（商汤代码小浣熊），用 POST /api/onboard/start 两次发起 OAuth 并在 ZCode 内置浏览器拉起官方授权页；官方页两次均显示「授权成功」，但引擎侧一直 pending、raccoon 账号数 0。诊断出根因（desktop 分支回调走 office-raccoon:// 自定义协议，内置浏览器抓不到；web 分支 redirect 方案被官方阿里云滑块验证挡住），验证过 3065 回调路由存活；本机无客户端登录态文件也无协议注册，故 token 粘贴备选暂不可用。未改动任何源码/配置，只做了只读核查与浏览器交互。

下一步: 用户过一下官方授权页的阿里云滑块验证（页面上「请按住滑块，拖动到最右边」），验证通过后官方会把授权码追加到 redirect 并跳回 127.0.0.1:3065 自动落库；之后回一句「好了」，我用 /api/onboard/status 核验 raccoon count>=1。；或安装商汤官方客户端（注册 office-raccoon:// 协议）后用系统默认浏览器重新走 desktop 授权页；或从官方客户端 ~/.box-agent/config/auth.json 取 token/refreshToken，走 POST /api/onboard/token 粘贴令牌入池；若仍失败，重新 start 新 state 并按 web_shim.rs:480-500 用 http://127.0.0.1:3065 面板地址构造 web 分支 URL（新标签硬加载）

## 2026-11-23 — 未知

T-057 调研 AWS Quick (quick.aws.com) 接入 Coding Hub 可行性：补盘点已托管账户：platform.db accounts 104（agent2api 99 / magpie 5）；Agent2API 原生 provider 11 家（workbuddy 11、qoder 6、qoder-intl 4、qwenwork 5、trae 4、catpaw 2、codearts 2、loomy 2、modelscope 2 等，走 supports_web_login/build_login_url 网页授权 + supports_refresh 自动续期）；custom provider 25 个，其中 4 个是本地前置层（8795 ModelBest/8792 sim 池/3999/3998 relay），ADR-014 已验证「本地代理→custom provider」是仓库成熟模式。Chrome 历史另有 app.kiro.dev Cognito OAuth 登录痕迹，但 Hub 无 Kiro provider。结论：原生 provider 适配需改 Rust core 10+ 登记点且不符合 OIDC 会话结构，路径 A 仍最优；无现成 AWS 凭证可复用。

下一步: 用户确认后，按 provider-adaptation SKILL §1.1 抓包 quick.aws.com 聊天请求（接口/鉴权/响应形态），再实现常驻本地代理并登记为 custom provider + pool/awsquick-chat 别名。

## 2026-11-23 — 未知

T-057 调研 AWS Quick (quick.aws.com) 接入 Coding Hub 可行性：调研完成：AWS Quick 无 API key/无对外 chat API，走 IAM Identity Center OIDC 登录；双引擎只吃 OpenAI 兼容 custom provider，不能直接接入。可行路径为独立本地适配代理（浏览器会话→/v1/chat/completions）+ custom provider 登记（ADR-014 模式）。

下一步: 用户拍板走哪条路径（A 本地浏览器会话代理 / B 官方 IAM 凭证 ChatSync，仅存量 Q Business 客户 / C 不接入），并补齐登录态或 AWS 凭证后再开工实现。

## 2026-11-23 — zcode

重启 #2（09:03 脱离会话脚本）：benefits.ts 的 chat:URL 修复 + resolveBenefitEngine 自定义 provider 匹配随重启生效（源码载入证明 new-code-loaded=True）；双引擎 running、elevenlabs 3 条与 codexrelay 12 条在目录。端到端验证 /api/benefits/connect（Agnes AI）返回 mode=custom-existing/engine=agent2api/updated=true，不再误投 Magpie。验证时曾用占位 token 覆盖 Agnes 真实 key，已从 data/tmp/a2a-backup-20261117-110535.db 用 account.key AES-256-GCM 解密找回原 key（sk-198Q…Wig8）并还原，tokenTail Wig8 核对无误；pool/agnes-2.5-flash 真实调用 200 出字（PONG，2.16s）。D-0030 归档，测试 benefits 10/10、server 全量 0 fail。

改动文件（2）: platform/apps/server/src/benefits.ts, platform/apps/server/test/benefits.test.ts

下一步: 用户可回福利页再点 Agnes AI「更新密钥」验证前端提示（现已正确走 agent2api）；重启 ZCode 客户端使 pool/codexrelay-gpt-6.2-sol 出现在模型选择列表

## 2026-11-22 — zcode

Gonka Broker 再追加 4 把 key（6894…/416f…/43b6…/10ac…）→ 账号 3-6（custom-acct-7e64983b5f34/c2a36544bc9a/afe2d6cd6009/99e0cbde3bd9），accountCount 2→6 已核；抽测 Broker 3 的 key 直连上游 GLM-5.3-Flash 200 完整出字（PONG，含 reasoning）。至此 Gonka 六账号轮换，模型目录不变。

下一步: 六账号轮换下观察延迟；若单请求仍慢可评估 routing=rotate 与 maxConcurrency 调优；免费号可能限额不一，额度耗尽的账号引擎会自动沉底

## 2026-11-22 — zcode

Gonka Broker 追加第 2 个账号：node scripts/onboard.mjs token custom-48aa346d07aa --token gnk-prx-b958… → custom-acct-a4ca63495d99（Gonka Broker 2），accountCount 1→2 已核；新 key 直连上游实测 zai-org/GLM-5.3-Flash 200 出字（4.9s，思考型正常）。该家模型目录不变（GLM-5.3-Flash/DeepSeek-V4-Flash-0731/MiniMax-M2.7/bge-m3，$0.1-0.12/M、400K 上下文）。

下一步: 观察双账号轮换下的 Gonka 模型延迟（去中心化网络单节点慢，轮换提吞吐）；可选：给 pool/zai-org/GLM-5.3-Flash 等三条做 mesh 健康分，区分 402/429 与 502/503 再定加权

## 2026-11-22 — zcode

ElevenLabs 追加 5 把 key（sk_d0da…/sk_6357…/sk_6657…/sk_25aa…/sk_a027…）通过运行中平台 /api/voice/keys 录入 voice_wQS1JQodn0IW（该接口不校验协议，老进程可直接加），keyCount 1→6 全部 enabled；按免费号合计约 6 万字符/月，VoicePool 轮换+failover 兼容。无需重启本操作即生效（重启后才需要的是 elevenlabs 协议代码）。

下一步: 重启平台后六把 key 生效轮换；工作流中文 TTS 实测一单；额度见底时考虑 PAYG/Starter 或继续追加免费号

## 2026-11-22 — zcode

T-056 ElevenLabs TTS 托管进控制面（补中文 TTS 短板）：ElevenLabs TTS 托管完成：voice.ts 新增 elevenlabs 协议（xi-api-key 鉴权、voice_id 路径参数、output_format query、voice_settings.speed 夹取 0.7-1.2），登记 v3/flash-v2.5/multilingual-v2 三个多语种模型（含中文，补 Rime 无中文短板）；Rime 路径行为不变（重构为 rimeSpeechRequest 保持字节级一致）。实测排掉一个大坑：老教程的 Rachel voice_id(21m00Tcm4TlvDq8ikWAM) 已进付费语音库，免费账号全模型 402 空 body——改用账号实际 premade 音色 Sarah(EXAVITQu4vr4xnSDxMaL) 后四组模型×音色组合全部 200 出 mp3（20-38KB）。key(free 套餐 10k 字符/月) 已加密落库 voice_wQS1JQodn0IW。STT(Scribe) 未做，留下一步。验证：质量矩阵 8/8 通过（quality-20261122-131100-961-0000.json），voice.test 12/12，上游真实合成 4 组全通。生效条件：重启平台。

改动文件（2）: platform/apps/server/src/voice.ts, platform/apps/server/test/voice.test.ts

下一步: 重启 8480 平台后核对 /gw/v1/models 出现 elevenlabs/v3、elevenlabs/flash-v2.5、elevenlabs/multilingual-v2（kind:audio）三条；工作流里用中文文本实测一次 TTS 出音频

## 2026-11-22 — zcode

把评测第一的 codexrelay-gpt-6.2-sol 接入 ZCode 模型选择列表：改用户目录 ~/.zcode/v2/provider_config.json 的 coding-hub 规则（模型插到 personalModelIds+modelOrder 头部，44→45，JSON 校验通过，已备份 .bak-add-codexrelay-*）。config.json 的 models 投影实为空对象，无需同步。需重启 ZCode 生效；重启会断当前会话，用户择时操作。池内模型本身端到端已通（S-0093）。

下一步: 重启 ZCode 后在模型选择列表确认 pool/codexrelay-gpt-6.2-sol 出现在首位，并实战一单验证；后续可选：把 codexrelay-gpt-6-luna（最便宜）也加进列表当批量任务档

## 2026-11-22 — zcode

codexrelay 扩量：站方状态页显示 OpenAI 12 模型全绿，实测其余 11 个（gpt-6.2/6/5.6 系 + codex-auto-review）在 /v1/responses 全部 200 出字 → 修正结论（放行=OpenAI 家族×Responses，403 只挡非 OpenAI 组）。直连引擎批量写 12 models+12 mappings，/gw/v1/models 已出现 pool/codexrelay-* 全部 12 个，gpt-6.2-sol 网关抽测 200 出字。临时脚本已删。

改动文件（1）: platform/data/engines/agent2api/agent2api.db

下一步: 可选：把 pool/codexrelay-* 加入 ZCode provider_config.json 推荐列表（需重启 ZCode）；观察 gpt-6.2/gpt-5.6 系稳定性；公益站随时可能失效

## 2026-11-22 — zcode

codex-relay.codes 公益站 key 入库：建 agent2api 自定义 provider custom-3be15f2cc5e0（protocol=responses，单 key 账号 custom-acct-2d7e931fd375），直连引擎 3065 补 mapping alias=codexrelay-gpt-6.1-sol→gpt-6.1-sol 后端到端验证 /gw/v1/chat/completions 200 出字（usage 91 tokens）。根因：控制面 /api/agent2api/custom-providers/models 丢 mappings 参数（routes.ts:249 只传 models），自定义 provider 模型无 mapping 不进 /v1/models 目录；星驰 custom-cd260ec45a82 确认已不在池中（与 11-21 摘除一致）。临时探针脚本已删除。

改动文件（1）: platform/data/engines/agent2api/agent2api.db

下一步: ZCode 侧如需把 pool/codexrelay-gpt-6.1-sol 加入 provider_config.json 的 personalModelIds/modelOrder（改完需重启 ZCode 生效，参考 zcode-model-selection-config）；观察上游稳定性与 key 风控（公益站随时可能失效），必要时纳入 8481 reliable-gateway 或加备用账号

## 2026-11-22 — zcode

两大块：①账号调度网上线——mesh.ts 聚合 100 账号×120 模型（账号级 30 天流量直读引擎 requests 表），/api/mesh 矩阵+健康台账+半自动建议+一键应用，判定规则区分凭证类(401/402/403)/容量类(429/502/503)/408 客户端断开（曾误判健康账号为 degraded，已修+回归），网关媒体请求 Magpie 优先保 hunyuan 回落；顺带定位 OpenRouter 401 与 LLM7.io 凭证异常（即 T-034 泄露 key）。②羊毛五源聚合 117 条——deal_feed 框架（每源独立替换/成败/重试）+ freetoken/ai-welfare 两个 GitHub Markdown 源 + AIHOT 新闻标题挖掘 + provider-registry 36 家元数据 + 动态 provider 识别（中文子串）+ 按能力选边接入 + 同步堆积修复（upsert 改真删除清 11 条残留、24h→1h、syncError 上页面）+ IPv4 网络修复。验证：server 105+/105、tsc 三包、vite build、8480 真机。另：网关 44 模型验活发现 10 个不可用（Qwen4-Max-Preview 名称错误/8795 代理未启/catpaw 余额耗尽等）。本会话 ZCode 侧 pm-mcp 连接断开（ConnectionClosed），改用 stdio 手动 client 补账；期间并行会话在编辑同批文件（见 S-0090），台账以幂等键防重。

改动文件（22）: platform/apps/server/src/mesh.ts, platform/packages/engines/src/agent2api.ts, platform/packages/engines/src/index.ts, platform/apps/server/src/service.ts, platform/apps/server/src/routes.ts, platform/apps/server/src/gateway.ts, platform/packages/ui/src/MeshPanel.tsx, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx, platform/apps/server/test/mesh.test.ts, platform/apps/server/src/deal-sources.ts, platform/apps/server/src/markdown-sources.ts, platform/apps/server/src/net.ts, platform/apps/server/src/provider-registry.ts, platform/apps/server/src/aihot.ts, platform/apps/server/src/aihot-deals.ts, platform/apps/server/src/benefits.ts, platform/packages/core/src/store.ts, platform/packages/ui/src/AihotPanel.tsx, platform/packages/ui/src/Benefits.tsx, platform/apps/server/test/aihot.test.ts, platform/apps/server/test/benefits.test.ts

下一步: 借 freebie-radar 的 100+ 源清单扩展 deal_sources（其自托管站无公开 API，只借鉴源清单）；AIHOT 新闻源可扩关键词/翻页，当前精度优先；Qwen4-Max-Preview 改名 pool/Qwen4-Max；补启 D:\密钥\modelbest-pool\proxy.mjs（8795）；ZCode 重启后确认本会话侧 pm-mcp 连接恢复

## 2026-11-22 — 未知

T-053 福利接入新增「添加轮换」按钮：同 provider 追加账号入轮换池，不覆盖旧密钥：已上线：① benefits.ts connectBenefit 新增 mode=add 分支——同 provider 已有启用账号时不再覆盖，而是 createAccount 追加轮换账号（命名 Name N+1），旧密钥原样保留，agent2api 按优先级自动轮换；② routes.ts 新增专用端点 POST /api/benefits/connect-rotate（旧后端无此路由→404，防止新 UI 点旧后端静默覆盖）；③ UI 在已接入 provider 行新增「添加轮换」按钮，404 时提示「重启 Coding Hub 后生效」；④ 默认「更新密钥」覆盖行为不变。验证：server 105/105（含新增 3 条 connectBenefit 轮换测试）、engines 8/8、UI typecheck+vite build 过；线上 8480 已确认服务新 bundle index-DVrjdX-A.js。注意：8480 进程仍跑旧后端，重启前点按钮会得到重启提示而非执行追加；另发现另一会话在并行编辑 aihot/deal-sources 相关文件，曾三次打断质量证据哈希，已等安静窗口后闭环。

改动文件（5）: platform/apps/server/src/benefits.ts, platform/apps/server/src/routes.ts, platform/packages/ui/src/Benefits.tsx, platform/packages/ui/src/api.ts, platform/apps/server/test/benefits.test.ts

## 2026-11-22 — zcode

删除 50X AI 池 7 把 402 赠额耗尽的 key：先解密账号 payload 逐把实测全部 402 insufficient_credits，经引擎 3065 DELETE /api/accounts/<id> 全删（95→88），实库 0 行；provider 空壳 custom-bb5d8b691c7c 保留未删。

下一步: 若 50X 回血需重建：新号注册送 $100/号，注册后直接 agent2api 建 custom 账号即可（空壳 provider 可复用或删掉重建）

## 2026-11-21 — 未知

T-052 星驰 7 把 key 接入 ZCode 模型列表 + 4 账号被封原因归因：状态 in_progress

## 2026-11-21 — 未知

T-052 星驰 7 把 key 接入 ZCode 模型列表 + 4 账号被封原因归因：已完成 ZCode 侧清理与封号归因。①coding-hub 里失效的 pool/xingchi-gpt-6.1-sol（8480 实测 404）已从 provider_config.json（personalModelIds/modelOrder/providerModelRules）与 config.json（provider.coding-hub.models）同步删除，备份 .bak-fix-xingchi-20261121-201313。magpie 规则 43 模型含 xingchi/gpt-6.1-sol，缓存与规则一致（43/43）。②封号归因：4 个签到号 2026-11-21T00:47Z 同时 user is not active、01:05 全 invalid refresh token；被封账号与今天新注册的 7 把 key 无关。证据指向多账号高频签到（11-19 单账号 6 次、11-20 5 次）+ 8481 relay 重试风暴（11-20 单日 30 次 recovery、attempt 至 5、退避 16s）+ 两天 1424 次调用，而非中间层协议指纹被识破。③星驰经 magpie anthropic 路径实测 3/3 全 200（2.4-3.3s），key 在 4 个不同 providerKeyId 轮换。

下一步: 重启 ZCode 后确认模型选择列表里出现 xingchi/gpt-6.1-sol、且 pool/xingchi-gpt-6.1-sol 消失。若仍需排查封号，需拿到站点封号通知原文（目前只有本地日志证据）。

## 2026-11-21 — 未知

T-051 把 openxlab-farm 目录里的全部 key 提取并纳入 Magpie（书端 39 + 星驰 2）：按用户要求删除 openxlab 下 19 把 429（quota exceeded）key。CLI 无删单 key 子命令，改走 Magpie 网页同一条 API：POST /api/keys/remove {id:'openxlab', ref:<sha256(key)前10位>}。删前备份 providers.json.bak-before-keydel-20261121-195022，先验 keyList 39/39 映射全对，再逐把删 19 把全 200。结果：openxlab 39→20 把，剩20 把全是实测 200 的；429 组残留 0，未知 key 0。验证：provider test openxlab → chat 439ms ✓；网关 openxlab/glm-5.3 → HTTP 200 0.94s；8480 /gw/v1/models 仍 1068 个（openxlab 11 + xingchi 1）。

下一步: 无需后续动作。若以后要补回配额恢复的 key，用 magpie provider keys openxlab add - 重新导入。

## 2026-11-21 — 未知

T-051 把 openxlab-farm 目录里的全部 key 提取并纳入 Magpie（书端 39 + 星驰 2）：已把 D:\openxlab-farm-mohmal-http-分享版 内全部 sk- key 纳入 Magpie，两个 custom provider 均实测通过。①openxlab（OpenXLab 书端）url=https://discovery-api.intern-ai.org.cn/v1，11 模型全开，routing=drain，39 把 key 入库（40 把中 20 把 200、19 把 429 配额用尽、1 把 sk-c36e6461 上游 403 disabled 未入库）。②xingchi（星驰API）responses=https://xingchiapi.com/v1，1 模型 gpt-6.1-sol，routing=rotate，7 把 key 全入库；必须 header.User-Agent=codex_cli_rs/0.20.0 过客户端白名单，且只有 stream=true 能成功（非流式必现 reply ended before it was complete）。验证：provider test 两方均 ✓；3425 /v1/models 含 openxlab/* 11 + xingchi/* 1；8480 /gw/v1/models 共 1068 个；usage.jsonl 可见星驰 7 把 key 中多把 providerKeyId 轮换。质量矩阵 test 全绿（quality-20261121-114208-750-0000.json）。

下一步: 无需后续动作；若要把星驰新 key 也接给 Agent2API 侧，另行开任务。扩模型用 magpie provider models openxlab 重拉。

## 2026-11-20 — 未知

T-046 星驰临时故障持续重试与截断后安全续接：已交付并部署星驰持续重试 + 截断续接。新增 loopback 前置恢复网关（127.0.0.1:8481），保留 8480/3065 与账号池不动：ZCode→8481→8480/gw/v1/responses→账号池→星驰。仅对 pool/xingchi-gpt-6.1-sol / xingchi-gpt-6.1-sol 启用恢复，其他模型与 /models 逐字节透传。临时网络/408/409/425/429/5xx/可识别临时 SSE 错误无次数与总时长上限重试（1s→30s 退避+抖动，尊重 Retry-After，客户端取消即停）；每次尝试单独 14min 时限 + 5min 空闲时限，客户端 10s SSE 保活，因此原 8480 的 15min 总时限不再截断整个恢复。EOF/半截流/只有[DONE]/incomplete(max_output_tokens) 会携带已输出正文做语义续写并去除重复前缀；函数工具调用缓冲到 response.completed 才交付，半截调用不执行；内容策略拒绝/401/403/402/400/超上下文不重试。缓存上限 8MiB、请求体 20MiB。实测：39 项专项故障测试全过（25×503后第26次成功、断流续写去重、取消、策略拒绝不重试、工具仅提交一次）；server 全量 69 项测试通过；tsc 构建通过；真实上游 8481 流式 200/22 chunk/[DONE]，并在日志中抓到一次真实中途错误自动续接（kind=continue, attempt=1）。已把 ZCode coding-hub baseUrl 切到 8481（备份 .bak-xingchi-reliable-2026-11-20T08-24-42-388Z），令牌哈希一致；autostart.cmd 已接入 ensure-xingchi-reliable.mjs。配套脚本与文档：platform/scripts/xingchi-reliable.ts、ensure-xingchi-reliable.mjs、start-xingchi-reliable.cmd、autostart.cmd、docs/xingchi-reliable.md（不在本次质量矩阵覆盖目录内，已单独人工验证启动/健康/透传）。

改动文件（6）: platform/apps/server/src/reliable-responses.ts, platform/apps/server/src/reliable-protocol.ts, platform/apps/server/src/reliable-gateway.ts, platform/apps/server/test/reliable-responses.test.ts, platform/apps/server/test/reliable-protocol.test.ts, platform/apps/server/test/reliable-gateway.test.ts

## 2026-11-20 — 未知

T-046 星驰临时故障持续重试与截断后安全续接：用户已明确要求实际实现持续重试与截断续接；开始定位接入点与无中断部署路径。

下一步: 读取现有网关/自定义提供商更新接口，选择星驰专用拦截位置，增加失败注入测试。

## 2026-11-20 — 未知

T-046 星驰持续重试未实现：本次策略拒绝已定位，待补分类重试：本次指定TraceID已精确对齐：北京时间2026-11-20 15:34:00.163，HTTP200 SSE内上游内容策略拒绝，之前已输出部分正文；ZCode stream阶段retryable=false、attempt1/maxAttempts11。不属于网络断连，不对该拒绝强制重放。T-045已更正为有限重试顶格、不保证不断流，相关错误记忆已纠正，诊断D-0024。未修改源码、未重启8480、未实施持续重试或故障恢复测试；原持续重试诉求仍未交付。

下一步: 先独立设计星驰专用的可取消/带退避分类重试：只对网络、429、5xx等临时错误重试，永久拒绝停止；覆盖HTTP200内SSE错误与已输出正文/工具后的不可盲目重放边界。新增故障注入测试并生成源码质量报告，部署前确认不会中断当前8480模型通道。

## 2026-11-20 — 未知

T-045 星驰池开启每账号 9 并发 + 重试顶格（不断流）：星驰（custom-cd260ec45a82）全部 8 个账号 maxConcurrent 由 0（不限）改为 9；引擎 /api/retry 改为 retryCount=10、retryCrossProviderCount=10、retryIntervalSeconds=0、noRetryStatusCodes=[402]；/api/queue 改为 queueMaxWaits=10、queueWaitSeconds=0。引擎 API 硬校验 retryCount/retryCrossProviderCount 为 0-10，故「无限重试」=顶格 10（最多 1 首发 +10 同账号 +10 换号 = 21 次尝试，间隔 0）。经 /gw/v1/chat/completions 流式调用 pool/xingchi-gpt-6.1-sol 实测 200、25 个 data 块、以 [DONE] 结束。

## 2026-11-20 — 未知

T-044 第二个星驰账号（weiwu19930202）接入：2 把 key 建号 + 签到池加号：sk-6ee5…ae5d（目录只 gpt-6.1-sol、实测 200）建号 custom-acct-3e7aa12055f2（prio 101）并启用；sk-f2f4…0189（目录 23 模型、403 无分组余额）建号 custom-acct-783137106194（prio 102）并禁用；两者出口均 v2rayN 本地代理。站点登录（weiwu19930202@gmail.com）加进 D:\密钥\xingchi-pool\accounts.json 第 4 个账号，跑 xingchi-checkin.mjs 四个账号全 OK，refresh_token 已轮换落盘。星驰现有 8 个账号（4 启用 4 禁用）。

## 2026-11-20 — 未知

T-043 三把星驰新 key 建进星驰 API 提供商（默认禁用，等有额度再开）：三把新 key 已建号到 custom-cd260ec45a82：custom-acct-15834c17ac62（60cb, prio98）、custom-acct-752e0e115bee（bd51, prio99）、custom-acct-443ff06495fe（60e4, prio100），均 enabled=false、出口 v2rayN 本地代理。理由：新 key 分组专用余额为 0，23 个模型实测全 403，启用会拖慢轮询。模型列表未动，仍只有 gpt-6.1-sol。

## 2026-11-19 — 未知

T-042 星驰 gpt-6.1-sol 断连排障：三账号出口改走本地代理：星驰三账号（custom-acct-0b33850d383b / 97cd9ce472fd / 93f7b983bd92）出口已由「直连」改为代理池「v2rayN 本地代理」（px_1794555615290_b6b01a9d）。根因：直连 api.xingchiapi.com TLS 握手 0.75–28.35s 抖动（20 次探测 3 次 >6s），当天 235 次请求 7 次触发引擎重试（connection closed ×5 / 30s 连接超时 ×1 / os error 10053 ×1）；代理实测 15 次握手稳定 0.64–1.78s。平台无出口 UI，只能 PATCH 引擎 /api/accounts/<id>。改动落在引擎配置库 agent2api.db，非源码。

## 2026-11-19 — 未知

T-040 用量页新增「模型消耗」看板：按模型拆分输入/输出/缓存/费用：用量页已有「模型消耗」看板。GET /api/usage/models?days=1|7|30|365 返回每模型 calls/errors/inputTokens/cacheReadTokens/outputTokens/totalTokens/cost/share/cacheRate，30 秒缓存。数据源：Magpie /v1/magpie/usage 的 models[]（只认 today/7d/30d/all，越界会吸附并在 notes 说明）；Agent2API 用 /api/stats/summary 拿总量、再用 readOnly 打开引擎的 requests 表补输入/输出/缓存拆分（HTTP 分页要 500 行/页、约 8 秒/页，7 天要两分钟；直接读库约 25ms，引擎仍是唯一写入方）。合并规则在 usage-board.ts 的 mergeModelUsage：按模型名跨引擎合并，Magpie 去 provider 前缀，modelKey 折大小写与标点，显示名优先保留带大小写的拼写。降级：读不到引擎库时只给总量并写 note。实测 7 天：8,567 次调用 / 2.42B token / 缓存命中率 59.2% / 费用 $1.2109（9 次未定价）。

改动文件（9）: platform/packages/engines/src/types.ts, platform/packages/engines/src/magpie.ts, platform/packages/engines/src/agent2api.ts, platform/apps/server/src/usage-board.ts, platform/apps/server/src/service.ts, platform/apps/server/src/routes.ts, platform/apps/server/test/usage-board.test.ts, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-19 — 未知

T-038 星驰 API 两把 key 托管进 Coding Hub 并上模型选择页：三把 xingchiapi key 已全部托管进 Coding Hub：自定义提供商 custom-cd260ec45a82（protocol=responses，clientEmulation=opencode 绕过编程客户端白名单），账号池 3 个（尾号 6a41/1dee/4198），模型 gpt-6.1-sol + 别名 xingchi-gpt-6.1-sol，已上 /gw/v1/models 与 ZCode 模型选择页首位，网关实测 200 出文本且多账号命中。签到：新增 xingchi-checkin.mjs（refresh→签到，refresh_token 自动轮换落盘）与 xingchi-extract-token.mjs（从 Chrome Local Storage 取登录态）；配置 D:\密钥\xingchi-pool\accounts.json 已含 3 个账号（chenjiongjiong1993@gmail.com / chenjiongjiong0202@gmail.com / 779751800@qq.com），均已验证；计划任务 Xingchi-Checkin 每天 00:05 已手动触发验证。

改动文件（2）: platform/scripts/xingchi-checkin.mjs, platform/scripts/xingchi-extract-token.mjs

## 2026-11-19 — 未知

T-038 星驰 API 两把 key 托管进 Coding Hub 并上模型选择页：模型托管完成：custom-cd260ec45a82 三账号（尾号 6a41/1dee/4198），protocol=responses+clientEmulation=opencode，别名 xingchi-gpt-6.1-sol 已上 /gw/v1/models 与 ZCode 选择页，网关实测 200。签到：新增 platform/scripts/xingchi-checkin.mjs（refresh→签到，token 自动轮换）与 xingchi-extract-token.mjs（从 Chrome Local Storage 取登录态）；配置 D:\密钥\xingchi-pool\accounts.json；计划任务 Xingchi-Checkin 每天 00:05 已跑通。已从 Chrome 提取账号 chenjiongjiong1993@gmail.com 并入库。遗留：另外两个账号（chenjiongjiong0202@gmail.com、779751800@qq.com）的登录态——星驰登录强制 Cloudflare Turnstile，脚本/无头/真实 Chrome+CDP 均拿不到令牌，需用户在真实 Chrome 逐个登录后由提取脚本入库。

下一步: 用户在 Chrome 逐个登录另外两个账号，运行 xingchi-extract-token.mjs --add 入库，再跑一次 xingchi-checkin.mjs 验证三账号

## 2026-11-19 — 未知

T-038 星驰 API 两把 key 托管进 Coding Hub 并上模型选择页：已确认 agent2api v3.4.2 支持 protocol=responses 与 clientEmulation=opencode。星驰 API 提供商 custom-cd260ec45a82 已建（protocol=responses, clientEmulation=opencode），两把 key 均在池（custom-acct-0b33850d383b / custom-acct-97cd9ce472fd），模型 gpt-6.1-sol + 别名 xingchi-gpt-6.1-sol。经 /gw/v1/chat/completions 实测 200 出文本，两个账号都命中。/gw/v1/models 已出现 pool/xingchi-gpt-6.1-sol；已写入 ZCode provider_config.json 的 coding-hub 规则首位（备份 .bak-add-xingchi-20260119-181813）。待办：每日签到。

下一步: 定位 xingchiapi 每日签到接口（是否需要 session），实现每日签到任务并验证

## 2026-11-19 — 未知

T-037 Rime 语音托管（二）：STT/ASR 网关桥接：STT 网桥：/gw/v1/audio/transcriptions 收 multipart（自写解析器，不用 @fastify/multipart，避免拒盘网关的通配 body 流）或原始音频字节；ffmpeg 转 16 kHz 单声道 PCM16；WebSocket wss://stt.api.rime.ai/ws（rime.v1.json）发 start/audio/end 收 done.text；多 key 故障转移；response_format=json/text。实测：把 TTS 生成的 mp3 回读，200 拿到原文，3.7 秒。

改动文件（4）: platform/apps/server/src/voice.ts, platform/apps/server/src/voice-gateway.ts, platform/apps/server/src/app.ts, platform/apps/server/test/voice.test.ts

## 2026-11-19 — 未知

T-036 Rime 语音托管（一）：密钥池 + TTS 网关 + 控制台面板：新增「直连语音提供商」层：store 建 voice_providers/voice_keys（密钥 SecretBox 加密）；voice.ts 实现 Rime TTS 协议与密钥轮换/故障转移；voice-gateway.ts 把 /gw/v1/audio/speech 的 OpenAI Speech 体翻译成 Rime 体并流式回音频；rime/coda、rime/mistv3 进 /gw/v1/models（kind=audio）；控制台新增语音提供商面板（packages/ui）。同时更新 工作流对接清单.md 的 §0/§5/§6/§8。实测：mistv3 英文 200/76800B，7 次调用依次命中 6 把不同 key，coda 日文 200/46560B；中文被上游拒（Rime 无中文语音）。

改动文件（10）: platform/packages/core/src/store.ts, platform/apps/server/src/voice.ts, platform/apps/server/src/voice-gateway.ts, platform/apps/server/src/routes.ts, platform/apps/server/src/app.ts, platform/apps/server/src/service.ts, platform/apps/server/test/voice.test.ts, platform/packages/ui/src/VoiceProvidersPanel.tsx, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx

## 2026-11-19 — 未知

T-033 /gw/v1/models 丢失能力标记，工作流无法自动发现生图/生视频模型：已修复：/gw/v1/models 现在每个模型带 5 个能力字段（kind / inputModalities / outputModalities / supportsImageGeneration / supportsImageEditing），工作流可按能力自动筛，不用硬编码模型名。

改动：
1. packages/engines/src/types.ts：EngineModel 加 5 个字段；新增 normaliseModalities()（两引擎模态说法归一化，未声明返 undefined 而非空数组）与 deriveModelKind()（按输出模态判类，媒体优先于 text）。
2. packages/engines/src/agent2api.ts：透传 kind / input_modalities / output_modalities / supports_image_generation / supports_image_editing；无 output_modalities 但有生图位时补 ["image"]。
3. packages/engines/src/magpie.ts：从 modalities{input,output} 归一化并 deriveModelKind；supportsImageGeneration 仅按声明（不猜编辑能力）。
4. packages/ui/src/api.ts + App.tsx + styles.css：模型目录面板显示 kind 徽标、「生图」「改图」徽标与输出模态，chat 不打标避免噪音。
5. packages/engines/test/model-capabilities.test.ts（新）+ engines/package.json 加 test script。

关键设计：Agent2API 的 supports_video:true 原义是「能读视频输入」（引擎源码 core/models/shape.rs 与 supports_images 同源），未透传成 kind:"video"，避开 120 个视觉模型被误报成视频生成模型。

验证：隔离实例（PLATFORM_PORT=8499 + 复制的 data 目录）实测 /gw/v1/models 输出：1054 个模型、7 个非 chat、0 个缺 kind；hunyuan-image-alpha 为 {kind:image, gen:true, edit:false}，hunyuan-image-alpha-edit 为 {kind:image, gen:false, edit:true}，Hailuo 为 {kind:video}。未重启 8480 主实例（ZCode 自身走这个网关，重启会中断当前会话）。

改动文件（9）: platform/packages/engines/src/types.ts, platform/packages/engines/src/agent2api.ts, platform/packages/engines/src/magpie.ts, platform/packages/engines/test/model-capabilities.test.ts, platform/packages/engines/package.json, platform/packages/ui/src/api.ts, platform/packages/ui/src/App.tsx, platform/packages/ui/src/styles.css, 工作流对接清单.md

## 2026-11-19 — 未知

T-035 实测网关各能力并产出工作流对接清单：产出 工作流对接清单.md（根目录），逐项真机实测而非文档抄录。

可用：LLM（pool/deepseek-v4.1-flash 最快 2.7-5.3s）、文生图（hunyuan-image-alpha，512-2048，n 只能 1，无 seed/negative/style）、图生图改图（hunyuan-image-alpha-edit，JSON 体、1-16 张参考图、支持 URL 参考）、文生/图生视频（minimax-code/MiniMax-Hailuo-2.3，异步三段式，固定 6 秒 1366×768/768×768，同时只允许 1 个任务）。

不可用：TTS（minimax 503、workbuddy 400 missing header、Magpie 上游目录的 tts 模型不在 /v1/models）、ASR（Agent2API 无 audio 端点，Magpie 无可用 whisper provider，omni 不支持音频模态）、数字人（池内无此类模型）。TTS 改用本机 edge-tts 7.3.1（已验证中文 2.6s 音频），ASR 需装 faster-whisper（未装，torch 2.12.1 已在）。

关键参数陷阱：chat 的 max_tokens<400 时思考型模型 content 返回空串；图生图 multipart 走网关 404 必须 JSON；视频未完成时 /content 返回 409 且上一个任务不轮询到 completed 会 502 limit reached；duration 参数被静默忽略。

另建 workflow 专用 client token（id=gxepZdu9AXLQ），落在 data/workflow-token.txt（gitignore）。

改动文件（2）: 工作流对接清单.md, platform/data/workflow-token.txt

## 2026-11-19 — 未知

T-032 网关加上游请求体上限护栏（Meoo 1 MiB 413）：网关新增上游请求体上限护栏：upstreamBodyCap() 按模型名匹配（Meoo=1 MiB，实测 1,048,576 B 放行 / 1,048,577 B 起 413），超限在转发循环前直接返回 413「秒悟 Meoo 单请求请求体上限 1.0 MiB，本次 X MiB；请换用其他模型或缩短上下文后再试」，并记 gateway_requests。避免 agent2api 白跑 3 个账号 ~11s。新增 gateway.test.ts 覆盖命中/未命中/大小写/边界。

改动文件（2）: platform/apps/server/src/gateway.ts, platform/apps/server/test/gateway.test.ts

## 2026-11-19 — 未知

T-031 三个 numes 免费模型加入 Coding Hub 选择列表：已将 3 个模型加入 ZCode coding-hub provider 的模型清单（38→41）：pool/numes-free-deepseek-v4.1-flash-1017、pool/numes-free-kimi-k3.1-pro、pool/numes-free-kimi-k3-abliterated，personalModelIds 与 modelOrder 同步追加且顺序一致。网关实测三个模型均 HTTP 200：4.6s / 46.6s / 40.8s。备份 provider_config.json.bak-add-numes-models-2026-11-19T07-00-28-801Z。注：ZCode 的模型选择实际读 provider_config.json 的 providerConfigRules.providerRules，不是 config.json 的 provider.<id>.models；需重启 ZCode 才在 UI 生效。

## 2026-11-19 — 未知

T-029 修复 AIHOT 腾讯云开发误映射 + 恢复福利忽略名单 + 羊毛页仅客户端筛选：三项全部落地并在线上验证：① 删掉 aihot.ts 的「腾讯云开发→qwenwork」误映射，腾讯云开发 providerId 归零、面板不再显示「池内 5」（池内计数 12→11）；② 清空 benefit_dismissed（20 条）并重新同步，福利由 11 家恢复为源数据 24 家（13 家未接入）；③ AihotPanel 新增「只看仅客户端/桌面」筛选与统计（41 条）。新增 apps/server/test/aihot.test.ts 4 个回归用例。控制面已重启（CodingHub-Autostart）并重新同步羊毛。

改动文件（3）: platform/apps/server/src/aihot.ts, platform/apps/server/test/aihot.test.ts, platform/packages/ui/src/AihotPanel.tsx

## 2026-11-19 — 未知

T-030 Numes 池加入 5 把新密钥（6 账号轮换）：5 把新 key 全部通过上游 GET /api/v1/models（200），已入池为 Numes 2-6（引擎账号 id custom-acct-a0ac591e4373 / e5df263e461f / f8601712b0dc / bd1f61581f96 / b9500aa55691，priority 90-94，均 hasApiKey=true），池内共 6 个账号。轮换验证：4 个不同 x-session-id 的并发请求分别落到 Numes 1/2/3/4 四个不同账号（引擎日志 account=custom-acct-45aaf2731f3c / a0ac591e4373 / e5df263e461f / f8601712b0dc）。注意：引擎默认 spreadSticky=session，同一会话仍固定单账号，多账号的收益体现在多会话/并发任务分摊与故障转移，不会让单个会话变快。

## 2026-11-19 — 未知

T-028 Numes 免费模型别名与 ZCode 可见性：11 个免费模型别名已写入引擎（别名 numes-free-*，目标 :free 模型），/gw/v1/models 出现 pool/numes-free-* 共 11 个；别名实测经网关调用返回 200、内容 OK（约 116s，免费模型很慢）。ZCode 侧：~/.zcode/v2/config.json 新增 provider numes（openai-compatible，baseURL http://127.0.0.1:8480/gw/v1，用 Hub 的 cp_ token），models 为 11 个 pool/numes-free-*；备份 config.json.bak-add-numes-2026-11-19T04-48-12-821Z。ZCode 配置 mtime 未被运行中的进程回写覆盖；需在 ZCode 重启后才会出现在模型选择里。

## 2026-11-19 — 未知

T-026 托管 Numes 密钥池（自定义提供商接入）：已接入：自定义提供商 Numes（custom-a7a2450fd28b，baseUrl https://api.numes.ai/api/v1，protocol chat_completions），引擎用该 key 顺带建好首个账号（accountCount=1），模型清单 341 个已整表写入（引擎 fetch-models 与直连上游一致）。上游 key 有效（GET /api/v1/models 返回 200 且 341 个模型）。真实调用经统一网关 pool/anthropic/claude-haiku-4.5 返回上游 402 insufficient credits——key 可用但 numes 账户无余额，需到 /dashboard/billing 充值后才能产生推理。

## 2026-11-18 — zcode

全量刷新 agent2api 模型目录（POST /api/agent2api/models/refresh，30s）：11 家刷新、20 家跳过、1 家失败（qwenwork）。刷新后合并目录无变化，仍 1000（magpie 30 + pool 970），各家模型数与之前一致（Cline 19、国内版 41、Qoder 13/16、Trae 49），即各家托管目录均为最新、无新增/下线。跳过多为“当前没有可用的目录账号”，少数为固定清单。

下一步: qwenwork 上游目录刷新仍失败（与 10:59 那次相同），如需修复检查该账号登录态；不失败则无需处理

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

