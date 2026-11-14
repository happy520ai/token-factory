# ADR-001 CodeArts 账号改用「家内轮询」分摊流量

- 日期: 2026-11-14
- 状态: 已接受

## 背景

两个 CodeArts 账号接入后，默认「顺序优先」策略下所有流量都由 priority 更高的账号承接，另一个账号永远空转（实测 6/6 请求只走 priority 46 的账号）。用户希望两个账号的积分都被用上。

## 决定

通过引擎 HTTP API（PUT /api/routing，控制面未透出该开关）把全局路由策略改为 provider（家内轮询），并把会话粘性 routingSticky 从 auto 改为 session。其余字段（熔断器关闭、故障退避开启、routingSink=true）保持原样。

## 后果

- 同一提供商内部账号按请求轮流承接，两个 CodeArts 账号积分都会被消耗。\n- 会话粘性为 session 后，同一会话固定在一个账号上，利于上下文连续。\n- routingSink 仍为 true：某账号被 429 会把整家排到队尾 30 分钟，需观察 CodeArts 的限流频率。\n- 该设置为全局生效，影响所有提供商。回滚方式：PUT /api/routing 设回 order。
