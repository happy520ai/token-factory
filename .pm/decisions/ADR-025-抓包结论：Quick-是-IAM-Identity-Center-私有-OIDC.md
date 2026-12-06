# ADR-025 抓包结论：Quick 是 IAM Identity Center 私有 OIDC，无法做成引擎标准 OAuth 插件

- 日期: 2026-11-23
- 状态: 已接受

## 背景

按用户「开始」执行 provider-adaptation §1.1 抓包。历史 URL 实证 Quick 登录链路：client_id=arn:aws:sso::752192503890:application/ssoins-722365a26f0f895b/apl-7223abd249183a38（账号私有 SSO 应用 ARN）、response_type=code+PKCE(S256)、redirect_uri=https://quick.aws.com/sn/start?identityprovider=IDC&isauthcode=true、callback_url=https://oidc.us-east-1.amazonaws.com/authentication_result、request_uri=urn:ietf:params:oauth:request_uri:AAAAD...（PAR 一次性对象，每次变，scope 藏其中）、目录 d-9067642ac7/f45854f8...、需 Google/Apple/GitHub/Amazon IdP 交互。实测 oidc.us-east-1.amazonaws.com/.well-known/openid-configuration 与 /token 均 403。引擎侧核对：credential_maintenance.rs 的自动续期硬依赖 adapter.supports_refresh() + refreshToken + credentials_expiring；custom provider 账号只存 apiKey/headers，出站拼 Bearer/x-api-key。

## 决定

ADR-024 的「原生 OAuth provider 插件」方向同样证伪：Quick 不提供公开 client_id、标准 token 端点、可复用 refresh_token，而是 AWS IAM Identity Center 私有 PAR 授权码 + 会话 cookie（aws-ds-access-token/aws-directoryUserInfo + x-amzn-csrf-token）。因此它既不是 API-key 型、也不是引擎可自动续期的 OAuth 型。唯一可落地的托管形态是把会话凭证交给引擎账号体系托管（custom provider 账号 apiKey/headers 或 Magpie plugin-auth），凭证失效时走引擎既有 needsRelogin 标记 + 提示重登，多账户走引擎账号池轮转；不再另写浏览器 CDP 代理，也不强求自动续期。

## 后果

代价：仍是「重登型」托管，但重登动作由引擎统一标记/展示，与 loomy 等 needsRelogin 账号同一套运维；凭证只存引擎一处（ADR-021）。放弃：原生 OAuth 插件（上游不提供 refresh token）、CDP 浏览器代理（绕开双引擎）、cookie 解密跨实例注入（密钥轮换 + 会话绑定）。ADR-023 与 ADR-024 均以此为准更正。
