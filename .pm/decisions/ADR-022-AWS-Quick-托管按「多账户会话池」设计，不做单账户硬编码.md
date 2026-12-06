# ADR-022 AWS Quick 托管按「多账户会话池」设计，不做单账户硬编码

- 日期: 2026-11-23
- 状态: 已接受

## 背景

用户明确要求「考虑我是多个账户托管」。已盘点：Coding Hub 里 104 个账户分属 30 个 provider，单 provider 最多 21 个账号（书端 OpenXLab）、原生 provider 单家最多 11 账号（workbuddy），轮转/熔断/并发上限是既有惯例（D:/密钥/key-pool-proxy 的 pickKey + inFlight PER_KEY_LIMIT + benched/authStrikes/disabled）。本机已有 18 个 Chrome profile × 独立 user-data-dir × 独立调试端口（9333/9601/9223 属电商工具，非 AWS），默认 profile localStorage 里发现 quick.aws.com 的 STS 临时凭证结构（sessionToken=IQoJ…、sessionHash、accessToken、client-side-session-cache-key）且仅 1 个真实账户 ID 752192503890；另一账号 914041067128 有 Account suspended 记录。IAB 无 Quick 登录态，直接访问落到公开落地页。Agent2API 原生网页授权是「官方 OAuth 回调→enc1: 加密 token→自动续期」，与 Quick 的 OIDC/STS 会话不同构，无法直接复用。

## 决定

Quick 托管采用「每账户一个隔离浏览器 profile + 一个池代理 + 一个 custom provider」三层：①账户层 pool.json 每个条目 = {id, label, accountId, profileDir, cdpPort}，绝不共享 cookie/profile，避免串号与共 IP 风控证据叠加；②代理层常驻 Node 进程暴露 OpenAI 兼容 /v1/chat/completions + /v1/models，按 pickKey 语义在会话间轮转，带每账户 inFlight 上限、401/403/会话过期自动 bench、凭证热重载、按账户统计；③接入层按 ADR-014 先例登记为 custom provider（baseUrl=http://127.0.0.1:<新端口>/v1，apiKey=代理共享密钥），ZCode 侧只存 Hub 客户端 token，Quick 凭证不落 Hub。别名 pool/awsquick-chat。

## 后果

账户扩容只需在 pool.json 加条目并给新 profile 登录一次，不改 Hub 代码；新增一个必须常驻的本地进程（代理不在线则 pool/awsquick-* 全失败），需脱离会话后台启动并加入 autostart；STS 临时凭证有时效，代理必须检测过期并提示重登而非静默重放；不做代注册、不做高频签到/重放（星驰封号教训）；不把凭证写进 Hub 双引擎账号库，避免泄露面翻倍（ADR-021 单点存一边的原则）。上游私有聊天接口形态尚未抓包确认，实现前需按 provider-adaptation §1.1 补齐请求证据。
