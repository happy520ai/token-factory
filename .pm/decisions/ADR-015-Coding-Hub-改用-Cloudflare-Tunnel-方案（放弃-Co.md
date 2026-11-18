# ADR-015 Coding Hub 改用 Cloudflare Tunnel 方案（放弃 Containers 全量托管）

- 日期: 2026-11-16
- 状态: 已接受

## 背景

Containers 调研结论：需 Workers Paid（$5/月+按量）、容器磁盘临时且配置无卷字段（/data 账号库必须外挂同步）、需 Cron 唤醒与单实例策略，工程复杂度高。用户于 2026-11-16 明确改选 Tunnel 方案；同日另确认数据保护用 R2 加密快照、镜像在服务器本地构建。

## 决定

保留自有服务器（香港 ECS 47.238.241.194）以 Docker 运行 Coding Hub，Cloudflare 仅作隧道入口（cloudflared，可选 Zero Trust）；/data 定期加密快照到 R2 做异地备份；镜像用服务器本地 Docker 构建。

## 后果

免 CF 计算费用、复用既有部署方案；代价：需要可用域名接入 CF zone（当前 4 个账号均无 zone）；ECS 需授权本机 SSH（当前 publickey 被拒）；R2 凭据缺失（现有令牌 r2/buckets 403）；控制台的多引擎面板 127.0.0.1 链接需改造或下线。
