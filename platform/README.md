# Coding Hub

自研统一控制面，把 **Magpie**（Agent 接线/协议网关）与 **Agent2API**（账号池/额度/报表网关）组合成一个平台：

- 一个控制台：引擎状态、统一 Token、模型路由、账号台账、额度快照、用量看板
- 一个统一入口：`/gw/v1/*` 同时兼容 OpenAI Chat/Responses、Anthropic Messages；按模型路由到两个引擎
- 账号池操作：新增/启停/删除、签到、刷新余额，直接在控制台调用 Agent2API 的 HTTP API
- 每日签到：总开关、定时任务、WorkBuddy 一键 12:00 任务、立即执行与最近结果
- 扩展管理：Agent2API 插件安装/更新/停用/卸载；Magpie Profiles、供应商、路由组、Agent 字段
- 排障开关：可选的网关请求/响应正文捕获，默认关闭、按天自动清理
- 两个引擎保持独立进程、独立数据目录：升级互不影响，凭证不复制
- 同时提供桌面形态（Electron）与服务器形态（Node / Docker）

> 许可证：**AGPL-3.0**（见仓库根 `LICENSE` 与 `NOTICE`）。Agent2API 以 **AGPL-3.0** 官方二进制原样运行、未修改，本平台以独立进程 + HTTP 调用，不链接、不复制其源码。把本平台作为网络服务对外提供时，AGPL-3.0 §13 要求你提供完整对应源码；商用前请自行完成合规评估。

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

控制面不合并两套引擎的数据库：Agent2API 仍是账号池的唯一存储，Magpie 仍是 Agent 配置的存储；控制台的账号/插件/配置操作只是调用这两个引擎自己的 HTTP API，不直接写引擎数据库。控制面负责编排、鉴权、聚合、转发和操作代理。

## 快速开始（Windows）

要求：Node.js ≥ 22.5（使用内置 `node:sqlite`）、npm。

```bash
cd platform

npm install                 # 首次可加 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ 加速 Electron 二进制
npm run fetch-engines        # 下载官方引擎二进制，校验 SHA-256/发布方校验和
npm run build                # 构建 UI + 服务端 + 桌面服务 bundle
npm start                    # 启动控制面 http://127.0.0.1:8480
```

首次启动会生成管理员 Token：`data/admin-token.txt`。打开 `http://127.0.0.1:8480`，粘贴该 Token 登录。

也可以指定：

```bash
PLATFORM_ADMIN_TOKEN=cp_admin_xxx npm start
PLATFORM_PORT=9000 npm start
```

### 开发模式

```bash
npm run dev        # 控制面 :8480 + Vite 热更新 :5173
```

### 桌面形态

```bash
npm run build:desktop
# 输出 apps/desktop/release/Coding-Hub-win-x64-<electron>.zip
```

解压后运行 `Coding Hub.exe`。桌面壳会在 Electron utility process 中启动同一个控制面，并自动拉起两个引擎；关闭窗口会先优雅停止引擎，再退出。数据放在 `%APPDATA%\Coding Hub\data`（开发模式下同样如此）。

### 服务器形态

Windows 服务器（免安装，需 Node.js ≥ 22.5）：

```bash
npm run build:server-zip
# 输出 apps/desktop/release/Coding-Hub-server-win-x64.zip
```

解压后双击 `start.cmd`，默认监听 `0.0.0.0:8480`。数据、日志和 `admin-token.txt` 都在解压目录的 `data/` 下。

Docker：

```bash
docker compose up -d --build
# 打开 http://服务器IP:8480
```

Docker 构建会下载 Linux 引擎二进制；两个引擎仅监听容器内 loopback，8480 是唯一对外端口。

## 统一网关

创建客户端 Token：控制台 → 网关 → 创建 Token（只显示一次）。然后：

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8480/gw/v1
export OPENAI_API_KEY=cp_xxx

curl $OPENAI_BASE_URL/models -H "Authorization: Bearer $OPENAI_API_KEY"

curl $OPENAI_BASE_URL/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"magpie/deepseek-v4-pro","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

Anthropic 客户端：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8480/gw
export ANTHROPIC_API_KEY=cp_xxx
```

请求记录里的 `ms` 是**响应完整耗时**（流式请求算到最后一个字节）。客户端中途断开时记为 `499`，同时写一条 `WARN [gateway] stream cut by client after …` 日志——排查「跑到一半就断」时先看这两个地方。

### 模型命名与路由

| 请求模型 | 去向 | 说明 |
| --- | --- | --- |
| `pool/<model>` | Agent2API | 前缀自动剥离，进入账号池 |
| `magpie/<model>` | Magpie | 前缀自动剥离 |
| 显式规则匹配 | 规则指定引擎 | 控制台“模型路由”可增删 |
| 其他 | 默认引擎（默认 magpie） | 可在控制台切换默认引擎 |

规则支持精确模型名与 `*` 后缀通配。只有命名空间前缀（`pool/`、`magpie/`）会自动剥离；`claude*` 这类普通通配保留完整模型名。可以给规则指定目标模型来做别名映射。

### 跨引擎互通（裸模型名 + 接力）

客户端不需要知道某个模型归哪套引擎：

- **裸模型名**（`glm-5.3`、`hy4free`…）会同时查两边的模型目录，谁有就交给谁；两边都有时优先交给**启用账号更多**的那一侧——缓存命中余量和并发余量都更大。
- **显式规则与 `pool/` `magpie/` 前缀仍然权威**，指了哪台就是哪台，不会被改写。
- **分担与接力**：默认 `balance` 模式——按模型把请求**轮流分给每一个能服务它的引擎**（每个引擎内部仍是顺序固定选路，缓存不受影响），主候选不可用时自动顺延到下一个。`failover` 模式则只用一台、失败才切换。切换方式：`PLATFORM_CASCADE_MODE=balance|failover`。
- **失败熔断**：某个引擎刚拒绝过某模型（余额不足、登录失效等）后，60 秒内不会再被选中，避免对着死账号空转；冷却到期会自动再探一次。
- 接力会写 `WARN [gateway] cascade …`。可观测口径见 `/api/status` 的 `gateway.cascadeMode`、`gateway.failovers` 与 `federation.catalogModels / sharedModels`。

> 现状与前提：跨引擎互通只在「两边都有的模型」上真正生效。若 Magpie 只接入少数提供商，绝大多数模型由 Agent2API 的账号池提供，则实际能互接的就只有少数同名模型系列。要让两边的账号真正汇成一个池，需要在 Magpie 里接入更多提供商。

### 自动路由策略（控制面 → 账号池）

控制面会周期性为**有真实流量**的模型下发 per-model 路由配置，覆盖引擎的全局设置：

- **到期优先（expiry）**：某个模型的候选账号里有人额度即将到期（默认 3 天内），就只让这些账号参与，按最早到期排序，先把快过期的积分烧掉。
- **均衡轮询（spread，默认）**：没有人到期时，请求在该模型的所有可用账号间**轮流分配**，让没有账号闲着；同时按「会话」把同一对话钉在同一账号上，保住前缀缓存。

**为什么不是简单的轮询**：裸轮询会让每一轮落到不同账号，前缀缓存归零、首字节时间从 1–5 秒涨到几十秒（实测）。所以控制面给每个请求盖一个稳定的会话标识 `x-session-id`（客户端自己带了就用客户端的；否则取开头两条消息的哈希）——**不同对话轮换账号、同一对话始终同账号**，既均衡又保住缓存。实测：同一会话多轮稳定命中 `缓存 512/384`，不同会话落到不同账号。

需要轮询分摊时用环境变量切换（改完重启控制面）：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PLATFORM_ROUTING_POLICY` | `on` | 设为 `off` 停用自动策略（已下发的配置不会自动清除） |
| `PLATFORM_CASCADE_MODE` | `balance` | 跨引擎模式：`balance`（两边分担）/ `failover`（失败才接力） |
| `PLATFORM_ROUTING_SPREAD_STRATEGY` | `rotate` | `rotate`（所有账号轮流，推荐）或 `order`（固定队首，失败才顺延） |
| `PLATFORM_ROUTING_SPREAD_STICKY` | `session` | 会话粘性：`session`（同一对话钉在同一账号）/ `turn` / `auto` / `off` |
| `PLATFORM_EXPIRY_PRIORITY_DAYS` | `3` | 多少天内到期的额度进入「到期优先」 |
| `PLATFORM_ROUTING_POLICY_INTERVAL_MS` | `30000` | 策略重算间隔（下限 15 秒） |

> 引擎的全局路由设置（控制台 → 引擎原生面板）会被这里的 per-model 配置覆盖。要整体改用轮询，把 `PLATFORM_ROUTING_SPREAD_STRATEGY` 设成 `rotate`，而不是去改引擎。

### 每日推荐（总览页）

总览页的「今日推荐」把同一批事实翻译成给人看的候选清单：哪个模型、优先走哪些账号、为什么。

- 只读 Agent2API 账号池的积分包（`remain` / `expireAt`），不主动请求供应商。
- 排序 = 临期积分紧急度（0.5）+ 可用账号数（0.3，兼顾分摊速度）+ 临期积分量（0.2）。
- 有临期时只推荐确实有临期账号可用的模型；候选不足时用「纯分摊」候选补齐，保证有得选。
- 推荐窗口默认 30 天，独立于路由策略的 3 天应急窗口——窗口太短会让大部分日子都退化成「无临期」。
- 接口：`GET /api/recommendations`（60 秒缓存）、`POST /api/recommendations/refresh`（强制重算）。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PLATFORM_RECOMMEND_WINDOW_DAYS` | `30` | 推荐窗口：多少天内到期的积分算「临期」 |
| `PLATFORM_RECOMMEND_LIMIT` | `5` | 推荐候选数（前端至少展示 3 个） |
| `PLATFORM_RECOMMEND_MAX_MODELS` | `200` | 每次评估的模型上限（控制引擎压力） |

## 账号与额度

- 账号列表、启停、删除、签到、刷新余额都在控制台“账号”页完成；控制面调用 Agent2API 自己的 HTTP API，不直接改它的 SQLite。
- “新增 Agent2API 账号”选择 Provider 后提交；不同 Provider 的凭据字段不同，控制台用 JSON 透传。需要 OAuth/扫码/本地 ZIP 的步骤仍跳原生面板。
- 控制面每 15 秒从两个引擎拉取**展示用**快照，账号凭证不会复制到平台库。
- 额度快照来自 Magpie `/v1/magpie/quotas?kept=1`（不主动请求供应商）与 Agent2API `/api/accounts/usage/snapshot`（读取最近一次余额查询结论）。
- “刷新余额”按钮会显式触发供应商查询：Agent2API 走 `/api/accounts/usage`，Magpie 走 `/v1/magpie/quotas/refresh`。自动轮询仍然只读缓存，避免后台反复请求供应商。
- 两个引擎的账号删除/停用会在下一次轮询后同步到控制面；引擎不可达时保留最后一次快照，避免看板突然清零。

### 接入秒悟 Meoo 账号（命令行一键）

Meoo 的模型出口（`api.meoo.host` 的 OpenAI compatible-mode）只认「项目服务 AK」，而该 AK 只能从某个已开通云服务的 Meoo 项目里取。仓库自带的接入脚本把整套流程做成了一条命令：

```bash
cd platform
npm run meoo          # 等价于 node scripts/onboard.mjs meoo
```

流程：自动打开 Meoo 授权页 → 你完成阿里云登录与授权 → 脚本先找该账号**已开通云服务的现有项目**（找到就直接取项目服务 AK），没有才新建项目并开通云服务 → 注册进账号池（自定义提供商「秒悟 Meoo」）并复核。

可选参数：

| 参数 | 说明 |
| --- | --- |
| `--ak <meoo_ak_>` | 已有用户 API Key 时跳过浏览器登录（会先验证 Key 有效性） |
| `--no-open` | 只打印授权链接，不自动打开系统浏览器 |
| `--name <名字>` | 覆盖账号名（默认「秒悟 Meoo N」） |
| `--project <名字>` | 覆盖 Meoo 项目名（默认 `coding-hub`） |
| `--timeout <秒>` | 授权等待上限，默认 600 |

注意：

- **必须在本机运行**：授权回调走 `127.0.0.1` 本地端口，远程服务器上无法完成。
- 每个阿里云账号对应一个 Meoo 项目；**免费版云服务上限 1 个**，所以脚本会优先复用账号下已开通云的项目，不会重复建实例（新建只发生在账号还没有任何云项目时）。
- OAuth 令牌只在进程内存中用一次，不落盘；每次运行都是一次全新登录。
- 复用 Meoo 官方 CLI 的公开 `client_id` 与 `cli.compat` scope（官方不允许自助注册 OAuth 应用）。
- 仅限内部自用；Meoo 服务条款禁止转售/分发与未授权自动化。

### 接入 ModelBest（OCR 质量评估等，命令行一键）

ModelBest 的模型（含 OCR 质量评估 `MiniCPM-OCR-Jev`）走 OpenAI 兼容 Chat Completions，用平台自带的接入脚本一条命令入池：

```bash
cd platform
node scripts/onboard.mjs modelbest --key <sk-live-…> [--key <sk-live-…> …] [--name <账号名>]
```

流程：逐把向上游校验 key → 写入本地池配置 `data/modelbest-pool/pool.json`（可用 `MODELBEST_POOL_FILE` 覆盖；按值去重、热重载）→ 确保自定义提供商「ModelBest」指向本地池代理并建好账号 → 登记上游模型清单与别名。重复执行是幂等的。

| 参数 | 说明 |
| --- | --- |
| `--key <sk-live-…>` | 上游 API Key，可重复传入多把（每把都会先验证） |
| `--name <名字>` | 仅在需要补建账号时使用（默认「ModelBest 1」） |
| `MODELBEST_POOL_FILE` | 环境变量，覆盖默认池配置文件路径 |

调用：`pool/modelbest-ocr-jev`（别名）或 `pool/MiniCPM-OCR-Jev`（原始 ID）。

**为什么中间要过一层本地池代理**：Agent2API 对自定义提供商出站时会无条件把 `stream` 改写为 `true`，而 ModelBest 的 OCR 端点不支持 SSE——它在 `stream=true` 时返回 `Content-Type: text/event-stream` 却带单包裸 JSON，引擎按 SSE 解析取不到增量，回给客户端就是空内容。`data/modelbest-pool/proxy.mjs`（默认端口 8795）负责强制以 `stream=false` 调上游、把整包结果改写成标准 delta chunk 帧回给引擎，并做多 key 轮转与失败熔断。

- 代理必须常驻，否则 `pool/*` 的 ModelBest 调用会失败；`onboard.mjs modelbest` 会检测并在离线时提示启动命令。
- 真实 `sk-live-` 密钥只放在池配置里（与本机 `*-pool` 目录约定一致），引擎账号持的是池共享密钥。
- 用量观察看代理的 `/stats`，引擎侧不再按上游 key 分别统计。

## 定时签到

- “账号”页的“定时签到”面板直接管理 Agent2API 的调度器：总开关、每条任务的时间/Provider/启用状态、立即执行、删除。
- WorkBuddy 可以一键创建“每日 12:00 签到”任务；前提是已安装 Provider 插件并登录 WorkBuddy 账号，否则按钮不可用并给出提示。
- 调度由 Agent2API 进程执行：控制面/引擎需要在该时刻保持运行；控制面关闭后不会代替引擎签到。
- 签到失败、当天补签和重试策略由 Agent2API 自己处理；控制台展示最近结果和下次执行时间。

## 插件与 Magpie 配置

- “配置”页可以查看、安装、更新、启停、卸载 Agent2API 插件；安装/更新从插件发布仓库下载，由 Agent2API 自己校验并加载。
- Magpie 的 Profiles 可以保存当前配置、应用、重命名、删除；供应商和路由组用 JSON 编辑，提交给 Magpie 校验。
- 编辑已有 Magpie 供应商时，密钥字段会留空；留空表示保留原密钥，填写新值才会替换。
- Magpie Agent 没有创建/删除接口，只能修改已检测到的字段或重新扫描；完整的 Agent 接线页面仍在原生面板。

## 模型别名

- “设置 → 模型别名”集中管理 Agent2API 的模型映射：把客户端仍在使用的旧模型名指向引擎里的现有模型（例如 `hy4free` → `workbuddy/hy4std`）。
- 添加/删除立即生效，不需要重启引擎或修改客户端；别名会出现在 `/gw/v1/models` 的模型目录里。
- 映射由 Agent2API 持久化，控制面只做透传、不复制引擎数据；默认绑定的原 ID 不能删除，自定义提供商（`custom-*`）的映射仍在 Agent2API 面板维护。
- 典型场景：上游改名/下线导致调用返回 404 `model_not_found` 时，加一条映射即可恢复旧客户端配置。

## 端口

| 服务 | 默认 | 绑定 |
| --- | --- | --- |
| Coding Hub | 8480 | 127.0.0.1（Docker 为 0.0.0.0） |
| Magpie 网关 | 3425 | 127.0.0.1 |
| Magpie Web | 3430 | 127.0.0.1 |
| Agent2API | 3065 | 127.0.0.1 |

引擎端口不要对外暴露；外部只应访问控制面 8480。启动前监督器会检查这些端口；如果被其他进程占用会明确失败，不会误接管一个外部 Magpie/Agent2API 实例。需要并存时通过 `MAGPIE_GATEWAY_PORT`、`MAGPIE_WEB_PORT`、`AGENT2API_PORT` 改端口。

## 数据与安全

- 平台数据：`data/`（SQLite `platform.db`、日志、引擎子目录、`admin-token.txt`、`master.key`）。
- 引擎数据隔离在 `data/engines/<engine>/`，不读写用户已有的 `~/.config/magpie` 或 `~/.agent2api`。
- 账号池凭证由 Agent2API 自行加密（`account.key` 在其实例目录内）；控制面不复制账号凭证。
- 平台侧密钥（Agent2API 静态 Key、Magpie Web Key、Session 签名键）以 AES-256-GCM 信封存于 SQLite，主密钥在 `data/master.key`（0600，Windows 上取决于 ACL）。
- 客户端 Token 只存 SHA-256；创建时显示一次。
- 统一网关默认只记录元数据（时间、模型、引擎、状态、耗时），不落请求/响应正文。
- “设置 → 网关调试日志”可以开启正文捕获用于排障；开启后正文会写入 `data/platform.db`，可能包含源码、提示词或密钥，默认关闭并按保留期（1–30 天）自动清理。
- 生产服务器建议：`PLATFORM_MASTER_KEY` 通过密钥管理注入、`PLATFORM_SECURE_COOKIE=1` 配合 HTTPS 反代、限制 8480 的来源 IP。

## 引擎版本与升级

固定版本（`scripts/fetch-engines.mjs`）：

| 引擎 | 版本 | 资产 |
| --- | --- | --- |
| Magpie | v0.1.3711 | `magpie-cli-windows-amd64.exe` / `magpie-cli-linux-amd64` |
| Agent2API | v3.4.2 | `agent2api-server-windows-amd64.zip` / `agent2api-server-linux-amd64.tar.gz` |

升级流程：

1. 修改 `scripts/fetch-engines.mjs` 中的版本、资产大小与 SHA-256。
2. 若 Magpie 版本变化，同步 `SHA256SUMS` 中对应资产哈希；Agent2API 使用发布方 `.sha256`。
3. `npm run fetch-engines`（旧的 `.part` 会续传；脚本会尝试公共 GitHub 读缓存镜像，完成后仍校验官方 SHA-256，镜像只提供传输通道，不改变信任来源）。
4. `npm run verify` 通过后重启控制面。

Agent2API 的多供应商能力来自独立插件包；首次部署后可在控制台“配置”页安装，或到 Agent2API 原生面板安装。Agent2API 使用控制面预置的静态管理/网关 Key，首次打开面板时点击“复制面板 Key”并粘贴。Magpie 的链接已带 `?k=`，浏览器会自动换取 Cookie。

## 与两个上游项目的关系

- Magpie：MIT。可修改、可闭源集成；本仓库未修改其源码，仅调用官方二进制。上游不接受 PR，如需改代码需自行 fork。
- Agent2API：AGPL-3.0。本仓库**独立进程调用、不链接、不复制其源码**。把本平台作为网络服务对外提供或商业化时，AGPL-3.0 §13 要求提供完整对应源码；若要规避该义务，需改为 clean-room 自研账号池。
- 本平台自身以 AGPL-3.0 发布，与上述边界一致。

## 已知限制

- OAuth/扫码登录、本地 ZIP 插件安装、复杂 Provider 表单仍在原生面板完成；控制台负责能通过 HTTP API 完成的增删改查。
- Magpie 的 Agent 接线/Profiles 应用后的复杂状态编辑仍在原生面板；控制台只代理 Profiles、供应商、路由组和已检测 Agent 的字段修改。
- 服务器形态下，原生面板链接指向 `127.0.0.1`，远程访问需要 SSH 隧道或后续加入受控反代。
- 统一网关目前不做响应体改写；流式内容原样透传。
- 定时签到依赖控制面/Agent2API 进程持续运行，不是操作系统级定时服务。
- 正文调试日志一旦开启，会记录敏感内容；排障完成后应关闭并清空。
- 未执行 Docker 构建验证（当前机器未安装 Docker）；桌面 ZIP 与 Windows 服务器 ZIP 均已在干净目录解压启动验证，两个引擎健康且退出后端口释放。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| `binary incomplete` / `server binary missing` | 运行 `npm run fetch-engines`，完成后 `npm run verify` |
| 下载长期停在某个百分比 | 脚本会自动轮换镜像；也可直接重跑，`.part` 会续传。最终按官方 SHA-256 校验，失败会删除残片 |
| 引擎启动失败，detail 为 `port ... already in use` | 关闭占用端口的程序，或改 `MAGPIE_GATEWAY_PORT` / `MAGPIE_WEB_PORT` / `AGENT2API_PORT` |
| Agent2API 面板要求输入 Key | 控制台 → 引擎 → Agent2API → “复制面板 Key”，粘贴到面板首次输入框 |
| 新增账号提示“需要安装提供商插件” | 到“配置”页安装对应 Provider 插件，或在该页检查可安装插件 |
| WorkBuddy 一键签到按钮不可用 | 还没安装 Provider 插件或插件未声明 WorkBuddy 签到能力；先安装 `agent2api-providers`，再登录 WorkBuddy 账号 |
| 插件安装失败 | 检查 Agent2API 日志；插件发布包由 Agent2API 校验签名/哈希，失败时不会加载 |
| Magpie 供应商保存报 JSON 类型错误 | 使用控制台“编辑”生成的 JSON（已去掉只读字段）；不要直接粘贴原生面板返回的完整对象 |
| 额度快照为空 | 在原生面板完成一次账号余额/套餐读取，或点击账号行的“刷新余额”；控制面只读最近结论 |
| 调试日志没有记录 | 先在“设置”开启正文捕获；开关只影响之后的请求，再发一次网关请求并刷新 |
| 桌面应用启动即退出 | 确认使用 Electron 45+（内置 Node 22 的 `node:sqlite`）；`npm install` 后若 Electron 二进制缺失，执行 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js` |
| Windows Defender 拦截引擎或 Electron | 按 `engines/manifest.json` 的 SHA-256 核对后加白；不要跳过哈希校验 |

## 目录

```
platform/
├─ apps/server/       控制面服务（Fastify）
├─ apps/desktop/      Electron 壳 + 打包配置
├─ packages/core/     存储、加密、进程监督、聚合
├─ packages/engines/  Magpie / Agent2API 适配器
├─ packages/ui/       React 控制台
├─ scripts/           下载引擎、开发、验证、服务端 bundle
├─ engines/           官方引擎二进制（gitignore）
└─ data/              运行数据（gitignore）
```

## 常用命令

```bash
npm test                 # 核心单元测试
npm run verify           # 引擎哈希/大小、bundle、运行中健康检查
npm run build            # UI + 服务端 + 桌面服务 bundle
npm run build:desktop    # 便携式 Windows 桌面 ZIP
npm run build:server-zip # 免安装 Windows 服务器 ZIP
npm run dev              # 开发模式
npm run onboard -- list  # 查看各 provider 的接入方式与账号数
npm run meoo             # 接入一个秒悟 Meoo 账号（浏览器授权，自动托管）
```
