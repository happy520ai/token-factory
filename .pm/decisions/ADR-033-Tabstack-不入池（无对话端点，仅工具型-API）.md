# ADR-033 Tabstack 不入池（无对话端点，仅工具型 API）

- 日期: 2026-11-27
- 状态: 已接受

## 背景

用户给出 tabstack 的 key 与文档地址，要求评估是否值得入池。实测 api.tabstack.ai/v1：extract/markdown 与 extract/json 可用、automate 走 SSE 真托管浏览器可用；chat/completions、responses、models 全 404；research 400（字段名未知）；限速 10 请求/分；usage/credits/balance 等额度查询端点全 404。

## 决定

不入对话模型池。理由是它没有 OpenAI 兼容的对话端点，Magpie/Coding Hub 无法作为模型账号路由；且无限额查询 API、10RPM 上限。若日后要用，放在工具/工作流层做低频网页抽取或浏览器自动化，与既有 Linkup、net.ts 通道并列，作为补充而非主力。

## 后果

放弃一条可托管浏览器的外部能力（与 Linkup/net.ts 重叠）；该 key 保持闲置，10,000 免费 credits 到期未用即作废。后续如需接入需另立任务，走工具层适配而非 provider 注册。
