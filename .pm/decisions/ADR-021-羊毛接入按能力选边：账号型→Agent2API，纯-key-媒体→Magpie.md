# ADR-021 羊毛接入按能力选边：账号型→Agent2API，纯 key/媒体→Magpie

- 日期: 2026-11-22
- 状态: 已接受

## 背景

双引擎各自擅长：Agent2API 有账号体系（签到/新手任务/额度追踪），Magpie 有多 key 池/协议适配/生图视频音频通道。同一把 key 两边都存会把泄露面翻倍；只接一边又会让另一侧能力闲置。

## 决定

connectBenefit/connectProviderByMeta 默认 engine=auto 按能力选一边：引擎有原生 provider 的走 Agent2API（签到与额度只有它做得了），其余纯 key 与媒体类走 Magpie key 池；允许手动覆盖。网关文本模型保持裸名跨引擎 balance，媒体请求 Magpie 优先但不硬过滤（hunyuan 生图只在 Agent2API，需要回落）。接入保持半自动：粘贴 key→自动选边→拉模型→探测→入网，不代注册外部账号。

## 后果

key 单点存一边：某一边引擎故障时仅已接入模型可跨引擎兜底；放弃全量双写换泄露面可控。代注册被明确排除（星驰封号教训：高频注册/签到是风控证据）。Markdown 表格源依赖上游 README 格式，站点改版需更新解析器。
