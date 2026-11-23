# Coding Hub（Token 工厂）

把 **Magpie**（Agent 接线 / 协议网关）与 **Agent2API**（账号池 / 额度 / 报表网关）组合成一个统一控制面。一个控制台管两个引擎、上百个账号、上千个模型。

- **统一网关**：一个 `/gw/v1/*` 入口，同时兼容 OpenAI Chat/Responses、Anthropic Messages，外加图片、语音、视频、向量、重排
- **账号池运营**：账号增删启停、额度快照、定时签到、新手成长任务、额度探测
- **智能路由**：到期优先烧积分 + 均衡轮询 + 会话粘性保前缀缓存 + 跨引擎接力 + 失败熔断
- **调度网**：把「模型 × 账号」矩阵画出来，给出半自动治理建议
- **福利聚合**：多源抓取免费额度活动，一键接入账号池
- **多形态部署**：桌面（Electron）、免安装 Windows 服务端、Docker

详细配置、端口、排障见 **[platform/README.md](platform/README.md)**。

---

## 功能总览

### 1. 统一模型网关 `/gw/v1/*`

一个入口接所有客户端，按模型名路由到两套引擎。

| 端点 | 说明 |
|---|---|
| `/v1/chat/completions` | OpenAI Chat Completions（含 SSE 流式） |
| `/v1/responses` | OpenAI Responses API |
| `/v1/messages`、`/v1/messages/count_tokens` | Anthropic Messages 原生格式 |
| `/v1/embeddings` | 向量 |
| `/v1/rerank` | 重排 |
| `/v1/images/generations`、`/v1/images/edits` | 文生图 / 图生图 |
| `/v1/audio/speech` | TTS 文字转语音 |
| `/v1/audio/transcriptions`、`/v1/audio/translations` | ASR 语音转文字 / 翻译 |
| `/v1/videos`、`/v1/videos/{id}`、`/v1/videos/{id}/content` | 视频生成与取文件 |
| `/v1/models` | 聚合两引擎的模型目录，带能力标记 |

**路由规则**

| 请求模型 | 去向 |
|---|---|
| `pool/<model>` | Agent2API（前缀剥离） |
| `magpie/<model>` | Magpie（前缀剥离） |
| 显式规则（精确 / `*` 通配） | 规则指定引擎，可做别名映射 |
| 裸模型名 | 两边都查，谁有给谁；都有则优先启用账号多的一侧 |

**跨引擎接力**：`balance` 模式下按模型轮流分给每个能服务的引擎，主候选失败自动顺延；`failover` 模式只用一台、失败才切换。某引擎拒绝过某模型后 60 秒内不再选中（失败熔断）。

**会话粘性**：自动为每个请求盖 `x-session-id`（客户端带了就用客户端的，否则取开头两条消息哈希）。不同对话轮换账号、同一对话始终同账号 —— 既均衡又不打掉前缀缓存。

### 2. 自动路由策略

控制面周期性为**有真实流量**的模型下发 per-model 配置，覆盖引擎全局设置。

- **到期优先（expiry）**：候选账号里有额度即将到期（默认 3 天内），就只让这些账号参与，按最早到期排序，先把快过期的积分烧掉。
- **均衡轮询（spread）**：没有临期时，请求在可用账号间轮流分配；同一对话钉在同一账号保缓存。
- **失败熔断**：拒绝过的账号短期冷却，避免对着死账号空转。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PLATFORM_ROUTING_POLICY` | `on` | 设 `off` 停用自动策略 |
| `PLATFORM_CASCADE_MODE` | `balance` | `balance` 两边分担 / `failover` 失败才接力 |
| `PLATFORM_ROUTING_SPREAD_STRATEGY` | `rotate` | `rotate` 所有账号轮流 / `order` 固定队首 |
| `PLATFORM_ROUTING_SPREAD_STICKY` | `session` | `session` / `turn` / `auto` / `off` |
| `PLATFORM_EXPIRY_PRIORITY_DAYS` | `3` | 多少天内到期算临期 |
| `PLATFORM_ROUTING_POLICY_INTERVAL_MS` | `30000` | 策略重算间隔（下限 15 秒） |

### 3. 账号池管理

- **账号操作**：新增、启用/停用、删除、改字段，直接调用引擎自己的 HTTP API，不碰引擎数据库
- **额度快照**：每 15 秒拉取展示用快照（只读缓存，不主动打供应商）；点「刷新余额」才显式查询上游
- **一键签到**：单账号签到、批量签到、定时签到任务（时间 / Provider / 启停）、签到记录、签到中心
- **新手成长任务**：账号级新手任务、校园任务、出行任务，以及出行日程管理
- **额度探测**：逐个或批量探测福利活动的可用状态（`ok` / `failed` + 错误原因 + 探测时间）

### 4. 账号接入（Onboarding）

命令行 `npm run onboard` 或控制台面板，按 Provider 自动选接入方式：

| 方式 | 适用 | 说明 |
|---|---|---|
| `oauth` | 网页/设备授权流 | 发起授权、给出链接、轮询到落库 |
| `token` | 粘贴上游 API 令牌 | 直接写入账号池 |
| `sms` | 短信验证码流 | 发送验证码 + 校验（`loomy`） |

内置支持的 Provider：`modelscope`、`autoclaw`、`astudio`、`workbuddy`、`qoder`、`trae`、`raccoon`、`kuku`、`catpaw`、`zcode`、`officeace`、`qwenwork`、`codearts`、`atomcode`、`lobsterai`、`doubaowork`、`loomy`（多数含 `-intl` 国际版）。

### 5. 调度网（Account Mesh）

把两个引擎的账号、额度、真实流量和「模型 → 账号候选队列」聚合成一张矩阵表：

- 每个模型能落到几个账号、谁被 block
- 每个账号还剩多少额度、最早哪天到期、多久没被用过、成功率多少
- 基于这些事实给出**半自动**建议（启用 / 禁用 / 签到 / 刷新），管理员勾选后一键下发

> 分工：自动路由策略负责**实际选路**；调度网只负责**把网画出来**并给边缘治理建议，不抢路由的活。

### 6. 每日推荐

把临期积分翻译成给人看的候选清单：今天该用哪个模型、优先走哪些账号、为什么。

- 排序 = 临期紧急度（0.5）+ 可用账号数（0.3）+ 临期积分量（0.2）
- 推荐窗口默认 30 天，独立于路由策略的 3 天应急窗口

| 环境变量 | 默认 |
|---|---|
| `PLATFORM_RECOMMEND_WINDOW_DAYS` | `30` |
| `PLATFORM_RECOMMEND_LIMIT` | `5` |
| `PLATFORM_RECOMMEND_MAX_MODELS` | `200` |

### 7. 福利聚合（羊毛）

多源并行抓取免费额度活动，识别平台、补齐接入信息，一键接入账号池。

| 数据源 | 内容 |
|---|---|
| `aihot.news/free-tokens` | 免费 Token 活动页 |
| `aihot.news/all` | 新闻流（挖掘尚未上架的新活动） |
| `open-free-llm-api/awesome-freellm-apis` | 免费 LLM API 状态表 |
| `panxunying/ai-coding-welfare` | AI Coding 中转站 / 公益站聚合 |
| `AIPMAndy/FreeToken` | 免费 Token 汇总 |

- **Provider 注册表**：为常见平台补齐 `base_url`、注册入口、协议与建议引擎，让「看到活动」直接变成「可接入」
- **接入动作**：`connect`（新建）、`connect-rotate`（追加轮换账号，不覆盖旧密钥）、`dismiss`（忽略）
- **模型刷新**：拉取上游模型清单并登记别名

### 8. 多引擎配置管理

**Agent2API**
- 自定义提供商：增删、模型清单编辑、从上游 `fetch-models` 自动拉取
- 模型别名映射：旧模型名 → 现有模型（上游改名/下线时救回客户端配置）
- 插件管理：查看、安装、更新、卸载、启停，带下载进度

**Magpie**
- Profiles：保存 / 应用 / 重命名 / 删除
- 供应商：增删改（密钥留空表示保留原值）
- 路由组：增删改
- Agent 字段：修改已检测 Agent 的字段、重新扫描

### 9. 语音（TTS / ASR）

| 协议 | 模型 |
|---|---|
| Rime | Rime Coda、Rime Mist v3 |
| ElevenLabs | v3、Flash v2.5、Multilingual v2 |

- 多 key 池：落库、轮换排序、失败计数、启停、单 key 测试
- 格式协商：OpenAI 格式 → 上游格式映射，不支持时回落 MP3
- 支持中文（ElevenLabs 补齐 Rime 的中文短板）

### 10. 生图

- 走网关图片通道，复用完整的模型路由与账号调度
- 支持尺寸白名单校验（上游实测 1024/2048 可用）
- 生成后 b64 落盘到 `data/images/`，不依赖上游短命 URL
- 命令行：`npm run image -- "提示词" [--size 2048x2048] [--model ...]`

### 11. 用量看板

- 按模型聚合：请求数、Token 总量、输入/输出/缓存拆分、缓存命中率
- 按天对照：两引擎分列、按日期倒序
- 统计窗口 24h / 自定义

### 12. 网关调试

- 默认只记元数据（时间 / 模型 / 引擎 / 状态 / 耗时），不落正文
- 可开启正文捕获排障，写入 `platform.db`，按保留期（1–30 天）自动清理
- 流式请求记录完整耗时；客户端中途断开记 `499` 并写 WARN 日志

### 13. 引擎生命周期

- 启动 / 停止 / 重启 / 状态查询
- 实时日志查看
- 原生面板跳转链接（带认证参数）
- 单实例守护 + 指数退避重启 + 端口占用检查

### 14. 安全

- 平台侧密钥 AES-256-GCM 信封加密存于 SQLite，主密钥 `data/master.key`
- 客户端 Token 只存 SHA-256，创建时显示一次
- 管理员 Token 可轮换
- 引擎数据完全隔离在 `data/engines/<engine>/`，不读写用户已有的 `~/.config/magpie` 或 `~/.agent2api`

---

## 快速开始

要求：Node.js ≥ 22.5（使用内置 `node:sqlite`）、npm。

```bash
cd platform
npm install
npm run fetch-engines    # 下载官方引擎二进制，校验 SHA-256
npm run build
npm start                # http://127.0.0.1:8480
```

首次启动生成管理员 Token：`platform/data/admin-token.txt`，打开控制台粘贴登录。

```bash
PLATFORM_ADMIN_TOKEN=cp_admin_xxx npm start   # 指定 Token
PLATFORM_PORT=9000 npm start                   # 指定端口
npm run dev                                    # 开发模式（Vite 热更新 :5173）
```

**桌面形态**：`npm run build:desktop` → 解压运行 `Coding Hub.exe`，数据在 `%APPDATA%\Coding Hub\data`。

**Windows 服务端**：`npm run build:server-zip` → 解压双击 `start.cmd`，监听 `0.0.0.0:8480`。

**Docker**：`docker compose up -d --build`。

## 架构

```
Agent / CLI / IDE
        │  Authorization: Bearer cp_xxx
        ▼
┌──────────────────────────────┐
│ Coding Hub :8480             │
│  /            控制台 UI      │
│  /api/*       管理 API       │
│  /gw/v1/*     统一模型网关   │
│  SQLite       台账/路由/Token│
└───────┬───────────────┬──────┘
        │ loopback      │ loopback
┌───────▼──────┐  ┌─────▼─────────┐
│ Magpie :3425 │  │ Agent2API:3065│
│ web    :3430 │  │ 账号池/插件    │
└──────────────┘  └───────────────┘
```

控制面不合并两套引擎的数据库：Agent2API 仍是账号池的唯一存储，Magpie 仍是 Agent 配置的存储。控制台只是调用这两个引擎自己的 HTTP API。

## 端口

| 服务 | 默认 | 绑定 |
|---|---|---|
| Coding Hub | 8480 | 127.0.0.1（Docker 为 0.0.0.0） |
| Magpie 网关 | 3425 | 127.0.0.1 |
| Magpie Web | 3430 | 127.0.0.1 |
| Agent2API | 3065 | 127.0.0.1 |

引擎端口不要对外暴露，外部只应访问 8480。端口被占用时可改 `MAGPIE_GATEWAY_PORT` / `MAGPIE_WEB_PORT` / `AGENT2API_PORT`。

## 目录

```
.
├─ LICENSE                 AGPL-3.0
├─ NOTICE                  上游项目归属与许可证边界
└─ platform/
   ├─ apps/server/          控制面服务（Fastify）— 网关、路由、账号、福利
   ├─ apps/desktop/         Electron 壳 + 打包配置
   ├─ packages/core/        存储、加密、进程监督、聚合
   ├─ packages/engines/     Magpie / Agent2API 适配器
   ├─ packages/ui/          React 控制台（10 个页签）
   └─ scripts/              下载引擎、开发、验证、构建、接入脚本
```

`platform/engines/`（引擎二进制）与 `platform/data/`（运行数据）不入库，由 `npm run fetch-engines` 和首次启动生成。

## 常用命令

```bash
npm test                  # 单元测试（core + server + engines）
npm run verify            # 引擎哈希/大小、bundle、健康检查
npm run build             # UI + 服务端 + 桌面 bundle
npm run build:desktop     # 便携式 Windows 桌面 ZIP
npm run build:server-zip  # 免安装 Windows 服务器 ZIP
npm run dev               # 开发模式
npm run onboard -- list   # 查看各 provider 接入方式与账号数
npm run image -- "一只猫"  # 命令行生图
```

## 许可证

本项目以 **AGPL-3.0** 发布，全文见 [LICENSE](LICENSE)。

**边界**：本平台通过独立进程 + HTTP 调用使用 [Agent2API](https://github.com/aimod-cc/Agent2API)（AGPL-3.0）与 [Magpie](https://github.com/yetone/magpie-releases)（MIT）的**官方二进制**，不链接、不复制、不修改其源码。详见 [NOTICE](NOTICE)。

把本项目作为网络服务对外提供时，AGPL-3.0 §13 要求提供完整对应源码（含你的修改）。商用前请自行完成合规评估。

## 安全

- 仓库**不含任何真实 API Key、账号凭据或运行数据库**；`platform/data/` 已被 `.gitignore` 排除
- 网关默认只记录元数据，不落请求/响应正文；正文捕获需显式开启
- 引擎端口只监听 loopback，外部只应访问 8480
- 生产建议：`PLATFORM_MASTER_KEY` 走密钥管理注入、`PLATFORM_SECURE_COOKIE=1` 配合 HTTPS 反代、限制 8480 来源 IP

发现安全问题请勿公开提 Issue，先私下联系维护者。

## 已知限制

- OAuth / 扫码登录、本地 ZIP 插件安装、复杂 Provider 表单仍在引擎原生面板完成
- 定时签到依赖控制面 / Agent2API 进程持续运行，不是操作系统级定时服务
- 跨引擎接力只在两边都有的模型上真正生效
- 服务器形态下原生面板链接指向 `127.0.0.1`，远程访问需 SSH 隧道或反代
- 网关目前不做响应体改写，流式内容原样透传
- 未执行 Docker 构建验证；桌面 ZIP 与 Windows 服务端 ZIP 已在干净目录解压启动验证
