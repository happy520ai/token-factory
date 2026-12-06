# ADR-023 AWS Quick 网页版托管边界：会话型凭证不可长期托管，采用「同实例登录 + 明确重登」

- 日期: 2026-11-23
- 状态: 已接受

## 背景

用户问「这个网页版都托管不了吗」。实测证据链：①Quick 没有 API key、没有 OpenAI 兼容端点，官方仅旧 Q Business ChatSync（SigV4/IAM）且已停止新客户；②Quick 网页前端 platform_remote 显示聊天走 AppServiceClient 调 /sn/api/...，鉴权是 Authorization + x-amzn-csrf-token + credentials:"include"，凭证就是浏览器里的 httpOnly/secure 会话 cookie（aws-ds-access-token、aws-directoryUserInfo，path=/sn/account/752192503890）；③把默认 profile 的 cookie/localStorage/IndexedDB 用 VSS 快照复制到独立 profile 后仍跳登录页；④主浏览器重启加 --remote-debugging-port=8797 后，CDP 的 Storage.getCookies 只剩 5 个 quick.aws.com cookie，关键两个 httpOnly 会话 cookie 不再被新实例加载，所有标签跳 us-east-1.signin.aws；⑤磁盘 cookie 是 v20 加密（DPAPI+AES-GCM），用 Local State 密钥解密认证失败（密钥轮换），跨实例注入不可靠；⑥Coding Hub 里 104 个已托管账户分两类：API-key 型可长期托管，web-OAuth 型由 Agent2API 的 OAuth 回调换 token 并 supports_refresh 自动续期——Quick 不属于后者，没有 refresh token 机制。

## 决定

AWS Quick 可以「半托管」：代理 + custom provider + /gw/v1 链路已搭好并验证转发，能像普通模型一样调用；但它属于会话型凭证，无法像 API key 那样一次配置永久生效。采用「同实例登录」：主浏览器带 CDP 8797 常驻不重启，用户在该窗口登录一次，代理直接驱动该页面；把「Chrome 重启后需重登一次」列为已知运维动作，代理启动时检测登录态并明确提示。不采用 cookie 解密/跨实例注入（不可靠且有风控风险），不代注册、不代登录。

## 后果

代价：每次重启 Chrome 或会话过期需人工重登一次；多账户需各自常驻一个带独立 CDP 端口的浏览器实例（已用 pool.json 数组支持）。收益：凭证永不离开浏览器、泄露面最小，符合 ADR-021 单点存一边与星驰封号教训。放弃的方案：cookie 解密注入（密钥轮换导致认证失败）、复制 profile（会话绑定实例）、原生 Agent2API provider 适配（无 refresh token 机制且要改 Rust core 10+ 处）。
