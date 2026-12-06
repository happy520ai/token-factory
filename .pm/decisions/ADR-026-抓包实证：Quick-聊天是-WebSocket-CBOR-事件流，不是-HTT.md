# ADR-026 抓包实证：Quick 聊天是 WebSocket CBOR 事件流，不是 HTTP REST

- 日期: 2026-11-23
- 状态: 已接受

## 背景

用户登录后 CDP 抓包（capture-ws.mjs，55 条事件）。实证：①聊天走 wss WebSocket 二进制帧，帧结构为 AWS event-stream，headers 含 :event-type=rawInputEvent/rawOutputEvent、:content-type=application/cbor、:message-type=event；②发送帧 payload 为 JSON 字符串{"type":"user_message","payload":{"text":"ping",...}}，接收帧为 message_start / text_delta / text_complete / message_complete / turn_usage / keepalive；③遥测 POST /sn/account/<id>/qbsproxy/quicksight/accounts/<id>/invocations/api/telemetry-events 带 modelTier:"smart"、thinkingEnabled:false、webSearchEnabled:true；turn_usage 显示 model:"smart"、resolved_model_id:"us.anthropic.claude-opus-5-5"；④鉴权靠 cookie（aws-ds-access-token 等，httpOnly）+ x-amzn-csrf-token 头 + URL 里的 mbtc 令牌 + workingSessionId + outpostId；⑤另有 /invocations/api/ws-rpc、/graph/status、/profile/usage 等 POST（_method=GET 伪装）辅助端点。结论：Quick 没有 OpenAI 兼容 HTTP chat 端点， Magpie 插件的 baseURL/fetch 覆写方式无法直接接通，必须实现 WebSocket 帧协议 + CBOR 编解码 + SSE 归一化。

## 决定

ADR-025 结论进一步收窄：Quick 的托管不能走「引擎 custom provider / 插件发 HTTP 请求」的既有模式，必须有一个协议适配层把 OpenAI /v1/chat/completions 翻译成 Quick 的 WebSocket CBOR 事件流并反向归一化。凭证可由 CDP 桥接从已登录浏览器导出（已验证：aws-ds-access-token 2502 字符、directoryUserInfo、csrf、JSESSIONID 均可通过 CDP Network.getCookies 取得明文）。「智能挡位」已实证为 smart/Opus-5-5，网页端默认锁定，无需额外选择逻辑。

## 后果

代价：需要一个常驻协议适配进程（类似 ADR-014 本地代理先例），但这次是接在双引擎插件体系之外、由引擎账号体系托管凭证；CDP 桥接只在登录/续期时运行，不常驻浏览器。放弃：把 Quick 塞进 Magpie 插件的 baseURL 模式（协议不匹配）、猜测 /sn/api/console/v2 端点（不存在）。下一步按此实现适配器 + 把凭证落到 Magpie 的 plugin-auth.json，或在评估成本后由用户决定是否值得。
