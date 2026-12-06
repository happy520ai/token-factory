# ADR-028 小浣熊凭证改走「独立浏览器 profile + 每日巡检」，平台加 V8 堆上限

- 日期: 2026-11-25
- 状态: 已接受

## 背景

小浣熊 6 个账号 2026-11-24 全失效；排查发现三个硬约束：①引擎 PATCH /api/agent2api/accounts/:id {token} 返回 200 但 token 不落地（tokenTail/updatedAt 均不变）；②上游禁用旧刷新接口，引擎无法自动续期；③token 与浏览器设备会话绑定，同一 profile 换号登录会吊销上一个账号的 token。同期平台一天崩 4 次，退出码 -1073740791（0xC0000409），崩溃瞬间物理内存仅剩 3.1GB/31.8GB。

## 决定

小浣熊改为「每账号一份独立普通 Chrome profile（仅开 remote-debugging-port，真人登录过阿里云验证）+ 引擎侧删旧号重建」：raccoon-harvest.mjs 负责单号采摘重建，raccoon-refresh-all.mjs 每日 08:30 无头巡检所有 profile、直连上游验 token 后差异刷新。平台主进程启动加 --max-old-space-size=3072 限制 V8 堆，避免内存压力下崩溃。

## 后果

优点：token 失效后多数情况可自动恢复，不再频繁人工登录；堆上限让崩溃从 OOM 变为可控退出。代价：每个账号占用一个 Chrome profile 目录与浏览器会话；会话被上游彻底吊销时仍需人工登录一次；Playwright 启动的浏览器因自动化特征无法过阿里云验证，必须用普通 Chrome。
