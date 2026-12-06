# MAIA 协议参考（反向工程，2026-11-30）

本文件是 `src/maia-socket.ts` / `src/maia.ts` 的依据。所有结论都经过两种方式之一验证：
**live probe**（真实发请求/连 socket）或**前端 chunk 反编译**（`app.getmaia.ai` 的
Next.js chunk，module `117425` 是 chat 契约的 zod schema）。凡未验证的都在文中标注。

## 1. 为什么没有「官方 API 接入」这条路

| 探测 | 结果 |
|---|---|
| `core.getmaia.ai/v1/models`、`/v1/chat/completions`、`/chat/completions` | 404 `Route GET:/… not found` |
| `core.getmaia.ai/.well-known/oauth-authorization-server`、`/openid-configuration` | 404 |
| `core.getmaia.ai/oauth/authorize`、`/oauth/token` | 404 |
| `gatefs.getmaia.ai/oauth/*`、`.well-known/*` | 404 |
| `sb.getmaia.ai/auth/v1/authorize?provider=google` | 400 `provider is not enabled` |
| GoTrue `external` 供应商全表 | 只有 `email: true`，其余全 false |
| GoTrue `grant_type=client_credentials` | 400 `unsupported_grant_type` |
| `sb.getmaia.ai/auth/v1/settings` | `disable_signup:false, mailer_autoconfirm:false`（邮箱密码可用，但那是人的登录） |

`/workspace-api-keys` 路由存在，但在 **gatefs**（文件域）：401 `invalidToken`
证明路由存在，错误码体系是 `insufficientScope`/`apiKeyRequired`/`apiKeyNotFound`，
schema 只覆盖 buckets/nodes/connectors。**它不是推理凭据**，下面没有任何 chat 路由。

前端引用的 `/mcp/oauth/{callback,complete}` 是 Next.js 页面路由，不是 API：
`/auth/login` 与 `/nonexistent-xyz` 返回同样的 404 + `<title>MAIA</title>`。

**结论：唯一调用通道是 socket.io `/chat` 命名空间，且每条消息都要带 Supabase
`access_token`。**

## 2. 传输层（engine.io v4 / socket.io v4）

实测抓到的字节（WebSocket，`wss://core.getmaia.ai/socket.io/?EIO=4&transport=websocket`）显示两层协议拼接：

```
0{"sid":"AXEaXJQvyYbSJ2smABlY","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}  Engine.IO OPEN
40/chat,{"sid":"T-hWnyObCObDsDu2ABkl"}  Engine.IO MESSAGE(4) + Socket.IO CONNECT(0)
42/chat,["message",{"type":"CHAT_AUTHENTICATION_REQUIRED","authenticationId":"…","reason":"expired"}]  MESSAGE(4) + EVENT(2)
```

握手也可以走 HTTP long-polling：`GET https://core.getmaia.ai/socket.io/?EIO=4&transport=polling`
返回裸 open packet（不是 JSON 数组）。后续 polling 多包可用 Engine.IO record separator `\\x1e` 分隔。

关键点：

- Wire 上的 `40`/`42` 前一位是 Engine.IO message `4`，后一位才是 Socket.IO code `0`/`2`。
  **协议 parser 必须分层**：`4` 解出 Engine.IO message，再解析剩余 Socket.IO packet。
- 少数早期 live capture/兼容层可能裸露 `40`/`42`；parser 保留兼容分支，但 polling POST
  发标准 Engine.IO 封装（Socket.IO `2/chat,...` 包成 `442/chat,...`）。
- long-polling 可能把多个 packet 用 `\\x1e` 或兼容 JSON 数组批量返回；两种都支持。
- WebSocket upgrade 本身匿名；客户端必须保留 `server_id` affinity cookie。Node 原生
  WebSocket 不支持自定义 Cookie/header，所以生产端使用 polling fetch transport。

## 3. 客户端 → 服务端消息

来自 chunk `117425` 的 zod 契约（`ed = discriminatedUnion("type", […])`）：

```
CHAT_AUTHENTICATE  { authenticationId, userId, workspaceId, token }
CHAT_AUTH_CLEAR    { workspaceId, token }
MAIA_AGENT_QUERY   { chatId, requestId, msgId, msg, like?, withoutInsights?,
                     clientOperationId?, model, isAutoModelSelection, isPrivate,
                     enableWebSearch, enableInsightHub, workspaceId, token,
                     hpmEnabled, selectedProjectIds?, projectId?, connectorIds?,
                     askAboutConnectorId?, effort, pinnedSkillIds?, skillCreator?,
                     timeZone? }
USER_ABORT         { chatId, requestId, workspaceId, token }
QUICK_ANSWER       { chatId, requestId, workspaceId, token }
CHAT_SUBSCRIBE     { chatId, workspaceId, token }
CHAT_UNSUBSCRIBE   { chatId, workspaceId, token }
MARK_VISITED       { chatId, workspaceId, token }
GET_PAST_MESSAGES  { chatId, amount, fullHistory?, beforeRequestId?, historyRequestId?, … }
MAIA_AGENT_CONTINUE{ chatId, requestId, pendingActionId, expectedRevision,
                     decision, alwaysAllow, workspaceId, token }
```

- `model` 是字符串，`"auto"` 让 MAIA 自己选（随后回 `MAIA_AUTO_MODEL_SELECTED`）。
- `effort` 枚举 `low | standard | high | maximum`（Supabase enum `answer_effort`）。
- `msg` 对 agent query 是纯文本；文档/图片消息用别的内容形状，本客户端不做。
- 连接后先 `CHAT_AUTHENTICATE` 并等待匹配 `authenticationId` 的 `CHAT_AUTHENTICATED`，
  再发 `CHAT_SUBSCRIBE`，等匹配 `chatId` 的 `CHAT_SUBSCRIBED` 后才发 query。
  本客户端按此顺序执行；遇 `CHAT_AUTHENTICATION_REQUIRED` 不发订阅/查询。

## 4. 服务端 → 客户端消息（30+ 种，节选与本客户端相关的）

```
CHAT_SUBSCRIBED / CHAT_SUBSCRIBE_FAILED
CHAT_AUTHENTICATED / CHAT_AUTHENTICATION_REQUIRED { reason: expired|revoked|retryable|forbidden }
MAIA_STREAM          { chatId, requestId, msgId, msg, end? }        正文增量
MAIA_STREAM_END      { chatId, requestId, msgId, end? }
MAIA_REASONING_STREAM{ chatId, requestId, msgId, msg, brickWorkId } 思考增量
MAIA_REASONING_STREAM_END
MAIA_HPM_ORIGINAL_ANSWER_STREAM / MAIA_HPM_VERIFIED_ANSWER_STREAM (+_END)
MAIA_AUTO_MODEL_SELECTED { …, selectedModel }
MAIA_REQUEST_FINISH  { chatId, requestId }                          本轮结束
MAIA_STREAM_ERROR    { code: 520..538, msg, usageLimitAllowance? }
MAIA_MESSAGE_INTERRUPTED { …, reason }
MAIA_ABORTED
MAIA_PENDING_ACTION { action }                                      工具审批闸门
MAIA_UNAUTHORIZED_ERROR / MAIA_DB_ERROR / WS_ERROR
MAIA_INACTIVE_WORKSPACE_ERROR / MAIA_SPAM_PROTECTION_ERROR / MAIA_CHAT_DOES_NOT_EXIST_ERROR
MAIA_WEB_SEARCH_RESULTS / MAIA_KNOWLEDGE_STATEMENTS / MAIA_CHAT_ARTIFACTS / …
CHAT_STATUS_CHANGED / CHAT_GENERATION_KEEPALIVE / CHAT_REPLAY_DONE / PIPELINE_EVENT
```

- `MAIA_STREAM_ERROR` 的 code 里 520/521/528/531/533 带 `usageLimitAllowance`
  （`PREMIUM|FALLBACK|TRIAL`），是额度耗尽；其余是上游错误。本客户端把前者映射成
  `quota_exhausted`(429)，后者 `upstream_error`(502)。
- 帧都带 `{chatId, requestId}`（流式帧还带 `msgId`）。**必须按 requestId 过滤**：
  同一个 socket 上可能有别的会话在跑。
- `MAIA_PENDING_ACTION` 的 `action` 形状未在前端 chunk 里给出完整 schema（`C` 是
  `z.custom()`），但 reducer 里用到 `id`、`revision`、`status`（`PENDING|APPROVED|
  DISPATCHED|DECLINED|EXPIRED|CANCELED|BLOCKED`）、`toolClass`、`alwaysAllowOffered`、
  `reasons`、`runId`、`earlierCall`。**未验证的字段不要凭空用**，本客户端只读
  `id`/`revision` 和一个宽松的 name 兜底。

## 5. 模型目录

两个不同的列表，别混：

- `available_llm`（Supabase enum，24 项）= 数据库接受的全部历史可选值。
- picker 目录（chunk `247847`，22 项）= 当前 UI 可选，带 `group`（large/standard/small）
  和 `hosting`（de/eu）。

`maia-models.ts` 采用 picker 列表作为 `models()` 的依据：picker 里有的必然可选。
另有 6 个只有名字没有目录项的 retired id（`gpt-6.1-sol` 等），保留在
`MAIA_RETIRED_MODEL_NAMES` 里只为诊断时能显示名字。

上游 provider 枚举 `usage_llm_provider`：`AZURE_OPENAI | GOOGLE_VERTEX | AMAZON_BEDROCK | AKI`。

## 6. 会话与凭据的处理边界

- 没有 OAuth 授权服务器、API key 或 client-credentials 机器登录；正常的 Supabase
  email/password 登录和 refresh-token grant 可用。服务端通过 MAIA 的原生 GoTrue 登录，
  不抓浏览器 token、不绕验证码或 access control。
- `MaiaAuthManager` 用 MAIA anon key 调 `/auth/v1/token?grant_type=password`，随后用
  `/auth/v1/token?grant_type=refresh_token` 自动续期 access token；refresh token 与 anon key
  通过平台 `SecretBox` AES-256-GCM 加密后存入平台 kv。明文密码只用于登录请求，不保存。
- 登录必须提供明确 `workspaceId`，服务端再请求 `GET /workspaces/:id/me` 验证 JWT 对该
  workspace 的访问权；不自动挑第一个 workspace。
- 活跃 `access_token` 只留在进程内存；token 出现在每条 socket 帧里，所以**不要把帧原文
  写日志**。账号状态接口不回传 access/refresh token 或密码。
- 工具审批默认 **decline**：没有 `approveTools` 回调、回调抛错、或 action 读不出来，
  一律拒绝。`MAIA_AGENT_CONTINUE` 的 `alwaysAllow` 恒为 `false`。

## 7. 网关入口

```
GET    /gw/maia/capabilities             协议自描述，零上游调用
POST   /gw/maia/accounts                 admin：email/password/workspaceId 登录
GET    /gw/maia/accounts                 admin：列账号状态（不回传凭据）
POST   /gw/maia/accounts/:id/refresh     admin：手动刷新
DELETE /gw/maia/accounts/:id             admin：删除账号
POST   /gw/v1/chat/completions           model = maia/<model-id>
GET    /gw/v1/models                     包含 maia/* 模型
```

chat 请求的 MAIA 扩展字段：`chatId`（不传则用平台级默认 id，因为 MAIA 按 chat
维护会话与 20 轮上限，随机 id 会每次都开新会话）、`effort`、`approveTools`。
