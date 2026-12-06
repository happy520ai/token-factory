# 星驰持续重试与文本续接

> **2026-11-21 状态变更：星驰已下线。** 站点把 4 个签到账号全部停用（`user is not active`，
> 随后 refresh_token 全部 `REFRESH_TOKEN_INVALID`），上游对所有 API Key 返回
> `User account is not active`。provider `custom-cd260ec45a82` 及其 8 个 key 已删除，
> 签到计划任务与 `autostart.cmd` 的签到调用已移除。
>
> **本 relay 仍在运行且不能停**：ZCode 的 `coding-hub` baseUrl 指向 8481，虽然星驰专属
> 逻辑已成死代码，但其他模型走的是逐字节透传。要下线本 relay 必须先把 baseUrl 改回
> `http://127.0.0.1:8480/gw/v1`，确认客户端切回后再停进程。以下内容保留作历史参考。

本入口在现有 Coding Hub 前加一层 loopback relay；**不重启 8480，不改星驰上游地址或账号凭据**。

```text
ZCode → 127.0.0.1:8481/gw/v1 → 127.0.0.1:8480/gw/v1/responses → 账号池 → 星驰
```

## 行为

- 只为 `pool/xingchi-gpt-6.1-sol` / `xingchi-gpt-6.1-sol` 的 Chat Completions、Responses 请求启用恢复；其他模型和 `/models` 原样代理。
- 临时网络故障、408/409/425/429/5xx、可识别的临时 SSE 错误持续重试，**没有尝试次数或整体时间上限**。退避从 1 秒增到 30 秒，带随机抖动，尊重 `Retry-After`；用户取消/断开后立即停止。
- 每个上游尝试单独有 14 分钟时限和 5 分钟流空闲时限，触发后再尝试。客户端每 10 秒收到 SSE 注释保活，因此原网关 15 分钟时限不会变成整个恢复过程的时限。
- 上游 EOF、半截流、仅 `[DONE]` 没有 `response.completed`，会恢复。`incomplete_details.reason=max_output_tokens` 也触发续写。
- 已交付正文作为 assistant 前缀放回原对话，并请求从末尾继续；识别完整重复前缀和不少于 16 字符的尾部重叠。这是**语义续接**，不是原生成的字节级断点续传，不能保证模型永远无重复或语义偏移。
- 函数工具调用等到成功的 `response.completed` 才交付；中断尝试中的半截调用会丢弃，不会让客户端执行半截工具。只支持客户端执行的 `function` 工具；有外部副作用的服务端工具不能安全重放，明确拒绝。
- 内容策略拒绝、无效密钥、权限、余额、无效参数/超上下文等永久错误直接返回，**不会绕过拒绝或无限换号重放**。
- 恢复缓存上限默认 8 MiB，HTTP 请求体上限 20 MiB；超限明确报错，避免无限增长占满内存。“无限”仅指临时故障尝试次数，不代表无资源限制。
- 不转发上游隐藏推理过程；仅恢复公有文字和客户端函数调用。usage 汇总已提供 usage 的各次尝试；失败尝试不带 usage 时无法准确统计其实际扣费。

## 启动与接入

在 `platform/` 运行：

```bash
node scripts/ensure-xingchi-reliable.mjs
```

它读取 `data/zcode-token.txt`，只监听 `127.0.0.1:8481`，不在源码中保存密钥；健康端点为 `http://127.0.0.1:8481/healthz`。正常启动入口 `scripts/autostart.cmd` 也会启动该 relay，即使 8480 已在运行。

ZCode `provider_config.json` 的 `coding-hub` 规则 `config.api.baseUrl` 应为 `http://127.0.0.1:8481/gw/v1`。host 对该文件有轮询机制；已运行 CLI 是否重读必须看实际请求日志，不能仅凭改了文件宣称全部会话已切换。必要时重开会话；不强制结束正在执行的会话。

日志：`data/logs/xingchi-reliable.log`，只记 requestId、模型、恢复类型、次数、错误码；不记 prompt、正文或密钥。启动错误在 `data/logs/xingchi-reliable-launch.log`。

## 回退

先把 ZCode `coding-hub` baseURL 改回 `http://127.0.0.1:8480/gw/v1`（或恢复接入前备份），确认客户端已切回，再停止 relay 的已核实 PID。不要停止 8480、3065，不要改星驰账号记录。移除 `autostart.cmd` 的 `ensure-xingchi-reliable.mjs` 调用即可停止未来自启。

## 验证

```bash
node --import tsx --test apps/server/test/reliable-*.test.ts
npm --workspace @coding-hub/server run build
```

故障注入必须覆盖超过 10 次失败后成功、截断续写与重叠去重、取消、策略拒绝不重试、工具只提交一次、原生/聊天协议和非目标模型透明转发；正常上游成功冒烟不能代替恢复测试。
