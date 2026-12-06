# ADR-020 ADR-020 语音不走引擎，控制面直连托管（Rime）

- 日期: 2026-11-19
- 状态: 已接受

## 背景

工作流需要 TTS/ASR。池内两个引擎都不能用：Agent2API 的自定义提供商只支持 chat_completions/responses/anthropic（源码 core/custom_providers.rs 的 PROTOCOLS），完全没有音频端点；Magpie 上游目录里有 tts 模型但不在 /v1/models，请求 404。Rime 是纯 TTS/STT 服务，协议与 OpenAI 音频只是「形式上像」，字段与鉴权都不同。

## 决定

在控制面新增「直连语音提供商」层：store 建 voice_providers/voice_keys（密钥 SecretBox 加密，明文只在写入时出现一次），voice.ts 持有协议注册表（Rime：TTS 每模型一个域名、STT 走 wss://stt.api.rime.ai/ws），voice-gateway.ts 在 /gw/* 入口按 model 名判定归属——是语音模型就直连上游，否则返回 false 交回引擎转发。密钥按 uses 升序轮换（失败也计入 uses，自然沉底）。STT 用 ffmpeg 转 16kHz 单声道 PCM16 后走 WebSocket。

## 后果

代价：多一套协议注册表与一套管理界面；STT 依赖本机 ffmpeg；Rime 无中文语音、STT 只有 en/es。被放弃的方案：① 挂进 Agent2API 自定义提供商——协议不支持，做不了；② 引 @fastify/multipart——它会抢走 /gw/* 通配解析器已经留下的原始 body，让旧路径失效，所以改成自写 multipart 解析；③ 把语音模型伪装成某个引擎的 model——会让 cascade/failover 语义失效。旧路径行为不变（非语音模型仍走 Magpie）。
