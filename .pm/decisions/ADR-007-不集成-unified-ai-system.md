# ADR-007 不集成 unified-ai-system

- 日期: 2026-11-14
- 状态: 已接受

## 背景

用户提出把自己 GitHub 上的 unified-ai-system（自托管 AI 网关 + 本地客户端智能管理 + 受治理执行/组织能力）与 Coding Hub 做集成。深度阅读其源码与 docs 后（已克隆到 D:\\DevTools\\_inspect\\unified-ai-system），对比了两者定位与能力边界。

## 决定

不接入、不移植。用户判断帮助不大。保持现状：Coding Hub 继续作为账号舰队调度（供给侧），unified-ai-system 独立存在，两者不做代码级集成。

## 后果

- 避免引入一套与现有 hub 重叠的协议/治理层带来的维护负担。\n- 日后若需要其中的能力（如 route-plan/审批链、policy-engine 决策代数、证据文化、workforce/forge），可再单独评估单点借鉴，而不是整体接入。\n- 克隆副本留在 D:\\DevTools\\_inspect\\unified-ai-system，不需要时可删除。
