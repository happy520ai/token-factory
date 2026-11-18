# Coding Hub 托管方案 — Cloudflare Tunnel + 香港 ECS

> 状态：方案稿（等待前置条件就绪，不动的账号/服务器一个手指头都没碰）
> 决策依据：ADR-015（2026-11-16）——放弃 Containers 全量托管，改用 Tunnel；数据用 R2 加密快照异地备份；镜像在 ECS 本地构建。
> 配套文档：`部署方案-香港ECS.md`（服务器现状调研、镜像构建细节以它为准）、`管理Coding-方案.md`。

---

## 0. 前置条件清单

| # | 条件 | 状态 | 说明 |
|---|---|---|---|
| 1 | ECS 可远程执行命令 | ☐ | 本机公钥加入 `root@47.238.241.194:~/.ssh/authorized_keys`，或阿里云控制台云助手 |
| 2 | 域名加入 CF 账号① | ☐ | 账号：`Chenjiongjiong1993@gmail.com's Account`（id `105fd63f36eb3773f95e33a81a598f90`）；需要 zone_id |
| 3 | R2 开通 + 建桶 | ☐ | 桶名 `coding-hub-backups`；R2 API 密钥（Access Key ID / Secret） |
| 4 | CF 令牌权限 | ◑ | Tunnel 写权限已实测通过；DNS:Edit 待 zone 就绪后验证 |
| 5 | AutoGLM 扩展登录 | ☐ | 浏览器自动化的一次性前提（驱动 CF / 阿里云控制台） |

---

## 1. 总体架构

```
Agent / 浏览器
   │  https://codinghub.<DOMAIN>
   ▼
Cloudflare Tunnel（cloudflared @ ECS，systemd，免费）
   │  http://127.0.0.1:8480
   ▼
Docker 容器 coding-hub（控制面 :8480 + Magpie + Agent2API，数据在 /data/docker）
   │
   └─ /data/docker ──（每 10 分钟 + 关停前，AES-256 加密打包）──► R2: coding-hub-backups/snapshots/
```

- 复用现有 Docker 镜像与 compose，平台代码零改动即可上线。
- Tunnel 只是入口层：不动 443（Xray）、不动 80（nginx），不需要开放任何新端口。
- 可选 Phase D：用 Cloudflare Zero Trust（Access）给控制台主机名再加一层身份认证。

---

## 2. Phase A — ECS 容器部署（不依赖域名，先跑起来）

### 2.1 打包上传（本地 Windows Git Bash）

```bash
cd /f/token管理工厂
tar -czf /f/tmp/coding-hub-src.tar.gz \
  --exclude=node_modules --exclude=engines --exclude=data \
  --exclude=release --exclude=dist platform
scp /f/tmp/coding-hub-src.tar.gz root@47.238.241.194:/tmp/
```

### 2.2 服务器落盘与密钥

```bash
mkdir -p /opt/coding-hub
tar -xzf /tmp/coding-hub-src.tar.gz -C /opt/coding-hub --strip-components=1
cd /opt/coding-hub
umask 077
cat > .env <<EOF
PLATFORM_MASTER_KEY=$(openssl rand -hex 32)
PLATFORM_ADMIN_TOKEN=cp_admin_$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)
BACKUP_PASSPHRASE=$(openssl rand -hex 24)
EOF
chmod 600 .env
```

### 2.3 生产 compose 文件 `/opt/coding-hub/docker-compose.prod.yml`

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
      PLATFORM_HOST: 0.0.0.0
      PLATFORM_PORT: "8480"
      PLATFORM_DATA_DIR: /data
      PLATFORM_MASTER_KEY: "${PLATFORM_MASTER_KEY:?required}"
      PLATFORM_ADMIN_TOKEN: "${PLATFORM_ADMIN_TOKEN:?required}"
      # PLATFORM_SECURE_COOKIE: "1"   # Phase C 接通 HTTPS 后再打开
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

> 时区是坑：宿主 UTC，不设 `TZ` 定时签到会按北京时间早 8 小时执行。

### 2.4 构建启动与验收

```bash
cd /opt/coding-hub
docker compose -f docker-compose.prod.yml build --progress=plain
docker compose -f docker-compose.prod.yml up -d
curl -fsS http://127.0.0.1:8480/api/healthz
ss -ltnp | grep 8480          # 应只看到 127.0.0.1:8480
docker exec coding-hub date   # CST +0800
```

本机验证（临时）：`ssh -N -L 8480:127.0.0.1:8480 root@47.238.241.194`，浏览器开 `http://127.0.0.1:8480`，用 `.env` 里的 `PLATFORM_ADMIN_TOKEN` 登录。

---

## 3. Phase B — R2 加密快照（异地备份）

### 3.1 rclone 配置 `/root/.config/rclone/rclone.conf`

```
[r2]
type = s3
provider = Cloudflare
endpoint = https://105fd63f36eb3773f95e33a81a598f90.r2.cloudflarestorage.com
access_key_id = <R2_ACCESS_KEY_ID>
secret_access_key = <R2_SECRET_ACCESS_KEY>
region = auto
```

### 3.2 备份脚本 `/opt/coding-hub/backup-r2.sh`

```bash
#!/usr/bin/env bash
set -euo pipefail
set -a; source /opt/coding-hub/.env; set +a
STAMP=$(date +%Y%m%d-%H%M%S)
TMP=$(mktemp -d)
cleanup() { docker unpause coding-hub >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
docker pause coding-hub                       # 短暂冻结，保证 SQLite 快照一致
tar -C /opt/coding-hub/data/docker -cf "$TMP/data.tar" .
docker unpause coding-hub
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 \
  -in "$TMP/data.tar" -out "$TMP/data.tar.enc" -pass "pass:${BACKUP_PASSPHRASE:?}"
rclone copy "$TMP/data.tar.enc" "r2:coding-hub-backups/snapshots/${STAMP}.tar.enc"
rclone copy "$TMP/data.tar.enc" r2:coding-hub-backups/latest.tar.enc
echo "[ok] backup $STAMP"
```

```bash
chmod 700 /opt/coding-hub/backup-r2.sh
# 每 10 分钟一次（pause 仅持续几秒，期间请求短暂挂起，个人工具可接受）
echo "*/10 * * * * root /opt/coding-hub/backup-r2.sh >> /var/log/coding-hub-backup.log 2>&1" | crontab -
```

### 3.3 恢复演练（每次大版本升级前必做一次）

```bash
rclone copy r2:coding-hub-backups/latest.tar.enc /tmp/
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in /tmp/latest.tar.enc -out /tmp/data.tar -pass "pass:$BACKUP_PASSPHRASE"
mkdir -p /tmp/restore && tar -C /tmp/restore -xf /tmp/data.tar
diff -rq /tmp/restore /opt/coding-hub/data/docker   # 抽查一致性
```

> 丢失窗口 = 两次快照间隔（≤10 分钟）。机器丢失时从 R2 恢复全部账号数据。

---

## 4. Phase C — Cloudflare Tunnel + DNS（全 API 操作）

### 4.1 创建隧道（本地即可执行）

```bash
SECRET=$(openssl rand -base64 32)
curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/105fd63f36eb3773f95e33a81a598f90/cfd_tunnel" \
  -H "Authorization: Bearer $CF_TOKEN" -H "Content-Type: application/json" \
  -d "{\"name\":\"coding-hub-ecs\",\"secret\":\"$SECRET\"}"
# → result.id（隧道ID）、result.token（隧道令牌）妥善保存，token 只在服务器上使用
```

### 4.2 DNS CNAME（zone 就绪后）

```bash
curl -sS -X POST "https://api.cloudflare.com/client/v4/zones/<ZONE_ID>/dns_records" \
  -H "Authorization: Bearer $CF_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"CNAME","name":"codinghub","content":"<TUNNEL_ID>.cfargotunnel.com","proxied":true,"comment":"coding hub"}'
```

### 4.3 服务器安装 cloudflared（systemd，token 方式）

```bash
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared
mkdir -p /etc/cloudflared
cat > /etc/systemd/system/cloudflared.service <<EOF
[Unit]
Description=Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate run --token <TUNNEL_TOKEN>
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now cloudflared
journalctl -u cloudflared -f     # 出现 Registered tunnel connection 即成功
```

### 4.4 切换 HTTPS 与安全 Cookie

```bash
cd /opt/coding-hub
sed -i 's/# PLATFORM_SECURE_COOKIE/PLATFORM_SECURE_COOKIE/' .env
docker compose -f docker-compose.prod.yml up -d
```

---

## 5. Phase D（可选）— Zero Trust Access 保护控制台

- 在 Zero Trust 控制台添加 Self-hosted 应用，主机名 `codinghub.<DOMAIN>` → 源站 `https://codinghub.<DOMAIN>`（经隧道）。
- 策略：交互访问要求邮箱 OTP；机器调用（Agent 网关）如需走 Access，则用 Service Token（`CF-Access-Client-Id/Secret` 头），否则保持 `/gw/v1/*` 直连。
- 也可以拆分双主机名：`console.<DOMAIN>` 挂 Access，`gw.<DOMAIN>` 直连，互不干扰。

---

## 6. 验收清单

- [ ] `curl -fsS https://codinghub.<DOMAIN>/api/healthz` 200
- [ ] 浏览器 HTTPS 登录控制台（admin token），引擎页两个引擎健康
- [ ] 新建 `cp_xxx` 网关 Token，`curl https://codinghub.<DOMAIN>/gw/v1/models` 返回模型列表
- [ ] 真实推理一次（含 `stream=true` 的 SSE 透传）经隧道无异常
- [ ] 每日签到调度 nextRunAt 正确、触发一次有记录
- [ ] R2 出现 `snapshots/*.tar.enc` 与 `latest.tar.enc`；恢复演练通过
- [ ] 重启容器/服务器后 /data 完好（本地卷）， tunneling 自动重连
- [ ] 443（Xray）与 80（nginx）未受影响

---

## 7. 回滚

```bash
systemctl stop cloudflared            # 公网入口消失，平台回到 SSH 隧道访问
```
Agent 侧 base_url 改回 `http://127.0.0.1:8480`（SSH 隧道）即可。

---

## 8. 已知改动项 / 风险

1. **引擎面板链接**：`apps/server/src/service.ts` 的 `engineUiLinks()` 暴露 `http://127.0.0.1:3065/`（agent2api）等 loopback 地址，公网形态下无法直接打开——需在隧道模式下隐藏或改造（已记债务）。
2. **上游地域封锁**：Tunnel 不改变 ECS 出口 IP，OpenAI/Claude/Gemini 直连仍 403；供应商选择逻辑不变。
3. **备份快照间隙**：`docker pause` 期间（约 1–3 秒）请求会短暂挂起；快照失败时告警（日志 `/var/log/coding-hub-backup.log`）。
4. **单点**：ECS 单系统盘无快照（既有风险，见 `部署方案-香港ECS.md` §9），R2 快照是唯一的异地副本，务必定期演练恢复。

---

## 9. 费用

| 项目 | 金额 |
|---|---|
| Cloudflare Tunnel / DNS / R2（免费额度内） | $0 |
| 域名（已有则 $0；新注册约 $1–10/年） | 视情况 |
| ECS（既有，未变更） | ¥0.536/小时 |
