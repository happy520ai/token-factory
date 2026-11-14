# Coding Hub 部署方案 — 阿里云香港 ECS

> 状态：方案稿，**未对服务器做任何变更**。
> 目标机：`i-j6cfbbt4l6yydyu4lnk7`（cn-hongkong-c，2C4G，Alibaba Cloud Linux 3，40G 系统盘）
> 公网 IP：`47.238.241.194`

---

## 0. 结论与边界

**能部署，且硬件条件够；但不能指望它直连 OpenAI / Claude / Gemini。**

实测这台机器（2026-11-12）：

| 上游 | 结果 | 判定 |
|---|---|---|
| `api.openai.com` | 403 `unsupported_country_region_territory` | 区域不支持，直连必失败 |
| `api.anthropic.com` | 403 `Request not allowed` | 区域不支持 |
| `generativelanguage.googleapis.com` | 403 `PERMISSION_DENIED` | 区域不支持 |
| `openrouter.ai` | 200 | 可用 |

所以部署后有三种走法，**必须先选一种**：

1. **只接对香港开放的供应商**（OpenRouter、支持 HK 的中转）——最省事，当天可用。
2. **给引擎配非香港出口代理**（Agent2API 有代理池）——注意不能走本机 Xray，出口仍是香港。
3. **不在这台机器跑账号池**，只把它当统一网关/看板，账号调用留在本机桌面形态。

> 另外：平台的核心是复用各家客户端登录态。登录态从香港机房 IP 请求，和账号常驻地不一致，风控/封号概率会上升。这一点无法用配置解决。

---

## 1. 目标架构

```
你的电脑 ──SSH 隧道(8480)──┐
                           ▼
                  ┌─────────────────────────┐
                  │ 宿主机 47.238.241.194   │
                  │  127.0.0.1:8480 ────────┼──► coding-hub 容器
                  │  :22   sshd             │       ├─ Magpie    127.0.0.1:3425（容器内）
                  │  :80   nginx（既有）    │       ├─ Agent2API 127.0.0.1:3065（容器内）
                  │  :443  xray（既有）     │       └─ SQLite    /data
                  └─────────────────────────┘
```

端口约定：

| 端口 | 用途 | 对外 |
|---|---|---|
| 22 | SSH | 已有，建议收窄来源 IP |
| 80 | nginx（既有站点） | 不动 |
| 443 | Xray（既有节点） | **绝不动** |
| 8480 | Coding Hub | **只绑 127.0.0.1** |
| 3425/3430/3065 | 两个引擎 | 仅容器内 loopback，不映射 |

---

## 2. 服务器现状（实测，部署时不要碰）

| 项目 | 值 |
|---|---|
| CPU / 内存 | 2 vCPU / 4 GB（可用约 3.5 GB）+ 2 GB swap |
| 磁盘 | 40 GB，已用 8 GB，剩 30 GB，inode 用 4% |
| 系统 | Alibaba Cloud Linux 3.2104 LTS，x86_64，内核 5.10 |
| Docker | 27.5.1，overlay2；Compose v5.7.1 |
| 已有服务 | `xray` `nginx` `fail2ban` `sportsbrain` `aegis` `docker` |
| 已监听 | `:22` `:80` `*:443` `127.0.0.1:8000` |
| 8480 | **空闲** |
| 出网 | GitHub 200 / npm 200 / Docker Hub 可达 / Google 200 |

结论：构建所需的 GitHub、npm、Docker Hub 全部可达，比杭州那台条件好。

---

## 3. 前置决策（部署前必须定）

| # | 决策 | 建议 |
|---|---|---|
| 1 | 上游出口方案 | 先只接 OpenRouter / 支持 HK 的供应商；官方接口等有非香港出口再说 |
| 2 | 访问方式 | 第一版：SSH 隧道，不开放 8480 |
| 3 | 是否要域名 | 要给别的机器/团队用，才需要域名 + TLS；纯自用不需要 |
| 4 | 停机关账 | 24/7 跑约 51 天吃完 660 额度，不用时建议停机 |

---

## 4. 部署步骤

### Step 0 — 本地打包（Windows Git Bash）

源码只有约 500 KB，不含 `node_modules` / `engines` / 构建产物；引擎二进制由服务器构建时自行下载。

```bash
cd /f/token管理工厂
tar -czf /f/tmp/coding-hub-src.tar.gz \
  --exclude=node_modules --exclude=engines --exclude=data \
  --exclude=release --exclude=dist \
  platform
ls -lh /f/tmp/coding-hub-src.tar.gz
```

### Step 1 — 上传

**方式 A：SCP（推荐）**

```bash
# 首次需要能登录；没有密钥就先 ssh-copy-id
ssh-copy-id root@47.238.241.194
scp /f/tmp/coding-hub-src.tar.gz root@47.238.241.194:/tmp/
```

**方式 B：走 OSS 中转**（账号里已有 `zcode-files-jkzxq36d` 杭州桶）

本地生成一个 1 小时有效的签名 URL → 服务器 `curl -o /tmp/coding-hub-src.tar.gz "<url>"`。
注意：**不要把主账号 AK 写到服务器上**，只传签名 URL。

### Step 2 — 服务器落盘与环境变量

```bash
mkdir -p /opt/coding-hub
tar -xzf /tmp/coding-hub-src.tar.gz -C /opt/coding-hub --strip-components=1
cd /opt/coding-hub

# 主密钥与管理 Token（只生成一次，妥善保存）
umask 077
cat > .env <<EOF
PLATFORM_MASTER_KEY=$(openssl rand -hex 32)
PLATFORM_ADMIN_TOKEN=cp_admin_$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)
EOF
chmod 600 .env
```

`/opt/coding-hub/.env` 里是最高敏感信息：**不要进 git、不要上传网盘、备份要加密**。

### Step 3 — 生产 compose 文件

新建 `/opt/coding-hub/docker-compose.prod.yml`：

```yaml
services:
  coding-hub:
    build:
      context: .
      dockerfile: Dockerfile
    image: coding-hub:0.1.0
    container_name: coding-hub
    restart: unless-stopped
    ports:
      - "127.0.0.1:8480:8480"        # 只绑本机，公网不可达
    environment:
      NODE_ENV: production
      PLATFORM_HOST: 0.0.0.0          # 容器内监听，宿主机端口已限制
      PLATFORM_PORT: "8480"
      PLATFORM_DATA_DIR: /data
      PLATFORM_MASTER_KEY: "${PLATFORM_MASTER_KEY:?required}"
      PLATFORM_ADMIN_TOKEN: "${PLATFORM_ADMIN_TOKEN:?required}"
      # PLATFORM_SECURE_COOKIE: "1"   # 只在 HTTPS 反代之后开启；隧道 http 访问时不要开
      TZ: Asia/Shanghai
    volumes:
      - ./data/docker:/data
      - /usr/share/zoneinfo/Asia/Shanghai:/etc/localtime:ro
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:8480/api/healthz"]
      interval: 30s
      timeout: 8s
      retries: 3
      start_period: 90s
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
```

**时区是坑**：宿主是 UTC。不设 `TZ` + 挂 `localtime`，定时签到 00:01 会在北京时间 08:01 执行。

### Step 4 — 构建与启动

```bash
cd /opt/coding-hub
docker compose -f docker-compose.prod.yml build --progress=plain
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
```

构建阶段会自动：`npm ci` → 构建 UI/服务端 → `fetch-engines --platform=linux` 下载两个引擎并校验 SHA-256。
预计首次 8–15 分钟，新增磁盘约 2–3 GB。

如果 `npm ci` 或 vite 构建被 OOM 杀掉（2C4G 上可能出现）：

```bash
# 先确认 swap 已启用
free -m | grep Swap
# 仍失败时限制 Node 堆，或临时停掉非必要服务后重试
docker compose -f docker-compose.prod.yml build 2>&1 | tee /tmp/build.log
```

### Step 5 — 验收

```bash
# 1) 健康检查
curl -fsS http://127.0.0.1:8480/api/healthz

# 2) 只绑本机（不应出现 0.0.0.0:8480）
ss -ltnp | grep 8480

# 3) 时区正确（应显示 CST +0800）
docker exec coding-hub date

# 4) 引擎进程已拉起
docker exec coding-hub ps -ef | grep -E "magpie|agent2api"

# 5) 数据目录已生成
ls -la /opt/coding-hub/data/docker
```

浏览器侧：

```bash
# 在你的电脑上开隧道（保持窗口不要关）
ssh -N -L 8480:127.0.0.1:8480 root@47.238.241.194
```

打开 `http://127.0.0.1:8480` → 粘贴 `.env` 里的 `PLATFORM_ADMIN_TOKEN` 登录。

再验三件事：

1. 「引擎」页两个引擎都是健康状态；
2. 「网关」页创建一个客户端 Token，`curl http://127.0.0.1:8480/gw/v1/models -H "Authorization: Bearer cp_xxx"`；
3. 用你选定的供应商（如 OpenRouter）发一次真实请求，确认不是 403 地域错误。

### Step 6 — 对外访问（可选，第二版再做）

443 被 Xray 占用，**不要抢**。要对外用，按优先级：

1. **Cloudflare Tunnel**（不开放任何新端口，最推荐）；
2. **nginx 新增 8443 TLS**：域名解析到本机 → certbot 用 80 做 HTTP-01 签证书 → nginx 监听 8443 ssl 反代 `127.0.0.1:8480`，加 IP 白名单或 basic auth；
3. 纯 HTTP 反代**不要用于管理端**，`cp_xxx` 和会话 Cookie 会明文过网。

对外时同步设置 `PLATFORM_SECURE_COOKIE=1`，并重启容器。

---

## 5. 备份与恢复

**必须备份**（丢了就无法恢复账号池）：

- `data/docker/master.key`（平台主密钥）
- `data/docker/admin-token.txt`
- `data/docker/platform.db`
- `data/docker/engines/*/account.key` 及各引擎数据目录

每日备份脚本（放到 `/opt/coding-hub/backup.sh`）：

```bash
#!/usr/bin/env bash
set -euo pipefail
STAMP=$(date +%F)
OUT=/opt/backups
mkdir -p "$OUT"
tar -czf "$OUT/coding-hub-$STAMP.tar.gz" -C /opt/coding-hub/data/docker .
# 备份含凭证：上传前必须加密
gpg --batch --yes --passphrase-file /root/.backup-pass \
    -c "$OUT/coding-hub-$STAMP.tar.gz"
find "$OUT" -name 'coding-hub-*.tar.gz.gpg' -mtime +7 -delete
```

```bash
chmod 700 /opt/coding-hub/backup.sh
echo "0 3 * * * /opt/coding-hub/backup.sh" | crontab -
```

恢复：

```bash
cd /opt/coding-hub
docker compose -f docker-compose.prod.yml down
tar -xzf /opt/backups/coding-hub-YYYY-MM-DD.tar.gz -C data/docker
docker compose -f docker-compose.prod.yml up -d
```

---

## 6. 升级与回滚

```bash
cd /opt/coding-hub
# 回滚锚点
docker tag coding-hub:0.1.0 coding-hub:rollback

# 新源码覆盖后重建
tar -xzf /tmp/coding-hub-src-new.tar.gz -C /opt/coding-hub --strip-components=1
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d
```

回滚：

```bash
docker tag coding-hub:rollback coding-hub:0.1.0
docker compose -f docker-compose.prod.yml up -d
```

引擎版本在 `scripts/fetch-engines.mjs` 里 pin，升级需要同时改版本号和 SHA-256，并按 README 跑 `npm run verify`。

---

## 7. 成本与时间线

| 项目 | 数值 |
|---|---|
| 实例单价 | ¥0.536 / 小时（2核4G，按量） |
| 660 额度可支撑 | 约 1231 小时 ≈ **51 天连续运行** |
| 现状 | 已用约 1.2%，机器已运行 1 天+ |
| 24/7 推算 | 约 **2027-01-02** 额度耗尽（试用期到 2027-02-11） |
| 流量 | 非内地每月 200 GB 免费；当前出向 <1 GB，网关用量通常远低于此 |

想撑到 2 月 11 日：不用时用「节省停机模式」停机，只保留磁盘费用。

---

## 8. 安全清单（部署前逐项确认）

- [ ] 安全组**不新增** 8480 规则；8480 只绑 `127.0.0.1`
- [ ] 22 端口来源 IP 收窄到自家宽带（现在是 `0.0.0.0/0`）
- [ ] `Downloads\AccessKey.csv` 里的**主账号 AK 轮换**，日常巡检改用只读 RAM 子账号
- [ ] `.env` 权限 600，不进 git、不进聊天、不进网盘
- [ ] 备份加密后再外传
- [ ] 不动 443（Xray）与 80（nginx 既有站点）
- [ ] 控制台调试日志默认关闭；开启后正文会写进 `platform.db`
- [ ] 内部自用；对外提供服务前重新评估 Agent2API 的 AGPL 义务

---

## 9. 已知风险

| 风险 | 影响 | 处置 |
|---|---|---|
| OpenAI/Claude/Gemini 地域封锁 | 账号池调用直接 403 | 换供应商或配非香港出口 |
| 机房 IP 复用登录态 | 触发风控、封号 | 只接 API Key 类供应商；登录态类谨慎 |
| 原生面板指向 127.0.0.1 | 扫码/OAuth、插件 ZIP 安装需隧道 | 保持 SSH 隧道；或做受控反代 |
| 单系统盘、无快照 | 盘损坏即全丢 | 每日备份到 OSS + 开启自动快照 |
| 2C4G 构建峰值 | 可能 OOM | 已有 2 GB swap；失败时看 build.log |
| Docker 未在本机验证 | 首次构建可能踩坑 | 按 Step 4 留日志，失败贴给我 |
| 容器默认 root | 逃逸风险放大 | 后续可在镜像里加非 root 用户 |

---

## 10. 一页速查

```bash
# 本地
cd /f/token管理工厂 && tar -czf /f/tmp/coding-hub-src.tar.gz --exclude=node_modules --exclude=engines --exclude=data --exclude=release --exclude=dist platform
scp /f/tmp/coding-hub-src.tar.gz root@47.238.241.194:/tmp/

# 服务器
mkdir -p /opt/coding-hub && tar -xzf /tmp/coding-hub-src.tar.gz -C /opt/coding-hub --strip-components=1
cd /opt/coding-hub && umask 077 && printf 'PLATFORM_MASTER_KEY=%s\nPLATFORM_ADMIN_TOKEN=cp_admin_%s\n' "$(openssl rand -hex 32)" "$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)" > .env && chmod 600 .env
docker compose -f docker-compose.prod.yml build && docker compose -f docker-compose.prod.yml up -d

# 验收
curl -fsS http://127.0.0.1:8480/api/healthz && ss -ltnp | grep 8480 && docker exec coding-hub date

# 本机隧道
ssh -N -L 8480:127.0.0.1:8480 root@47.238.241.194
```

---

## 附：本方案没有做的事

- 没有在服务器上安装任何软件、创建任何容器、修改任何配置；
- 没有改动安全组、nginx、Xray；
- 只做了只读巡检（`uname`/`df`/`ss`/`systemctl`/`curl` 等）。
