# ADR-027 AWS Quick 账号池的开机恢复边界：3/4 可自动 SSO，主账号需人工登录一次

- 日期: 2026-11-23
- 状态: 已接受

## 背景

用户要求「自动续期，因为电脑会关机，网关关了重启之后也需要重新启动」。实测：①模拟重启（杀 8796 + 4 个 CDP 窗口）后跑 ensure-awsquick.mjs，4 个 Chrome 窗口按 accounts.json 的固定端口/原 profile 全部自动拉起；②8798/8799/8800 三个账号靠 Google 会话自动 SSO 回 quick.aws.com/.../chat，重导出 cookie+mbtc 全部成功；③8797（主账号 752192503890）卡在 us-east-1.signin.aws 登录页，点 Google 后跳 accounts.google.com/v3/signin/identifier 需人工选账号，自动 SSO 走不通。根因：Chrome 的 httpOnly 会话 cookie + Google 会话在进程被杀后不再被新实例加载，AWS Quick 也不发可持久化 refresh token。

## 决定

autostart.cmd 改为调用 D:/awsquick-pool/ensure-awsquick.mjs（已接线），开机时自动：拉起 4 个固定 CDP 端口的 Chrome → 等/触发 SSO → 逐个重导出 bridge 凭证 → 启动 ws-adapter(8796)。已把等待延长到 2 分钟并加入 Google 按钮自动点击。明确边界：3 个账号可全自动恢复；8797 主账号在 Chrome 进程被杀后需要人工在 Google 登录页点一次账号（不输密码），之后脚本可继续。适配器即使只有部分账号凭证也能启动并按健康账号轮转（失败的账号会被跳过/标记）。

## 后果

代价：无法做到「完全无人值守」，主账号每次关机重启需一次点击；这是 AWS Quick + Chrome 会话机制的上限，不是实现缺陷。收益：Coding Hub 8480 与 ws-adapter 均随 autostart 自动起，3/4 账号全自动恢复，无需手动导凭证。若用户要求 8797 也全自动，需保持该 Chrome 窗口永不关闭（与「电脑会关机」冲突），或改用 AWS 官方 IAM 凭证路线（Quick 不提供）。
