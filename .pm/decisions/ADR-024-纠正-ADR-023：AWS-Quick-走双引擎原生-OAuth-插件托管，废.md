# ADR-024 纠正 ADR-023：AWS Quick 走双引擎原生 OAuth 插件托管，废弃 CDP 浏览器代理

- 日期: 2026-11-23
- 状态: 已接受

## 背景

用户连续纠正三次：①要看已托管账户 ②Quick 是网页授权 OAuth 型 ③「我里面有双引擎呀」。查实证：Magpie 的 ~/.config/magpie/plugin-auth.json 存 {type:oauth, refresh, access, expires, accountId}，plugin-providers.json 带 methods:[{type:oauth}] / renews / renewLead / rotating / signedIn / checkin / usage；Agent2API 有 supports_web_login / build_login_url / start_plugin_web_login 插件化网页登录框架 + credential_maintenance 自动续期。Coding Hub 的 104 个已托管账户里，workbuddy/qoder/qwenwork/trae 等原生 provider 就是这套 OAuth 机制。之前我另写 CDP 浏览器代理（D:/awsquick-pool/proxy.mjs + 8796 + custom provider）并断言「Quick 无 refresh token、必须重登」是错误路线：绕开了双引擎现成能力，且 ADR-023 的结论不成立。

## 决定

废弃 CDP 浏览器代理路线，改为按 provider-adaptation SKILL 规范把 AWS Quick 做成双引擎的原生 OAuth provider 插件：网页授权登录换 access+refresh token，凭证交给引擎的 credential_maintenance 自动续期，多账户走引擎既有账号池轮转，模型经 /gw/v1 对外暴露。Token 只留一份在引擎账号库（ADR-021 单点存一边）。实现前按 §1.1 抓一次 Quick OIDC 登录回调与 refresh 请求证据（token 端点/client_id/scope/grant_type/响应字段）。

## 后果

代价：需要实现插件家并改引擎（Agent2API Rust core 或 Magpie Go 插件 host），工作量大于 CDP 代理；但一劳永逸、无需浏览器常驻、无重登、与现有 104 个账户同一套运维。已落地的 CDP 代理（8796/custom-e06a08db249e/pool.json/autostart 接线）在新插件上线前先保留或按用户意见撤除，避免半成品占着 pool/awsquick-chat 名字。ADR-023 作废。
