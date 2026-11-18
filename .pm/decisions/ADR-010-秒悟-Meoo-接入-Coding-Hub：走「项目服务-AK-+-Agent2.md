# ADR-010 秒悟 Meoo 接入 Coding Hub：走「项目服务 AK + Agent2API 自定义提供商」（修订 ADR-009）

- 日期: 2026-11-16
- 状态: 已接受

## 背景

ADR-009 曾判定「秒悟 Meoo 不可作为受支持的模型供应商」，依据是开放平台无 chat/completions、api.meoo.host compatible-mode 端点凭证非自助。本次实测推翻了该结论的关键前提：① 用户 API Key（meoo_ak_）确实被 compatible-mode 端点拒绝（401 SERVICE_AK_FORMAT_INVALID「项目服务 AK 格式非法」）；② 但 Meoo CLI 源码显示 pull-env 会写入 MEOO_PROJECT_API_KEY，其来源是 GET /open/v1/cli-compat/projects/{urlId}/cloud/environment（需项目已开通云服务，返回 enabled + instance.sbInfo + meooProjectApiKey）；③ 实测用该 Service AK 调 https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions 返回 200（qwen3.8-flash 真实补全）。项目服务 AK 无法在 Web 控制台自助创建，但可通过 cli-compat 接口获取（本仓库用户 Key 选了全部权限即可调用）。

## 决定

把「秒悟 Meoo」作为 Agent2API 的自定义提供商接入 Coding Hub，而不是自研第三引擎：① 用 Meoo 用户 API Key 建一个探针项目（coding-hub-probe）并开通云服务；② 经 GET /open/v1/cli-compat/projects/{urlId}/cloud/environment 取 meooProjectApiKey（项目服务 AK）；③ 在 Agent2API 建自定义提供商（custom-dc282ea90086「秒悟 Meoo」），protocol=chat_completions、baseUrl=https://api.meoo.host/meoo-ai/compatible-mode/v1、apiKey=项目服务 AK，并注册 10 个文本模型（qwen3.8-flash/qwen3.8-max-0902/qwen3.8-max/qwen3.7-max/qwen3.7-plus/deepseek-v4-pro-0813/deepseek-v4-flash-0731/glm-5.2-fast-preview/glm-5.2/qwen3-vl-plus）；④ 另加两个独占别名 meoo-qwen3.8-flash / meoo-qwen3.8-max 用于显式指定 Meoo。理由：Agent2API 的 compatible-mode 是标准 OpenAI chat/completions 形状，自定义提供商天然支持，无需改动 EngineId 与网关；凭证落 Agent2API 加密存储，符合「控制面不复制凭证」的既有架构。

## 后果

正面：Meoo 的 Qwen/DeepSeek/GLM 等文本模型现可通过 Coding Hub 统一网关对外提供，非流式与 SSE 流式均验证通过；无需改仓库代码，复用既有账号池/路由/看板。代价与风险：① 消耗的是 Meoo 订阅积分（按输入/输出/缓存分档计价），平台侧看不到积分余额，需在 Meoo 侧定期查看；② 裸模型名会进入均衡轮询，可能把流量摊到 Meoo 上从而烧积分，需要时用别名或路由策略隔离；③ 依赖一个已开通云服务的项目（现用 coding-hub-probe / lnlcylzhnmrn），项目或云服务被删则凭证失效；④ ToS 禁止转售/分发与未授权自动化，仅限内部自用，不得把该渠道开放给外部用户；⑤ 凭证由 Agent2API 加密保存，控制面不复制、不落日志。
