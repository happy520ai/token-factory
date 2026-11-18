# ADR-018 CatPaw 不改用 IDE 的模型清单接口，接受 MaaS 目录

- 日期: 2026-11-18
- 状态: 已接受

## 背景

CatPaw IDE 菜单（/api/chat/get-user-available-models）与引擎 catpaw provider 的目录（ai.catpaw.meituan.com/api/agent/maas/model-types）是两套口径，列表不同；IDE 那批模型（longcat-flash、MiniMax-M2.5、deepseek-v3.2 等）在 MaaS 目录里没有。

## 决定

不换 IDE 接口。理由：取数逻辑编译在第三方插件 agent2api-providers.exe（Rust）里，平台改不动；引擎按目录转发，IDE 名字不在目录里会 model_not_found；自定义提供商只支持 OpenAI 兼容协议，而 CatPaw 是 turn 协议。fork 插件改动大且会被引擎升级覆盖，不值当。

## 后果

Coding Hub 只供 MaaS 目录里的 10 个 catpaw 模型，用 catpaw-<模型> 前缀寻址；目前实际可用的是 LongCat-2.5（0 credits），其他模型需 CatPaw 付费套餐。IDE 菜单里的老模型需用 CatPaw 客户端或走其他 provider。
