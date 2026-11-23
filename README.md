# Coding Hub（Token 工厂）

把 **Magpie**（Agent 接线 / 协议网关）与 **Agent2API**（账号池 / 额度 / 报表网关）组合成一个统一控制面：

- 一个控制台：引擎状态、统一 Token、模型路由、账号台账、额度快照、用量看板
- 一个统一入口：`/gw/v1/*` 同时兼容 OpenAI Chat / Responses 与 Anthropic Messages，按模型路由到两个引擎
- 账号池操作：新增 / 启停 / 删除、签到、刷新余额，直接在控制台调用 Agent2API 的 HTTP API
- 每日推荐：把临期积分翻译成「今天该用哪个模型、优先走哪些账号」
- 多形态：桌面（Electron）、免安装 Windows 服务端、Docker

详细功能、配置项、端口与排障说明见 **[platform/README.md](platform/README.md)**。

## 快速开始

要求：Node.js ≥ 22.5（使用内置 `node:sqlite`）、npm。

```bash
cd platform
npm install
npm run fetch-engines    # 下载官方引擎二进制，校验 SHA-256
npm run build
npm start                # http://127.0.0.1:8480
```

首次启动会生成管理员 Token：`platform/data/admin-token.txt`。打开控制台粘贴该 Token 登录。

Docker：

```bash
cd platform
docker compose up -d --build
```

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

控制面不合并两套引擎的数据库：Agent2API 仍是账号池的唯一存储，Magpie 仍是 Agent 配置的存储。控制台的账号 / 插件 / 配置操作只是调用这两个引擎自己的 HTTP API，不直接写引擎数据库。

## 目录

```
.
├─ LICENSE                 AGPL-3.0
├─ NOTICE                  上游项目归属与许可证边界
└─ platform/
   ├─ apps/server/          控制面服务（Fastify）
   ├─ apps/desktop/         Electron 壳 + 打包配置
   ├─ packages/core/        存储、加密、进程监督、聚合
   ├─ packages/engines/     Magpie / Agent2API 适配器
   ├─ packages/ui/          React 控制台
   └─ scripts/              下载引擎、开发、验证、构建、接入脚本
```

`platform/engines/`（官方引擎二进制）与 `platform/data/`（运行数据）不入库，由 `npm run fetch-engines` 与首次启动生成。

## 许可证

本项目以 **AGPL-3.0** 发布，全文见 [LICENSE](LICENSE)。

**重要边界**：本平台通过独立进程 + HTTP 调用使用 [Agent2API](https://github.com/aimod-cc/Agent2API)（AGPL-3.0）与 [Magpie](https://github.com/yetone/magpie-releases)（MIT）的**官方二进制**，不链接、不复制、不修改其源码。详见 [NOTICE](NOTICE)。

如果你要把本项目作为网络服务对外提供，AGPL-3.0 §13 要求你向使用者提供完整对应源码（包括你对本项目的修改）。商用前请自行完成合规评估。

## 安全

- 本仓库**不包含任何真实 API Key、账号凭据或运行数据库**；`platform/data/` 已被 `.gitignore` 排除。
- 平台侧密钥以 AES-256-GCM 信封存于本地 SQLite，主密钥在 `platform/data/master.key`。
- 统一网关默认只记录元数据（时间 / 模型 / 引擎 / 状态 / 耗时），不落请求与响应正文；正文捕获需显式开启。
- 引擎端口（3425 / 3430 / 3065）只监听 loopback，外部只应访问 8480。

发现安全问题请勿公开提 Issue，先私下联系维护者。

## 已知限制

- OAuth / 扫码登录、本地 ZIP 插件安装、复杂 Provider 表单仍在引擎原生面板完成。
- 定时签到依赖控制面 / Agent2API 进程持续运行，不是操作系统级定时服务。
- 跨引擎「接力」只有两边都有的模型才真正生效；实际能互通的模型取决于你在 Magpie 里接入了哪些提供商。
- 未执行 Docker 构建验证；桌面 ZIP 与 Windows 服务端 ZIP 已在干净目录解压启动验证。
