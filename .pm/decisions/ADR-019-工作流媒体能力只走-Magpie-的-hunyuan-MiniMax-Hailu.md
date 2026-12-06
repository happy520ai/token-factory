# ADR-019 工作流媒体能力只走 Magpie 的 hunyuan/MiniMax-Hailuo，不补 Agent2API 媒体通道

- 日期: 2026-11-19
- 状态: 已接受

## 背景

用户要把生图/改图/视频接进外部工作流。池内 /v1/models 里有 48 个看起来能生图的模型（Qwen-Image-Edit、gpt-image-2.x、kling-v3.0、seedream-5.0、gemini-3-pro-image、agnes-image-2.x），但实测请求全部 400 image_generation_not_supported：Agent2API 的图片通道白名单只放行了 workbuddy 的 hunyuan-image-alpha / hunyuan-image-alpha-edit。视频侧 Agent2API 根本不暴露 /v1/videos（直连 3065 返回 404）。

## 决定

本轮对接按现状走：生图/改图用 Agent2API 的 hunyuan-image-alpha(-edit)，视频用 Magpie 的 minimax-code/MiniMax-Hailuo-2.3。不去改 Agent2API 的通道白名单、不给它加视频端点（那是上游引擎的能力边界，改它要动 Rust 源码并重新编译，收益不抵风险）。agnes-video-2.5 虽然上游有真视频接口（mode=reference 可用），但余额只剩 $0.0996、单次视频要 $0.125，暂时也用不了。

## 后果

代价：文生图只有 1 个模型（hunyuan），没有 seed/negative_prompt/style，n 只能 1；视频固定 6 秒且并发 1，做批量商品视频会很慢（每个约 60-75 秒，串行）。要做高质量多模型选型，得等 Agent2API 上游放开通道或充值 agnes/lyrouter（lyrouter 视频接口存在但 402 insufficient credit）。收益：不碰引擎源码，升级引擎时不会冲突。
