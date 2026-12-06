# ADR-034 StepCode 账号托管落空根因：免费 Credit 通道 vs 按量付费通道选错

- 日期：2026-12-02
- 修订：2026-12-02 23:10 北京时间（首次版本误把「无生效付费 Step Plan 订阅」等同「无免费额度」，本条已更正）
- 结论类型：根因定位（只读核实，未改任何网关或桌面端配置）

## 现象

2026-12-01 声称「StepCode 账号已入 Magpie 引擎托管，暴露模型仅 step-5，网关调用 6/6 全 200，100% 落到我的 key」。
用户 2026-12-02 复核发现：托管走的是按量付费 API key，并指出 StepCode 有免费额度。

## 核实证据（全部实机复现）

| 项 | 值 | 证据 |
|---|---|---|
| Magpie provider | stepfun-cn | platform/data/engines/magpie/config/magpie/providers.json |
| 该 provider 的 key | 与 ~/.stepcode/auth.json 的 step.access 完全相同，也与平台 ListAccessKeys 返回的「默认密钥」相同（64 字符） | 两处逐字符比对，以及平台 ListAccessKeys RPC |
| 该 provider 的 chat baseUrl | https://api.stepfun.com/v1（按量付费 API 通道） | providers.json |
| 免费 Credit 通道 baseUrl | https://api.stepfun.com/step_plan/v1（OpenAI）/ https://api.stepfun.com/step_plan（Anthropic） | 官方 step-plan/pricing.md、quick-start.md、reasoning-api.md；StepCode bundle 的 STEP_PROVIDER_DEFAULTS.apiBaseUrl |
| Magpie 官方目录里 stepfun-cn 的默认区域 | Step Plan（chat=https://api.stepfun.com/step_plan/v1），按量 /v1 是 regions[] 的 api 项 | cache/magpie/providers-state.json |
| 付费订阅状态 | status:206「你当前暂无生效订阅」，subscription:null | 实机调 GetStepPlanStatus |
| 账号现金余额 | payment:0，说明没有实付充值余额 | 实机调 QueryAccountBalance |
| 按量 API 代金券余额 | voucher:337、voucher_api:337（官方用量侧消耗显示 cost_yesterday:1150、cost_total:1163） | 实机调 QueryAccountBalance |
| 按量 API 用量 | DevQueryUsageHistory quotaType=1，step-5 在 11-28 至 12-02 窗口 amount=10099100 tokens，cost:0、totalCost:0、voucherCost:115329；cost_yesterday:1150 | 实机调 DevQueryUsageHistory 与 QueryAccountBalance |
| 免费活动 | 「Step 5 惊喜掉落」，本批 200,000,000 credits；使用平台：Step Code 桌面端 | 实机调 GetCampaignPageTemplate |
| 已获免费额度 | grant series_code:2026-1204，credit_total:200000000，credit_used:125360，credit_residual:199874640 | 实机调 ListMyCreditGrants |
| 已获免费额度的可用性 | usable_now:false，expire_at:1796176800（2026-12-02 10:00 北京时间） | 实机调 ListMyCreditGrants |
| 今天批次 | activity series_code:2026-1205，state:5，ineligible_reason:1；页面文案「本批次额度已领完，请等待下一批」 | 实机调 GetCreditCampaigns、ClaimCreditCampaign、GetCampaignPageTemplate |
| /step_plan/v1 + 同一账号默认 API key | 400 you have no active step plan subscription | 实机请求（含 step-5、step-5-preview、step-3.7-flash、step-3.5-flash，结果一致） |
| /v1 + 同一 key | 200，model:step-5，正常返回 usage | 实机请求 |
| Magpie 服务记录 | served.json 有 stepfun-cn#8057a5564b 于 2026-12-02T22:11 | 运行态文件 |

## 更正首次版本的两处错误

1. **不能说「StepCode 没有免费额度」**。有独立的「Step 5 惊喜掉落」活动免费 Credit；当前只是已获的 2026-1204 批次到期，今天 2026-1205 批次已领完。
2. **不能说「付费 Step Plan 订阅是托管免费额度的前提」**。官方文档明确：免费活动 Credit 与按月订阅套餐 Credit 是不同发放来源；活动页写的是「使用平台 Step Code 桌面端」。GetStepPlanStatus 的 206 只说明没有付费套餐订阅，不等于免费活动 Credit 不可用。
3. 首次版本把「JWT 刷新 token」与「实际 API key」混为一谈。真正被两个通道同时接受的凭证是平台默认 API key（auth.json step.access），不是 step-login.json 的 JWT；后者只用于 dashboard/passport RPC。

## 根因

1. **通道选错**：StepCode 的 `step`（OAuth 登录、profile step_plan、Step Plan/Credit 通道）与 `step-api`（按量付费 API key）是两个独立 provider。昨天把账号默认 API key 写进 Magpie 的 `stepfun-cn`，并把 baseUrl 指向按量付费 `/v1`，所以网关调用成功但走的是按量付费 API 额度，不是免费活动 Credit。
2. **误判机制**：同一枚 API key 打在 `/v1` 上返回 200，于是「用按量通道验证了订阅/免费额度凭证」，6/6 全绿掩盖了通道选错。
3. **桌面端也指错**：本机 ~/.stepcode/config.toml 是 `defaultProvider = "step-api"`，桌面端同样走按量付费通道。

## 当前结论与下一步

- 昨天确实**只托管了按量付费通道**，没有托管免费 Credit 通道；用户判断正确。
- 账号现金 payment 为 0，按量 API 使用的是代金券（voucher），不能直接称为「真实付费现金消耗」。
- **「把 Magpie 的 baseUrl 切到 /step_plan/v1 就能用免费额度」这条路径不成立**，两条独立原因：
  1. **当前无可用额度**：已获 2026-1204 批次已于 2026-12-02 10:00（北京时间）过期（usable_now:false），今天 2026-1205 批次页面为「本批次额度已领完，请等待下一批」，/step_plan/v1 实测统一返回 400。
  2. **活动规则限定使用平台**：官方活动页（GetCampaignPageTemplate）明确写「使用平台：Step Code 桌面端」。官方 Step Plan 订阅文档允许第三方 AI 编程工具用**订阅** Credit，但这不能推导**活动赠送** Credit 也允许外部网关使用。不得通过伪造 client 头等方式绕过该限制。
- 因此**不新建任何「免费 Credit provider」、不改动现有 stepfun-cn provider 的 baseUrl**；等下一批活动额度且确认规则允许的客户端后再评估。
- StepCode 桌面端 config.toml 的 defaultProvider 当前是 step-api；活动额度本来就是给桌面端用的，若要恢复桌面端走免费额度通道，应改回 step，此项待用户确认后单独执行。

## 已落地的托管配置（2026-12-03）

用户要求「全面托管」。通过 Magpie 官方 `/api/provider/save` 新增**独立** provider，与原按量付费 provider 并存：

| 项 | 值 |
|---|---|
| provider id | stepcode-plan |
| name | StepCode (Step Plan) |
| chat | https://api.stepfun.com/step_plan/v1（官方 Credit 通道） |
| anthropic | https://api.stepfun.com/step_plan |
| 凭证 | 账号默认 API key（~/.stepcode/auth.json 的 step.access，64 字符，与平台 ListAccessKeys 的「默认密钥」一致） |
| models | step-5、step-5-preview、step-3.7-flash、step-3.5-flash |
| 备份 | platform/data/engines/magpie/config/magpie/providers.json.bak-stepcode-20261203-002220 |

原 stepfun-cn（按量付费 https://api.stepfun.com/v1）**未改动**，两者并存。

网关侧新入口（GET /v1/models 于 3425，共 58 项）：stepcode-plan/step-5、stepcode-plan/step-5-preview、stepcode-plan/step-3.7-flash、stepcode-plan/step-3.5-flash，与原有 stepfun-cn/step-5、auto/step-5、workbuddy/step-5 并存。

**当前调用结果**：三条真实调用均返回 HTTP 400，错误来自**阶跃上游**且文案为 you have no active step plan subscription (HTTP 400, request_params_invalid)。这证明请求已正确路由到新 provider 并抵达上游 —— 配置与路由链路无误，阻塞点在账号侧无可用额度/订阅。

未做的事：未改 ~/.stepcode/config.toml 的 defaultProvider；未伪造活动领取资格；未伪造桌面端 client 标识。

## 恢复途径（账号侧，需二选一）

1. **订阅 Step Plan**：Plus 1,600M Credit/月 ¥99 起（官方 step-plan/pricing.md）。官方明确允许第三方工具经 /step_plan/v1 使用订阅 Credit —— 本 provider 届时立即可用，无需再改配置。
2. **下一批活动额度**：等「Step 5 惊喜掉落」发放并由账号成功领取。但该活动页写明「使用平台：Step Code 桌面端」，在官方未明确允许网关使用前，不通过网关消耗该活动额度，也不伪造桌面端 client 标识绕过该限制。

## 未核实 / 仍需验证

- 免费活动 Credit 是否允许网关/第三方客户端使用：活动页写「使用平台：Step Code 桌面端」，在获得官方明确允许前不通过网关消耗该额度。
- voucherCost:115329 与 QueryAccountBalance.cost_total:1163 的原始字段单位未由官方文档确认；不要在后续报告里擅自换算成具体人民币金额。
- Magpie provider 层无 StepCode/Step Plan 的 OAuth 登录条目（plugin-providers.json 中无对应项），providers-state.json 的 stepPlan.signedIn 为 false；其原生 readStepPlan/stepPlanQuotas 能力未在本机启用，未验证。
- 官方 Step Plan 付费服务协议第 3.6 条禁止「通过脚本、代理、令牌轮换、批量注册、逆向接口、异常并发、规避排队机制或其他不正当方式绕过」速率与限额；因此不将本账号的桌面端活动额度转接给网关。
