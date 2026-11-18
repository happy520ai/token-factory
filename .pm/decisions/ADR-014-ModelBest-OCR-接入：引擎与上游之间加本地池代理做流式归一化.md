# ADR-014 ModelBest OCR 接入：引擎与上游之间加本地池代理做流式归一化

- 日期: 2026-11-16
- 状态: 已接受

## 背景

ModelBest 的 MiniCPM-OCR-Jev 是 OCR 质量评估模型，走 OpenAI 兼容 Chat Completions。接入 Coding Hub 时发现：Agent2API 对自定义提供商出站强制 stream=true（抓包实证），而该端点不支持 SSE——返回 text/event-stream 头 + 单包裸 JSON，引擎按 SSE 解析后 content 为空、usage=null，网关调用等于废掉。引擎没有提供关闭强制流式的开关，也没有编辑/删除自定义提供商 baseUrl 的接口（只能按 baseUrl 匹配复用或新建）。

## 决定

在引擎与 api.modelbest.cn 之间部署本地「模型密钥池代理」（D:\密钥\modelbest-pool\proxy.mjs，端口 8795），承担三件事：① 强制以 stream=false 调上游；② 把整包结果改写成标准 delta chunk 帧回给引擎（流式归一化）；③ 多把 sk-live key 轮转 + 401/403 熔断 + 热重载。CodingHub 侧只建一个指向该代理的自定义提供商与账号，账号 apiKey 用代理共享密钥，真实上游密钥留在代理 pool.json（与 D:\密钥\*-pool 的既有约定一致）。

## 后果

代价：多一个必须常驻的本地进程，代理不在线则 pool/* 调用全失败（onboard 命令会检测并提示）；上游真实密钥不再由引擎账号持有，引擎侧看不到每把 key 的用量（改由代理 /stats 观察）。被放弃的方案：改平台服务端加适配路由（需要重启/重构建平台，且桌面打包版要重新出包）；让客户端自行处理流式（失去托管意义）。另注意：同名旧直连提供商 custom-0a5f19ec52f7 因引擎无删除接口无法清除，仅清空其账号后不再参与路由。
