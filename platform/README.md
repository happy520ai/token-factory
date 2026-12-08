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

> 当前定位：**个人/团队内部自用**。Agent2API 以 **AGPL-3.0** 原样运行、未修改；对外分发或商用前必须重新评估许可证义务。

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
cd F:\token管理工厂\platform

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

解压后运行 `Coding Hub.exe`。首次运行（Windows 打包版）会自动在当前用户桌面创建或更新 `Coding Hub.lnk`，以后可直接从桌面进入；应用菜单「创建/更新桌面快捷方式」也可手动补建。桌面壳会先显示启动页面，在 Electron utility process 中启动同一个控制面，并自动拉起两个引擎；收到本次子进程的就绪消息后才进入控制台。关闭窗口会请求优雅停止引擎，最多等待 8 秒后强制结束控制面。数据默认放在 `%APPDATA%\Coding Hub\data`（开发模式下同样如此；可用 `PLATFORM_DATA_DIR` 覆盖）。

- **单实例**：再次打开桌面应用会还原并聚焦已有窗口，不重复启动控制面。
- **故障提示**：缺少构建文件、显式端口占用、启动超过 90 秒或控制面异常退出，都会显示错误对话框和数据目录位置，不会自动连接或停止其他已运行的服务。
- **端口隔离**：打包版默认使用控制面 `8480`、Magpie `3425/3430`、Agent2API `3065`；如果这些默认端口已被本机其他服务占用，桌面版会为本次实例自动选择空闲端口并在控制台配置中显示。通过 `PLATFORM_PORT` 或引擎端口环境变量显式指定时保持严格占用失败，便于排障和自动化部署。
- **菜单**：「应用」可打开数据目录（包含 `admin-token.txt`）、日志目录或在系统浏览器中打开控制台；`Ctrl+R` 刷新，视图菜单支持缩放、全屏和开发者工具，`Ctrl+Q` 退出。
- **外部链接**：HTTP(S) 外链交给系统默认浏览器；不允许网页在桌面窗口中打开外部站点或调用任意系统协议。
- **验证**：在 `platform` 下运行 `npm --workspace @coding-hub/desktop test` 执行桌面生命周期回归测试，`npm --workspace @coding-hub/desktop run typecheck` 检查壳脚本语法。先构建服务端和 UI 后，可运行 `npm --workspace @coding-hub/desktop run test:smoke` 驱动真实 Electron 窗口登录并打开设置，随后检查关闭时服务是否停止；运行 `npm --workspace @coding-hub/desktop run test:shortcut` 会启动便携 exe，读取 Windows `.lnk` 并确认桌面快捷方式目标和工作目录指向当前发布 exe；运行 `npm --workspace @coding-hub/desktop run test:port-conflict` 会在默认端口已被占用时启动便携 exe，确认桌面版自动切换控制面和引擎端口后仍能访问 `/api/healthz` 并正常退出；冒烟使用临时数据目录、空引擎目录和独立端口，不读取既有账号，截图保留在命令输出的临时目录。

桌面包不自带系统浏览器、官方 CLI 或所有工具运行时；共用 Web UI 中各工具的额外安装要求仍然适用。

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

## 网页端登录与账号接入

“账号 → 新增 Agent2API 账号 → 网页授权注册”和“福利 → Token 羊毛 → 接入”按 Provider 的实际能力分流：

- **豆包工作**：打开服务端隔离浏览器的实时画面。你手动完成官方页面的登录、扫码或验证码，再点击“完成授权”；确认同一授权会话的账号入池后才显示成功。支持鼠标、拖动、滚动、键盘及中文/移动端输入，不需要粘贴 Cookie 或 Token。
- **Loomy**：使用短信表单。只有点击“发送验证码（真实短信）”才发短信；发送后有 60 秒重发倒计时，不会自动发送或重试。
- **设备/OAuth 授权**：保留官方授权链接与入池状态轮询；**令牌接入**仍使用对应插件的凭据字段，不把支持登录的 Provider 一律显示为 API Key 表单。

隔离授权需要服务器上存在可用的 Chrome、Edge 或 Chromium，并允许启用浏览器沙箱。没有可用浏览器或沙箱启动失败时会明确提示，不会回退读取访问者电脑上的浏览器资料，也不应通过 `--no-sandbox` 绕过保护。默认 Docker 镜像未安装浏览器；使用隔离授权前需另行准备受支持的浏览器运行环境，其他网页功能不依赖它。

授权画面和浏览器输入仅供发起授权的管理员会话访问；导航限于受支持的官方域名，禁止任意 URL、私网地址和下载。点击关闭、刷新/离开网页、授权完成或到期时会请求清理隔离会话；异常断线仍由服务端到期清理。浏览器实际运行在服务器上，因此仅在你信任的服务器部署，并通过 HTTPS 访问；扫码、验证码和官方风控仍需你本人完成。

反向代理改变公开地址时，可设置 `CODING_HUB_PUBLIC_ORIGIN` 为实际对外 Origin，例如 `https://hub.example.com`（不带路径），保持授权接口的同源校验。

本地验证（不会提交真实登录或发送短信）：

```bash
node node_modules/tsx/dist/cli.mjs --test apps/server/test/web-login.test.ts
npm run build:ui
node scripts/test-web-login-ui.mjs
```

浏览器界面检查使用本地模拟接口并阻断站外请求；通过不代表真实官方登录、验证码或线上风控已验证。

## 福利雷达（多源聚合 + 统一判定）

「福利 → 福利雷达」把各家免费额度/羊毛汇成一张表，并在**服务端**统一判定三种口径：获取方式、真福利、时效。页面与推送共用同一套判定，不存在「网页看到、推送另算」的两套标准。

### 聚合来源（每源独立成败，失败不影响其它源）

| 来源 | 形态 | 说明 |
| --- | --- | --- |
| AIHOT Token 羊毛 | 活动级 | 指向具体活动：每日/每月/限时、额度、有效期、是否需实名 |
| AIHOT 新闻挖掘 | 资讯 | 只在标题命中活动关键词时收录 |
| awesome-freellm-apis | Provider 级 | 免费 API 清单，带 `base_url` 与注册入口 |
| FreeToken 额度大全 | Provider 级 | Markdown 表格，含人工复核日期与限时活动 |
| AI Coding 福利站 | Provider 级 | 注册送额度 + 每日签到 |
| GamerPower 免费游戏 | 活动级 | JSON 接口，含价值与截止时间 |
| free-for-dev | Provider 级 | 开发者免费额度清单（GitHub README 解析） |
| IsThereAnyDeal 喜加一 | 活动级 | RSS |
| LLM 免费额度情报 | 资讯 | 额度**变更播报**，形态锁为 `info`，不参与真福利判定 |
| NodeLoc 中文羊毛 | 活动级 | RSS |
| SharewareOnSale 限免软件 | 活动级 | RSS |

RSS/Atom 解析在 `apps/server/src/radar-sources.js` 自带实现，**不新增第三方依赖**。

### 判定口径

- **获取方式**（六档）：`free` 直接白嫖 / `conditional` 有条件 / `lottery` 抽奖 / `trial` 试用 / `promo` 推广 / `paid` 需付费，外加 `unknown`。价格维度回答「要不要钱」，这个维度回答「能不能确定拿到」——「抽 200 份会员」和「免费体验 7 天」价格都是 0，但显然不是一回事。
- **真福利**：需要免费信号 + 可领取证据；命中「免费额度已取消」等撤销表述、或标题是求助疑问的，一律不算。
- **时效**：时效性条目首次发现超过 14 天判「过时」，有截止时间且已过判「过期」；常青清单（provider 级额度表）不按时间过期。首次发现时间存在 `deal_feed.first_seen_at`，重复同步不会刷新。
- 判定结果会带**理由文本**，页面直接展示，便于人工核对。

分类与过滤逻辑在 `apps/server/src/deal-enrichment.js`，`/api/deals` 支持 `q / obtain / category / kind / freebieOnly / freshOnly / maxAgeDays / minScore / source` 参数，页面与接口同口径。

### 接入

「接入」按 Provider 实际能力分流（OAuth 授权链接 / 隔离浏览器 / 短信验证码 / 粘贴令牌），账号页与福利页共用 `packages/ui/src/OnboardLauncher.tsx` 一套实现。

本地验证（不会提交真实登录或发送短信）：

```bash
node node_modules/tsx/dist/cli.mjs --test apps/server/test/deal-enrichment.test.ts
node scripts/verify-radar-panel.mjs   # 需要 8480 在跑；只读，不改平台状态
```

## 手机扫码登录（免 Token 进入控制台）

没有带着管理员 Token 时，可以在登录页点「用手机扫码登录」：电脑生成二维码，手机连同一个可信 Wi-Fi 扫码并在手机上确认，电脑随即拿到会话。设置页可以查看已绑定手机并随时撤销。

安全模型（都在服务端）：

- **只有服务器本机能生成二维码**：`/api/pairing/start` 只接受 loopback 请求、Host 必须与端口一致、非 GET 必须同源；跨站一律 403。
- **二维码只是一次性 challenge，不是身份**：3 分钟有效，过期即失效，同时最多 8 个待确认。
- **首次绑定要双向确认**：手机上确认后，还必须在这台电脑上再点一次「完成绑定」，之后只认已绑定的手机。
- **局域网监听惰性打开**：只有点了生成二维码才起一个独立端口，二维码过期自动关闭；不点完全不监听。
- **手机端页面不接触任何凭据**：没有 Token、没有会话、不代理任何管理接口。
- 开关：`PLATFORM_PAIRING=1` 启用（桌面形态默认开，见 `apps/desktop/main.js`），设为 0 关闭。

已知边界：手机与电脑必须在同一局域网；服务器形态若部署在公网机器上建议保持关闭。

## CCode 官方客户端托管（独立入口）

此入口使用隔离安装的官方 CCode CLI **1.12.2**，不是统一网关适配器。2026-11-29 的真实验收中，官方客户端以 `ccodepro/deepseek-v4.1-flash-free` 返回 `CCODE_OK`；外部 API 的套餐限制不能据此视为解除，不应为了使用免费客户端模型而重新启用已受限的网关账号。

在 `platform` 目录运行（要求当前机器已完成官方客户端安装、隔离工作区信任和托管账号配置，且本地 Coding Hub :8480 / Agent2API :3065 正在运行）：

```bash
npm run ccode -- status    # 检查固定版本、隔离目录与凭据来源
npm run ccode -- models    # 通过官方客户端列出模型
npm run ccode -- open      # 打开交互客户端，默认选择已验收的免费模型
npm run ccode -- probe     # 发起一次最小真实请求，预期返回 CCODE_OK
npm run test:ccode         # 本地回归测试，不调用上游、不使用真实密钥
```

- 安装位于 `data/tools/ccode-cli/`；HOME、配置和会话位于 `data/ccode/home/`，工作目录为 `data/ccode/work/`。不修改全局 CLI，不读取全局客户端配置，不把当前源码目录作为客户端工作区。
- 每次运行只读取已托管的单个 CCode 账号；凭据从引擎受管存储取出后，仅在内存中注入子进程 `CCODE_RUNTIME_KEY`，配置使用官方支持的 `apiKeyEnv`。不接受命令行明文 Key，不把 Key 写入客户端配置或日志。运行数据均在 Git 忽略范围内；环境变量隔离不等于防御本机管理员，应只在可信机器运行。
- `probe` 只允许 `ccodepro/<model>-free` 标识，使用 `plan` 模式，不启用自动批准、不复用会话。请求会消耗上游实际适用的额度；免费模型名不保证永久免费或持续可用。脱敏报告写入 `data/logs/ccode-client-*.json`。
- `open` 是完整的交互式官方客户端：仍需按界面审核操作与模型选择，不代表操作系统沙箱，也不应在界面切换到未经确认费用的模型。
- `connect` 仅用于初始官方交互接入，**不是安装器或通用登录器**：它会把现有托管 Key 提交到官方连接界面，并把该 Key 的本地明文副本清理为环境变量配置；已经配置好的机器无需重复运行。不存在安装文件、托管账号或预期配置时会报错，不会自动安装或绕过官方授权。

### Web / 桌面共用 CCode 终端

控制台侧栏「工具 → CCode 终端」（`#ccode`）复用 `/api/ccode/*` 服务端接口，通过 xterm.js 展示官方 CLI 的受控 PTY；桌面版加载同一套界面。进入页面只读状态，**不会自动连接账号或启动 CLI**。

- 首次使用：若尚未信任隔离工作区，先创建「配置 / 信任工作区」会话并亲自审核官方提示；结束会话后点击「连接托管账号」，就绪后再创建普通会话。CLI 与 PTY 必须已安装，页面不提供安装器，也不接收手填 Key。
- 登录会话与同源校验覆盖 HTTP / WebSocket；终端票据绑定登录身份、30 秒过期且只能使用一次。断线重连会申请新票据并重放有上限的已脱敏输出，关闭终端视图不结束进程；「结束」或退出登录才主动终止相应会话。
- 最多同时运行 3 个会话，空闲 30 分钟或运行满 8 小时自动结束；输出缓存、连接数、输入速率和慢消费者均有限制。子进程仅注入当前托管 Key，不继承其他上游凭据。脱敏用于减少意外泄露，不能把完整交互客户端视为操作系统沙箱，也不替代对终端操作、模型费用和文件访问的人工审核。
- 网关调度开关与官方客户端使用资格分开：保持唯一 CCode 托管账号即可，**不要为此重新启用已受限的网关账号**。会话只保存在服务进程内，服务重启会结束它们；此功能不改变统一网关的路由或上游套餐权限。

本地验收（不调用上游、不使用真实 Key）：

```bash
node --import tsx --test apps/server/test/ccode.test.ts apps/server/test/ccode-routes.test.ts apps/server/test/ccode-runtime.test.ts
npm --workspace @coding-hub/ui test
npm run build:ui
node scripts/test-ccode-ui.mjs
```

浏览器脚本使用合成 HTTP / WebSocket 夹具并阻断站外连接，覆盖显式操作、首次配置、输入门控、缩放、换票重连、回放去重、关闭视图保留会话、退出后只读及移动端布局；不代表真实官方服务或桌面安装包已完成端到端验收。新增服务端接口需在维护窗口重启服务后才会生效；不要为验收自动中断正在使用的网关。

## 隐私自查：本地数据与免费在线源分开

“隐私自查”保留原有本地只读查询，另设需要明确出网同意的免费在线区域；**不会因为本地未命中而自动调用第三方**。免费源只支持邮箱泄漏来源和密码出现次数，不提供手机号、证件号、QQ 或原始泄漏数据的在线查询。

- **LeakCheck Public**：无需 Key，邮箱先在服务器转小写并计算 SHA-256，仅向固定官方端点发送前 24 位哈希；确定性截断哈希仍可能被关联，不等于匿名。页面提供 `Powered by LeakCheck` 来源链接。接口、限制与使用要求见 [官方文档](https://docs.leakcheck.io/public-api/lookup)。
- **HIBP Pwned Passwords**：无需 Key。密码只在浏览器内计算 SHA-1，仅将前 5 位哈希发给本机代理，再由代理向官方 range API 请求填充响应；完整密码、哈希后缀和最终比对不离开浏览器。不支持 Web Crypto 的浏览器会明确禁用，不回退上传明文。见 [官方文档](https://haveibeenpwned.com/API/v3#PwnedPasswords)。
- **XposedOrNot**：已接入无需 Key 的邮箱检查，但免费许可限个人低频使用，**默认关闭**；管理员确认个人使用范围或已获相应许可后，可设置 `CODING_HUB_XON_PERSONAL_USE=1` 再启动服务。该源会收到完整邮箱，页面先告知再允许勾选；本进程另限 25 次/小时、100 次/天，服务方按 IP 共享实际额度，重启不会重置上游额度。商业用途不要仅凭此开关视为获准。见 [API 文档](https://xposedornot.com/api) 与 [条款](https://xposedornot.com/terms)。

在线请求仅限已登录的管理员，通过以下固定管理端点发起，不加入模型目录、模型转发或网关 Token 接口：

- `GET /api/leak-check/online/status`：只读本地配置，不触发第三方请求；`enabled` 表示本地配置允许，不是实时可用性探测。
- `POST /api/leak-check/online/query`：仅接受 `{q, providers, authorized: true, externalConsent: true}` 的单邮箱查询，`providers` 必须明确指定可用源。
- `POST /api/leak-check/online/password`：仅接受 `{prefix, authorized: true, externalConsent: true}`，`prefix` 为 5 位大写十六进制；原始密码、完整哈希、自定义 URL 和额外参数均拒绝。

输入、结果不写平台查询历史或模型请求日志；所有响应 `no-store`。免费在线查询另限每个管理凭据 10 次/分钟，各源在本机共享秒级限速；超时、限流、格式错误和部分失败均明确显示，**不能视为未命中**。不自动重试、不批量查询、不绕过服务方限制。第三方仍可见服务器 IP；请仅在可信部署上通过 HTTPS 使用，反向代理也应禁用这些路径的请求体和查询日志。

“查询时间”不是数据更新时间；未发现记录不代表没有泄漏。所有检查均使用合成夹具和模拟网络验证，不会把真实邮箱或密码提交给第三方来做自动验收。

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

### Bivia 决策 API（独立类型化端点）

Bivia 不是 Chat Completions 模型，不出现在统一聊天模型目录。控制台「配置 → Bivia 决策 API 密钥池」可录入 Articul8 API key；密钥以 AES-256-GCM 加密保存在平台数据库，管理列表只返回掩码。请求使用 Coding Hub 客户端 Token 鉴权，平台在上游轮换已启用的 Bivia key。

```bash
curl http://127.0.0.1:8480/gw/v1/bivia/boolean \
  -H "Authorization: Bearer cp_xxx" \
  -H "Content-Type: application/json" \
  -d '{"state":"Customer threatened to cancel today.","question":"Is this urgent?"}'
```

支持官方决策端点 `boolean`、`choice`、`decide`、`score`、`set`、`span`、`extract`、`ground`、`ds` 和 `v1/systemone`；模型发现与能力检查分别为 `GET /gw/v1/bivia/models`、`GET /gw/v1/bivia/capabilities`。请求通过专用上游适配器发送至 `api.articul8.ai`，不是 OpenAI 的 `/v1/chat/completions` 格式。上游计费与额度以 Articul8 返回及账户政策为准。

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
| `vibe/zai-glm-5-3-flash` | 官方 Vibe CLI | 可选文本直连适配器，不参加引擎接力 |
| `smart-route` / `smart-route-fast` / `smart-route-strong` / `smart-route-auto` | 内置动态选型 | 请求模型精确为这些名字时在派发前实时选型，见「smart-route 内置动态选型」 |
| 显式规则匹配 | 规则指定引擎 | 控制台“模型路由”可增删 |
| 其他 | 默认引擎（默认 magpie） | 可在控制台切换默认引擎 |

规则支持精确模型名与 `*` 后缀通配。只有命名空间前缀（`pool/`、`magpie/`）会自动剥离；`claude*` 这类普通通配保留完整模型名。可以给规则指定目标模型来做别名映射。

### Vibe 官方 CLI 文本直连（可选）

默认关闭。服务端需已安装官方 Vibe CLI，并由**运行控制面的同一操作系统用户**通过 CLI 正常完成登录；适配器不提取、复制或导出登录凭据，不会绕过登录、验证码、配额或订阅限制。启用后，统一 `/gw/v1/models` 目录增加 `vibe/zai-glm-5-3-flash`，仅该显式模型入口会调用 CLI，其他模型仍走原有路由。目录展示表示本地配置已启用，不是上游可用性或余额探测。

PowerShell 配置示例（将路径替换为本机真实绝对路径，再启动控制面）：

```powershell
$env:VIBE_ENABLED = "1"
$env:VIBE_CLI_PATH = "C:\Tools\Vibe\vibe.exe"
$env:VIBE_HOME = "C:\Users\your-user\.vibe"
$env:VIBE_TIMEOUT_MS = "80000"      # 可选，1～600000 毫秒
$env:VIBE_MAX_CONCURRENT = "1"     # 可选，1～4；占满时返回 429，不排队
# $env:VIBE_PROXY = "http://127.0.0.1:7890"  # 可选，覆盖子进程 HTTP(S) 代理
npm start
```

请求仍使用平台 Token，不是 Vibe 凭据：

```json
{
  "model": "vibe/zai-glm-5-3-flash",
  "messages": [{ "role": "user", "content": "用中文简要介绍自己" }],
  "stream": false
}
```

- 仅支持 `POST /gw/v1/chat/completions`、`application/json`，顶层只接受 `model/messages/stream`。请求体最多 64 KiB，历史为 1～32 条 `system/user/assistant` 字符串消息；`system` 必须在前、最后一条必须为 `user`。历史按角色编码为文本交给 CLI，**不是原生多轮协议透传**。
- 图片、音频、工具调用、Responses/Anthropic 端点以及 `temperature/max_tokens/response_format` 等生成参数明确拒绝，不静默丢弃。不会加入账号池、裸模型路由或跨引擎/跨模型故障转移。
- CLI 完成后才返回响应；`stream: true` 仅封装为**缓冲 SSE**，响应头 `x-vibe-stream-mode: buffered`，不是逐 token 流。没有可靠的 CLI token 用量数据时不编造 `usage`。
- 每次请求在仓库外的系统临时目录运行，提示词经文件传入而非 shell/命令行插值，完成或取消后尝试清理；禁用 CLI 工具、不继承平台密钥环境变量。超时、客户端断连或服务关闭时终止子进程树。**这不是操作系统沙箱**：官方 CLI 的配置、插件及操作系统账号仍须可信，临时文件也应使用受保护的本地磁盘。
- 只记录模型、状态码、耗时等请求元数据，不记录提示词、回复正文或 CLI stderr。登录失效/CLI 故障返回脱敏错误；超时返回 504，禁用或无法启动返回 503。官方 CLI 版本及上游能力变化后需重新验证；不会自动登录或续订。

离线验证（本地 Node CLI 夹具，不接触真实登录或上游额度）：

```bash
node --import tsx --test apps/server/test/vibe.test.ts
```

### 跨引擎互通（裸模型名 + 接力）

客户端不需要知道某个模型归哪套引擎：

- **裸模型名**（`glm-5.3`、`hy4free`…）会同时查两边的模型目录，谁有就交给谁；两边都有时优先交给**启用账号更多**的那一侧——缓存命中余量和并发余量都更大。
- **显式规则与 `pool/` `magpie/` 前缀仍然权威**，指了哪台就是哪台，不会被改写。
- **分担与接力**：默认 `balance` 模式——按模型把请求**轮流分给每一个能服务它的引擎**（每个引擎内部仍是顺序固定选路，缓存不受影响），主候选不可用时自动顺延到下一个。`failover` 模式则只用一台、失败才切换。切换方式：`PLATFORM_CASCADE_MODE=balance|failover`。
- **失败熔断**：某个引擎刚拒绝过某模型（余额不足、登录失效等）后，60 秒内不会再被选中，避免对着死账号空转；冷却到期会自动再探一次。
- 接力会写 `WARN [gateway] cascade …`。可观测口径见 `/api/status` 的 `gateway.cascadeMode`、`gateway.failovers` 与 `federation.catalogModels / sharedModels`。

> 现状与前提：Magpie 目前只接入 zcode 一家提供商（4 个模型），其余近 900 个模型都由 Agent2API 的账号池提供。所以真正能「两边互接」的只有 GLM 系列；要让两边的账号真正汇成一个池，需要在 Magpie 里接入更多提供商。

### 不断线：额度耗尽与故障时的接续顺序

一个账号、一个中转站额度用完或暂时不可用，不应结束正在进行的工作，网关其余部分通常还有大量额度。纯文本 `/v1/chat/completions`、`/v1/responses` 请求出错时按以下顺序接续，**前一步全部失败才进入下一步**：

1. **同一账号池换账号**：额度不足、限流、轮次上限时，在同一模型的其他账号上重试（最多 3 次）。
2. **同一模型换引擎**：裸模型名在 Magpie 与 Agent2API 之间接力。
3. **同一模型换中转**：同一发行版的其他中转，例如 `pool/casa-gpt-6.2-astra` → `pool/gpt-6.2-astra` → `magpie/apikeyfun/gpt-6.2-astra`。要求该中转最近 7 天有成功调用，最多 3 个；处于熔断惩罚期的跳过，近 24 小时成功率不足 80% 的排后。响应头 `x-platform-fallback-reason: same-release`。
4. **换一个模型**：最多 **2 个**有近 24 小时成功记录（或新鲜临期推荐）的其他模型，响应头 `x-platform-fallback-reason` 为 `recent-success` 或 `expiring-credits`。长提示优先已在同等长度上成功过的模型。

适用范围：
- **裸模型名**与 **`pool/`、`magpie/` 显式模型名**都按上述顺序接续。显式名的第 1 次尝试始终是客户端指定的模型。设 `PLATFORM_EXPLICIT_MODEL_CONTINUITY=0` 可让显式名恢复严格固定，不换中转也不换模型。
- **控制台配置的路由规则别名**保持固定，仅在上游鉴权失败或明确排队拒答时才换模型。

哪些错误会接续：
- **额度与余额**：任何 402；403/429 中的余额、积分、配额用尽。实测文案包括 `insufficient credits`、`insufficient credit balance`、`Usage limit reached`、`You exceeded your current quota`、`额度已用尽`、`余额不足或无可用资源包`。HTTP 200 里携带这些错误的 JSON 也会识别。
- **上下文超长**：`prompt is too long`、`context window exceeds limit`、`exceed the model's context limit` 等。换到更大窗口的模型重放完整历史，不截断内容；无处可去时仍返回原 400。
- **服务不可用**：连接失败、限流、5xx（如 `Request body buffering capacity is exhausted`）、模型不存在或不可服务、上游鉴权失败、模型权限拒绝（`model [...] is not allowed for user type [...]`）。
- **不接续**：内容策略、请求参数错误等永久拒绝（包括被包装成 5xx 的）；客户端 token 无效。

兼容性从严：仅支持文本及函数 tools；图片/音频/文件输入、严格 JSON 输出、非函数工具与依赖 `previous_response_id` 等服务端会话状态的请求不自动换中转或模型。备用请求从原始历史构建，保留工具定义和其他参数，仅替换 `model`。

时间与流式边界：
- 账号、引擎、中转与备用模型共用最多 12 次出站尝试；开始后超过 150 秒不再启动新尝试，但不会中断已经正常进行的响应。备用尝试和 smart-route 等待上游响应头最多 45 秒（`PLATFORM_SMART_ROUTE_HEADERS_TIMEOUT_MS`），超时即换下一个。
- 显式指定模型的首次请求默认不设首包超时，以免误切思考较慢但正常的模型。管理员可通过 `PLATFORM_EXPLICIT_MODEL_HEADERS_TIMEOUT_MS` opt-in，配置范围 100–300000ms；仅等待响应头，收到响应头后不再计时。超时会惩罚该模型/引擎 60 秒，并按已有显式模型接续策略尝试已证明成功的备用模型；不配置时行为不变。
- **输出一旦开始流向客户端，就不再切换**，避免答案与工具调用混入另一模型，这种情况下仍可能以流错误结束。缓冲模式（不稳定上游的流先在网关完整缓冲，期间只发 keepalive）不受此限：原尝试的内容从未发出，可以安全地换中转或换模型；但此时响应头已提交，`x-platform-resolved-model` 仍是第一个候选、也不会出现 `x-platform-model-fallback`，实际服务目标以回答正文里的 `model` 字段、`model-fallback` 日志和审计记录为准。

成功接续时写入 `model-fallback` 日志，网关请求记录中的 `engine/model` 为实际服务目标，并附响应头 `x-platform-model-fallback: true`、`x-platform-requested-model`、`x-platform-resolved-model`、`x-platform-fallback-reason`；模型名头值使用 URI 编码。所有候选都失败时保留最后的上游错误。

内置别名的含义不受影响：只有请求模型**精确等于下表列出的内置别名**才触发动态选型；`pool/smart-route`、`magpie/smart-route` 仍按指定引擎的字面模型名转发，失败时按显式名规则接续，但不会变成动态选型。已有 `smart-route → agent2api/glm-5.3` 之类存储规则会被内置别名忽略，但不会被修改或删除。

### smart-route 内置动态选型（派发前一次性选型）

请求模型**精确等于**下列别名之一时，网关在派发前实时选择一个具体模型。支持 `/gw/v1/chat/completions`、`/gw/v1/responses` 与 Anthropic `/gw/v1/messages`（含 `count_tokens`），含函数/客户端工具历史及 JSON/SSE 响应：

| 别名 | 排序 | 适用 |
|---|---|---|
| `smart-route` / `smart-route-fast` | 实测速度 → 能力榜名次 | 简单、要快的任务（原行为不变） |
| `smart-route-strong` | 能力榜名次 → 实测速度 | 写代码等需要强模型的子代理 |
| `smart-route-auto` | 每个请求按请求本身判定 fast 或 strong | 同一客户端既有简单问答又有智能体任务 |

- **客户端发现**：`GET /gw/v1/models` 和控制面的 `GET /api/models` 都列出上述四个**裸别名**，owner 为 `coding-hub`。它们代表网关的文本路由能力，不是某个固定上游；目录可发现不等于当前有可用候选，没有证据时仍返回 503。不声明固定价格、上下文上限或通用思考参数兼容性。引擎里的同名模型仍使用 `pool/` 或 `magpie/` 命名空间，互不覆盖。
- **客户端会话**：建议显式发送稳定的 `x-session-id`，每个独立子任务使用不同 ID；浏览器 CORS 预检允许该头。它在调用者凭据与请求别名下隔离，不应把所有并行子代理放进同一个 ID。
- **auto 档位判定**（只读请求体，不发探测、不调用分类模型），取第一个命中的信号：客户端显式低强度（`reasoning_effort` / `reasoning.effort` / `output_config.effort` 为 none/minimal/low）→ fast；显式高强度（high/xhigh/max）或 Anthropic `thinking` 为 enabled/adaptive → strong；历史中已有工具调用轮次（Chat `tool_calls`/`role:tool`、Responses `function_call`、Messages `tool_use`/`tool_result`）→ strong；提供 3 个及以上函数工具（智能体编排）→ strong；估算提示 ≥ 32k token → strong；其余为简单请求 → fast。阈值见 `SMART_ROUTE_PROFILE`。会话固定优先于档位：会话第一轮决定的模型在后续轮次仍合格时继续使用。
- **提示长度估算**：系统提示/instructions、历史与工具定义的 UTF-8 字节数 ÷ 4，是粗略估算，不是分词器计数；对 JSON 和中文偏低估，即偏向少降权。

- **候选需要证据**：仅限当前引擎目录中受支持的**文本类**模型（能力榜前 40 名单中的发行版，见 `MODEL_CAPABILITY_LIMIT`），且满足其一——最近 24 小时内有 2xx 成功调用记录，或不到 60 秒的新鲜「可用账号 > 0」推荐（推荐路径仅覆盖 Agent2API 候选；若为临期推荐，还要求积分尚未到期）。**不发测速、余额或推理探测，不猜测价格，不承诺免费**；被引擎熔断惩罚的候选排除。
- **名称归一化**：已配置中转的前缀（`sn-`、`catpaw-`、`casa-`、`codexrelay-`、`novapis-`、`xingchi-`）与连字符写法的版本号（`kimi-k3-1-pro` = `kimi-k3.1-pro`）按同一发行版计名次；档位后缀（`-max`）和改装版（`numes-free-…-uncensored`）不算。
- **同一会话不换模型**：一个会话第一次选定的模型会被记住（空闲 1 小时过期），之后每轮只要该模型仍合格就继续用它；该模型被熔断时优先换到同一发行版的另一引擎。发生跨模型回退时，记住的是实际应答的模型。新会话才重新排序。会话身份依次取 `x-session-id` 头、请求体 `prompt_cache_key`、对话开头（首个模型输出之前的全部消息，完整哈希、忽略 `cache_control`），所以系统提示相同、任务不同的并行子代理不会共用一个会话。
- **排序**：会话已用模型 → 近 24 小时最终成功率低于 80%（至少 10 次有结果的请求；5xx、鉴权、余额、限流、模型不存在算失败，400/413/客户端取消不算）的降到后面 → 有轮次上限、会裁剪历史的上游降到后面 → **长提示（估算 ≥ 8k token）时，近 24 小时没有在同等长度上成功过的候选降到后面**（以 2xx 记录的 输入 + 缓存读取 token 最大值为准；失败记录没有用量数据，所以只证明「装得下」，不推断「装不下」；无数据也算未证实）→ 实测不命中前缀缓存的降到后面 → 按档位排速度与能力 → 临期积分优先。降权只改顺序，不剔除候选。速度与缓存观测分别来自 Agent2API 的路由记录和 Magpie 的被动使用日志，均按精确引擎/模型统计，不互相借用。选定后保留该具体模型的同模型跨引擎与账号级联。
- **存储规则被忽略**：控制台里同名的存储路由规则对内置别名无效（不被修改或删除）；其他显式配置别名与 `pool/`、`magpie/` 前缀保持各自固定语义。
- **400 / 503**：带 `previous_response_id` 等服务端会话状态、图片/音频/文档、非函数工具或 Anthropic 服务端工具（`web_search_*`、`bash_*` 等）、结构化输出等不兼容请求体直接 400（`unsupported_smart_route`），不转发；无合格候选时 503（`smart_route_unavailable`），不转发。
- **级联与回退次序**：同模型的引擎/账号级联始终先走；仅当原候选在**响应头提交或任何输出开始之前**失败，才懒加载有界的跨模型备用（沿用「跨模型故障转移」的证据与兼容性规则，`smart-route-strong` 及 auto 判定为 strong 的请求备用同样能力优先；长提示同样优先已在同等长度成功过的备用）。请求体与对话历史保持不变，仅替换 `model`。裸模型名的 `/v1/messages` 请求仍不跨模型回退。
- **响应头**：成功时 `x-platform-smart-route: true`、`x-platform-requested-model`（所用别名）、`x-platform-resolved-model`（实际服务目标，URI 编码）、`x-platform-route-profile`（如 `strong;reason=agent-loop;prompt-tokens=12345`，固定别名的 reason 为 `alias`）；发生跨模型回退时另附 `x-platform-model-fallback: true` 与 `x-platform-fallback-reason`。
- **能力与质量边界**：auto 是可解释的协议特征启发式，不是语义难度分类器；短问题也可能很难，此类请求应显式用 `smart-route-strong` 或发送高强度提示。模型能力榜只作为静态先验，2xx 成功率只证明调用稳定性，历史最大提示只证明处理过相近规模，不保证模型没有在内部裁剪。它们都不等价于回答正确率、官方上下文上限或任务完成质量。没有真实任务评测，不宣称达到最优路由或世界领先。
- **作为子代理使用**：网关对单个请求的重试总时长上限为 150 秒，子代理编排器的单请求超时应大于它，否则网关仍在换账号重试时客户端已放弃。

典型 Chat 请求（发送到 `/gw/v1/chat/completions`，使用平台 client token）：

```json
{
  "model": "smart-route-auto",
  "messages": [{ "role": "user", "content": "请用三句话解释这段日志" }],
  "stream": true
}
```

同一对话的后续请求保留原始历史并复用 `x-session-id`；不要为了提高某个路由分数而删除工具结果或思考块。需要固定上游能力/特殊参数时，请使用具体模型，而不是假设所有智能路由候选都支持同一套扩展。

本地回归：在 `platform` 目录运行 `npm run test:smart-route`，先构建再以原生 `node --test` 执行选型、跨模型回退及两组 HTTP 集成测试；使用临时数据和本地模拟上游，不调用真实模型或重启运行中的网关。仅构建可运行 `npm run build:smart-route-tests`，产物位于 `apps/server/dist/smart-route-tests/`，无需 TypeScript 运行时加载器。此入口的测试通过不等同于 ANO 的源码覆盖门禁通过。

### 自动路由策略（控制面 → 账号池）

控制面会周期性为**有真实流量**的模型下发 per-model 路由配置，覆盖引擎的全局设置；新模型的首次网关请求也会先准备配置，无需等待历史流量扫描：

- **到期优先（expiry）**：某个模型的可用账号有正余额积分包即将到期（默认 7 天内），就按到期时间将其排到前面，并关闭该模型的账号会话粘性，避免普通账号的旧会话抢占。普通账号不排除，临期账号并发满、限流或失败时仍可回退。共享模型也优先选择有临期积分的健康 Agent2API 候选，不受跨引擎轮询或旧会话粘性抢占；显式路由和引擎惩罚仍有效。
- **均衡轮询（spread，默认）**：没有可用临期积分时，请求在该模型的所有可用账号间**轮流分配**；恢复按「会话」把同一对话钉在同一账号上，保住前缀缓存。

临期判断只采用积分包的真实余额和未来到期时间；零余额、已过期、无限或滚动额度、禁用账号、token/套餐重置日期不作为临期积分。额度查询失败、缺少有效时间戳或成功快照超过 24 小时，只取消该读数的临期优先依据，**不认定账号耗尽或排除账号**。引擎按 provider 分组排序，因此跨 provider 混有普通账号时，不保证所有临期账号全局连续排在最前。

**临期是排序首位，速度与稳定性只是底线**：只读引擎已有请求记录，按「账号 × 同一模型」观察最近 24 小时。至少 5 次有效调用后，成功率低于 80%、首响应超过 15 秒或生成速度低于 40 token/s 的账号撤销优先、保留回退；合格候选仍只按到期先后排序，不让稍快账号挤占临期额度。速度也须至少 5 个成功且时长/token 有效的样本；缺测或样本不足标为待验证，保留原有临期优先。HTTP 200 内嵌错误计失败，探测记录不计入；不额外发测速请求、不更换客户端指定模型。成功率只表示调用稳定性，不能验证回答的语义质量。

**为什么不是简单的轮询**：裸轮询会让每一轮落到不同账号，前缀缓存归零、首字节时间从 1–5 秒涨到几十秒（实测）。所以控制面给每个请求盖一个稳定的会话标识 `x-session-id`（客户端自己带了就用客户端的；否则取开头两条消息的哈希）——**不同对话轮换账号、同一对话始终同账号**，既均衡又保住缓存。实测：同一会话多轮稳定命中 `缓存 512/384`，不同会话落到不同账号。

需要轮询分摊时用环境变量切换（改完重启控制面）：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PLATFORM_ROUTING_POLICY` | `on` | 设为 `off` 停用自动策略（已下发的配置不会自动清除） |
| `PLATFORM_CASCADE_MODE` | `balance` | 跨引擎模式：`balance`（两边分担）/ `failover`（失败才接力） |
| `GATEWAY_LOAD_AWARE` | `1` | 无既有会话粘性、无临期优先时，新会话优先选择在途请求较少的健康引擎；相同负载继续轮询。设为 `0` 恢复原轮询 |
| `PLATFORM_ROUTING_QUEUE_CONCURRENCY` | `4` | 策略队列读取并发（1～8）；设为 `1` 退回串行。profile 配置写入始终串行 |
| `PLATFORM_ROUTING_SPREAD_STRATEGY` | `rotate` | `rotate`（所有账号轮流，推荐）或 `order`（固定队首，失败才顺延） |
| `PLATFORM_ROUTING_SPREAD_STICKY` | `session` | 会话粘性：`session`（同一对话钉在同一账号）/ `turn` / `auto` / `off` |
| `PLATFORM_EXPIRY_PRIORITY_DAYS` | `7` | 多少天内到期的额度进入「到期优先」 |
| `PLATFORM_ROUTING_POLICY_INTERVAL_MS` | `30000` | 策略重算间隔（下限 15 秒） |
| `PLATFORM_ROUTING_CREDIT_MAX_AGE_HOURS` | `24` | 额度成功快照超过此时长则不据其授予临期优先；未知不等于耗尽 |
| `PLATFORM_ROUTING_PERFORMANCE_WINDOW_HOURS` | `24` | 同账号、同模型真实调用观测窗口（1 分钟～7 天） |
| `PLATFORM_ROUTING_MIN_SAMPLES` | `5` | 应用成功率底线的最少有效调用数；速度另需同等数量有效样本 |
| `PLATFORM_ROUTING_MIN_SUCCESS_RATE` | `0.8` | 近期调用成功率底线，不代表回答语义质量 |
| `PLATFORM_ROUTING_MAX_FIRST_RESPONSE_MS` | `15000` | 首响应均值上限；`0` 关闭此项检查 |
| `PLATFORM_ROUTING_MIN_TOKENS_PER_SECOND` | `40` | 成功调用生成速度下限；`0` 关闭此项检查 |

> 引擎的全局路由设置（控制台 → 引擎原生面板）会被这里的 per-model 配置覆盖。要整体改用轮询，把 `PLATFORM_ROUTING_SPREAD_STRATEGY` 设成 `rotate`，而不是去改引擎。

需要手动补充一次参考请求时，可用 `node scripts/sample-routing-models.mjs --limit=20` 预览，再显式加 `--run` 执行（**真实消耗上游额度**，不会由路由后台自动运行）。脚本只选目录标为 `chat` 的入口，合并同名引擎入口、跳过已有 5 个有效速度样本的模型和已派发目标；每个目标以一个网关请求为限，并发 2、超时 30 秒、不做客户端重试或跨模型回退。结果保存在 `data/routing-reference/`，中断后续跑也不重发失败目标；永久原子锁防止两个进程派发同一目标，`--report` 只重算汇总、不发模型请求。目录可能将图片/语音模型误标为聊天；格式或端点不兼容不等于模型不可用。`max_tokens=96` 只是请求值，上游不保证严格遵守；HTTP 200 无可见文本不算成功，生成窗口不足 1 秒或仅有客户端到达速度的不计入 40 token/s 统计。**单次参考不等于「账号 × 模型」达到 5 样本的路由验证门槛。**

### 每日推荐（总览页）

总览页的「今日推荐」把同一批事实翻译成给人看的候选清单：哪个模型、优先走哪些账号、为什么。

- 只读 Agent2API 账号池的积分包（`remain` / `expireAt`），不主动请求供应商。
- 排序 = 临期积分紧急度（0.5）+ 可用账号数（0.3，兼顾分摊速度）+ 临期积分量（0.2）。
- 有临期时只推荐确实有临期账号可用的模型；候选不足时用「纯分摊」候选补齐，保证有得选。
- 推荐窗口默认 30 天，独立于路由策略的 7 天优先窗口——窗口太短会让大部分日子都退化成「无临期」。
- 接口：`GET /api/recommendations`（60 秒缓存）、`POST /api/recommendations/refresh`（强制重算）。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `PLATFORM_RECOMMEND_WINDOW_DAYS` | `30` | 推荐窗口：多少天内到期的积分算「临期」 |
| `PLATFORM_RECOMMEND_LIMIT` | `5` | 推荐候选数（前端至少展示 3 个） |
| `PLATFORM_RECOMMEND_MAX_MODELS` | `200` | 每次评估的模型上限（控制引擎压力） |

## AI Horde 生图

AI Horde 由控制面直连，模型名前缀为 `aihorde/`，不经过 Magpie / Agent2API，也不替换已有生图模型的同步调用路径。

1. 在控制台「生图」面板托管**非匿名 AI Horde API Key**。服务端先验证 Key，再加密保存；配置接口只返回末四位掩码，保存后输入框清空。
2. 配置成功后刷新模型列表，选择 `aihorde/auto`（自动匹配工作者）。网关也接受 `aihorde/<worker model>`，但不会在模型列表里枚举所有上游工作者模型。
3. 输入提示词并提交。Horde 是异步队列：面板每 5 秒查询排队位置和预计等待，可取消；失败不会自动重提交。图片完成后保存到平台数据目录的 `images/`。

控制台和 CLI 提供 `512x512`、`768x768`、`1024x1024` 三档；CLI 未指定尺寸时默认 `512x512`，面板切换模型时保留仍合法的尺寸。服务端接受每边 64–1024 且为 64 倍数的尺寸，单次只支持 `n=1`；不支持 `2048x2048`。提示词和任务会发送给第三方工作者；请求固定使用 `shared=false`、`r2=false`、可信工作者及 NSFW 过滤，这不代表本地或私有推理。工作者返回的图片 URL 不会被服务端跟随下载。

在 `platform/` 下使用 CLI（沿用本机 `data/admin-token.txt`，不会打印凭据）：

```bash
npm run image -- --list
npm run image -- "一只戴宇航头盔的橘猫" --model aihorde/auto
npm run image -- "一座雾中的山" --model aihorde/auto --size 768x768
```

CLI 每 5 秒查询一次，默认最多等待 10 分钟；超时会以非零状态退出并打印任务 ID，**不会取消或重提交**。服务端持久化任务，创建后 24 小时内可以使用原 ID、以同一身份继续查询（包括服务重启后）；这不保证上游任务仍然可用，也不代表面板刷新后会自动恢复进度。

### 网关与控制台接口

网关使用**平台 Token**，不是 AI Horde Key。向 `POST /gw/v1/images/generations` 发送 `{"model":"aihorde/auto","prompt":"一只橘猫","size":"512x512","n":1,"response_format":"b64_json"}`：

- 推荐请求头 `Prefer: respond-async`：返回 HTTP 202、任务 `id` 和 `status_url`。随后用同一平台 Token 查询 `GET /gw/v1/images/jobs/:id`，或用 `DELETE` 取消；其他 Token 无法读取该任务。
- 不带该请求头时同步等待，完成后返回 OpenAI 风格的 `data[].b64_json`，不暴露本机路径。同步等待上限为 150 秒；返回 `horde_pending` / HTTP 504 时任务仍保留，用响应头 `x-image-job-id` 继续异步查询，不要重复提交。同步客户端主动断开则尝试取消该任务。
- 异步查询完成后，图片位于 `job.result.b64_json`；网关不会要求客户端访问仅管理员可读的预览地址。

控制台接口需要管理员认证：`GET/POST /api/image/horde/config` 读取配置或提交 `{apiKey}`；`POST /api/image/generate` 遇到 `aihorde/` 模型返回 HTTP 202 `{ok,job}`，随后用 `GET/DELETE /api/image/jobs/:id` 查询或取消。控制台与网关的任务身份空间不混用。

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
cd F:\token管理工厂\platform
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
cd F:\token管理工厂\platform
node scripts/onboard.mjs modelbest --key <sk-live-…> [--key <sk-live-…> …] [--name <账号名>]
```

流程：逐把向上游校验 key → 写入本地池配置 `D:\密钥\modelbest-pool\pool.json`（按值去重、热重载）→ 确保自定义提供商「ModelBest」指向本地池代理并建好账号 → 登记上游模型清单与别名。重复执行是幂等的。

| 参数 | 说明 |
| --- | --- |
| `--key <sk-live-…>` | 上游 API Key，可重复传入多把（每把都会先验证） |
| `--name <名字>` | 仅在需要补建账号时使用（默认「ModelBest 1」） |
| `MODELBEST_POOL_FILE` | 环境变量，覆盖默认池配置文件路径 |

调用：`pool/modelbest-ocr-jev`（别名）或 `pool/MiniCPM-OCR-Jev`（原始 ID）。

**为什么中间要过一层本地池代理**：Agent2API 对自定义提供商出站时会无条件把 `stream` 改写为 `true`，而 ModelBest 的 OCR 端点不支持 SSE——它在 `stream=true` 时返回 `Content-Type: text/event-stream` 却带单包裸 JSON，引擎按 SSE 解析取不到增量，回给客户端就是空内容。`D:\密钥\modelbest-pool\proxy.mjs`（默认端口 8795）负责强制以 `stream=false` 调上游、把整包结果改写成标准 delta chunk 帧回给引擎，并做多 key 轮转与失败熔断。

- 代理必须常驻，否则 `pool/*` 的 ModelBest 调用会失败；`onboard.mjs modelbest` 会检测并在离线时提示启动命令。
- 真实 `sk-live-` 密钥只放在池配置里（与 `D:\密钥\*-pool` 约定一致），引擎账号持的是池共享密钥。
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
- Agent2API：AGPL-3.0。本仓库**独立进程调用、不链接、不复制其源码**，内部自用风险最低。若要把本平台对外分发、SaaS 化或商业化，必须重新评估 AGPL §13 的源码提供义务，或改为 clean-room 自研账号池。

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
