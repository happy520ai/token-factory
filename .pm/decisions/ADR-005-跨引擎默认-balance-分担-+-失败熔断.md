# ADR-005 跨引擎默认 balance 分担 + 失败熔断

- 日期: 2026-11-14
- 状态: 已接受

## 背景

ADR-004 上线后跨引擎只有「失败才接力」，Magpie 侧的账号只有在 Agent2API 不可用时才会被用到，仍不是「所有账号共同接单」。实测 Magpie 仅 zcode 一家（GLM-5.3 等 3 个模型与 Agent2API 重叠），且该账号余额不足会返回 429。

## 决定

cascadeMode 默认改为 balance：裸名请求按模型轮流分给每个能服务它的引擎，两边的账号都会实际接到请求；引擎内部仍用 order 固定选路以保住前缀缓存。新增失败熔断——刚拒绝过某模型的引擎 60 秒内不入选，冷却到期自动再探，避免对着余额不足/登录失效的账号空转。可用 PLATFORM_CASCADE_MODE=failover 回到旧的单引擎优先行为。

## 后果

- 现有供给下真正跑通「所有账号共同接单」：GLM 系列由 agent2api 与 magpie/zcode 交替承接。\n- zcode 余额不足时，balance 每 60 秒只探一次（实测 6 个请求仅 1 次 failover），其余直达 agent2api，不会持续空转。\n- 后续在 Magpie 接入更多提供商后，balance 会自动把新账号纳入轮转，无需再改代码。\n- 若希望恢复「一台到底、失败才切」，设 PLATFORM_CASCADE_MODE=failover 并重启控制面。
