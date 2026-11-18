# ADR-013 秒悟 Meoo 一键接入：onboard.mjs 内置 OAuth（复用官方 CLI 公开 client_id，令牌不落地）

- 日期: 2026-11-16
- 状态: 已接受

## 背景

用户要求把 Meoo 接入固化为「拉开登录页 → 登录后自动添加托管」。可行路径有三：内置 OAuth、复用官方 Meoo CLI、半自动粘贴 meoo_ak_。用户选定内置 OAuth。关键约束：Meoo 不允许自助注册 OAuth 应用（需联系官方），官方 CLI 以公开 client_id + PKCE + loopback 完成同一件事；Meoo 的模型出口只认项目服务 AK，而该 AK 需要「先建项目并开通云服务」。

## 决定

在 platform/scripts/onboard.mjs 新增 `meoo` 子命令，内置 OAuth 完成全链路：复用官方 CLI 的公开 client_id `meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh` 与 scope `cli.compat`，PKCE S256 + 127.0.0.1 随机端口回调换取 access_token；随后 `POST /open/v1/cli-compat/projects {type:"create-desktop"}` 建项目、`POST .../cloud` 开通云服务、轮询 `GET .../cloud/environment` 取 meooProjectApiKey，最后注册进引擎的自定义提供商「秒悟 Meoo」。令牌只在进程内存中使用，不落盘、不打印。另提供 `--ak` 直通路径（已有 meoo_ak_ 时跳过登录）。

## 后果

正面：Meoo 账号接入从「每次手工驱动浏览器」变成一条命令，可重复、可脚本化；不新增第三方依赖，与仓库既有 onboard.mjs 的「token/oauth」双模式一致。代价与边界：① 用 loopback 回调，只在本机可用，服务器形态需 SSH 端口转发或改用 API Key 路径；② 免费版权务上限 1 个云服务实例，多项目会被拒（脚已给出提示）；③ 复用公开 client_id 属于跟着官方 CLI 的同一授权路径，若官方更换 client_id 或收紧 scope，脚本需同步更新；④ 令牌不落地意味着同一账号追加第二个项目时需重新登录。
