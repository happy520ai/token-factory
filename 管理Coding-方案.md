# 管理Coding 平台 —— 前期调研与方案草稿

> 状态：源码已下载、CRC 校验并解压（未编译、未安装依赖、未运行任何项目代码）
> 更新时间：2026-11-11

## 一、目标

搭建一个统一管理 Coding AI 服务的平台：

- 统一管理多个 Coding AI 服务（Claude Code、Codex、Gemini CLI、OpenCode 等）的**账号、Token/订阅、额度**
- 统一 **API 网关**：一个 base_url 供所有 Agent 调用，统一 OpenAI / Anthropic 等接口格式
- 账号**调度与容错**：多账号轮询、额度用尽自动切换、签到、余额与用量报表

## 二、候选项目（均已核对 GitHub 元数据）

| 项目 | 仓库 | 语言 | 许可证 | 定位 |
| --- | --- | --- | --- | --- |
| Magpie | https://github.com/yetone/magpie | Go | MIT | Agent 侧「模型配置中枢」：从菜单栏为每个 Agent 指定模型/供应商；本地网关 127.0.0.1:3425，支持 OpenAI Chat/Responses、Anthropic Messages、Gemini 互转；路由组（smart/order/rotate/usage/pace）、额度热身、隐私脱敏、用量报表；支持 macOS/Windows/Linux/Docker/Termux |
| Agent2API | https://github.com/aimod-cc/Agent2API | Rust (Tauri 2) | AGPL-3.0 | 服务侧「账号池网关」：复用各客户端登录态，一个 base_url 调用 50+ 家额度；多账号选路、签到、余额、请求报表；网关密钥、出口代理池；Windows/macOS/Linux 桌面版 + 无界面服务器版 + Docker；面板 http://127.0.0.1:3065 |

来源均为 GitHub 官方仓库（API 元数据 + README 原文核实），无第三方镜像。

## 三、两者互补关系（初步判断）

- **Agent2API** 更贴近「账号/Token/额度统一管理 + 网关」的平台化需求：账号池、签到、余额、报表、网关密钥、代理出口都是现成的。
- **Magpie** 更贴近「Agent 本地配置切换」：把 Claude Code/Codex/Gemini CLI 的配置文件原子改写、路由组、订阅热身。
- 两者都提供本地网关，但端口不同（3425 vs 3065），理论可并存：Agent → Magpie（配置/路由组）→ 或直接指向 Agent2API（账号池）。
- 未验证项：两者 API 互操作性、共存冲突、Agent2API 插件生态对具体服务商的覆盖情况——需源码到位后核实。

### Agent2API 源码结构（已解压核实，main 分支）

- `desktop-tauri/src-tauri/server/`：独立 Rust crate `agent2api-server`（v3.4.2），桌面端与无界面服务器共用同一套网关库；入口 `src/bin/agent2api-server.rs`。
- `server/src/server/api/` 共 86 个模块，覆盖：`accounts`、`accounts_export`、`keys_api`、`routing_api`、`routing_groups`、`proxies`、`stats_api`、`billing`、`checkin_*`、`plugins`、`agents`、`models`、`model_test`、`backup_api`、`cloud_sync` 等。
- `server/src/server/core/` 含账号存储（`account_store`）、路由（`routing`、`routing_order`、`routing_scope`）、出口代理（`egress`、`proxy_pool`、`proxy_rotate`）、插件宿主（`plugin_host`）、用量（`usage_records`）、限流（`limiter`）、上游适配（`upstream`）、加密（`crypto`）等。
- 存储为单文件 SQLite（`rusqlite`，bundled 静态链接）；提供商能力通过独立插件仓库 `ProvidersPlugin/Agent2Providers`（tag `v3.4.0`）加载。
- 因此「账号/Token 台账 + 网关 + 报表」这部分可直接复用其 server crate；前端面板可复用 `desktop-tauri/ui*`。

### Magpie 源码结构（已解压核实，main 分支 commit 059d995）

- 单二进制 Go 程序（约 15–30 MB），入口 `main.go`；`internal/` 按能力拆分，已见目录包括 `gateway`（本地网关）、`daemon`、`cli`、`gui`、`agent`、`agentenv`、`budget`、`gwbudget`、`gwmw`（网关中间件）、`claudecode`、`codexrelay`、`catalog`、`backup`、`davsync`、`access` 等。
- 网关默认 `127.0.0.1:3425`，兼容 OpenAI Chat/Responses、Anthropic Messages、Gemini 并有互转；路由组支持 `smart/order/rotate/usage/pace`。
- 前端站点与文档在 `site/`；插件运行时依赖 Bun（首次使用插件时下载）。
- 实用点：它直接**改写各 Agent 自己的配置文件**（Claude Code/Codex/Gemini CLI 等），因此更适合作为本机的「Agent 接入层」。

## 四、许可证要点

- Magpie：MIT，可自由修改、闭源集成（保留版权声明即可）。
- Agent2API：**AGPL-3.0**。若修改其源码并对外提供网络服务，必须向服务使用者提供修改后的源码。自用不受影响；如后续商业化/对外售卖服务，需要评估合规。
- Magpie README 明确「本仓库不接受 PR」，如需深度改造只能 fork 后自行维护（MIT 允许）。

## 五、构建依赖（来自官方 README / go.mod）

- Magpie：Go ≥ 1.26.8（go.mod 声明），Wails v3 beta 桌面壳（用系统 WebView），Bun 仅在插件运行时需要。
- Agent2API：Rust ≥ 1.88（Cargo.toml 的 `rust-version`，README 旧说明为 1.77）+ Tauri 2 工具链；Node.js ≥ 18.17 仅用于构建前端；Windows 桌面版需 WebView2 运行时。**服务器版/Docker 版不需要 Node**，也不链接 Tauri。
- 两者的**预编译安装包**都在官方 Release 提供（Magpie 发布仓库为 yetone/magpie-releases），不想从源码构建可直接下载安装包（本次任务按用户要求只取源码）。

## 六、本地目录约定（本仓库根：F:\token管理工厂）

```
F:\token管理工厂\
├─ magpie\download-main\source.zip      # 官方 main 分支 zip，95,450,696 字节
│  └─ source\                            # 解压源码，9,144 个文件 / 148.9 MB
├─ Agent2API\download-main\source.zip   # 官方 main 分支 zip，16,549,202 字节
│  └─ source\                            # 解压源码，1,591 个文件 / 38.2 MB
├─ _download_tools\extract_source.py    # 本地解压/校验脚本（不依赖仓库代码）
└─ 管理Coding-方案.md                    # 本文件
```

下载记录（来自各自 `download-info.json`）：

| 项目 | commit | ZIP SHA-256 | 文件数 |
| --- | --- | --- | --- |
| Magpie | `yetone-magpie-059d995` | `d99474a95ff8befdd554e0e2049e7b9688c943cf8a976eec9aa6773a634d2e81` | 9,144 |
| Agent2API | `aimod-cc-Agent2API-e8bed73`（v3.4.2） | `d1c2f1d70ed7d14d0cbd2436326ba6d77785b89929d8148bcee1d2caa1cc29e3` | 1,591 |

- 下载来源：`https://codeload.github.com/<owner>/<repo>/legacy.zip/refs/heads/main`（官方 ZIP 分发端点）。
- 网络现状：约 25–32 KiB/s，ZIP 不支持断点续传（Range 请求被服务器拒绝），超时只能整包重下，因此用后台长任务下载。
- 每个压缩包解压后会生成 `download-info.json`：记录来源 URL、SHA-256、文件数；ZIP CRC 已逐条校验。SHA-256 仅本地留痕，官方未提供整包校验和。
- 解压脚本内置防护：拒绝绝对路径/`..` 穿越/Windows 保留名/符号链接/超限体积；已通过本地测试（正常包 + 恶意路径包均验证）。

## 七、后续步骤（源码到位后）

1. 浏览两个仓库的实际目录结构，核实 README 所述能力与代码对应关系。
2. 决策：**以 Agent2API 为平台底座**（账号池+网关+报表），Magpie 作为 Agent 端接入工具 —— 或自研轻量管理层统一调用两者。
3. 明确要接入的服务商清单（决定用哪个的插件/预设生态）。
4. 在 F:\token管理工厂 下规划自研模块目录（配置中心、账号台账、用量看板）。
5. 部署形态建议：Windows Server 无界面版（Agent2API）+ Docker 或桌面版（Magpie）。

## 八、风险与注意事项

- 账号凭证安全：Agent2API 本地加密存储，但导出/备份/密钥文件仍含敏感数据，禁止上传公开仓库或网盘（官方 README 明确提示）。
- 网络出口：两者均建议为账号配置独立出口代理（Agent2API 有代理池；Magpie 每个密钥/账号可单独配代理）。代理服务选择需自行评估合规。
- 上游合规：复用客户端登录态调用各家额度属于灰色地带，个别服务商条款可能禁止；自行承担账号风险。
- AGPL-3.0 传染性（见第四节）。
- GitHub 访问不稳定（本次多次连接重置），后续拉取更新建议配置代理或镜像，但**代码本体必须来自官方仓库**。
