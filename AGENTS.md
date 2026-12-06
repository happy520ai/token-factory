<!-- pm-mcp:agents-md:v1:begin -->
# 项目管理规矩（pm-mcp 自动维护段落，可整体删除但不建议）

本项目由 pm-mcp 管理，状态以 .pm/ 目录为准，禁止凭记忆陈述项目状态。

## 开工（每次会话第一件事）
1. get_status：了解阶段、里程碑、进行中任务与其 checkpoint 下一步
2. 不清楚的模块先 search_code 定位到 file:line 再读文件，不要全量读代码
3. 陈述本次计划：做哪个任务、动哪些文件、验收标准

## 做事过程
- 长任务：add_task 时给 steps；用 update_task 附 checkpoint 一次更新进度与会话；保留独立 checkpoint 兼容旧流程
- 走捷径：立刻 add_task(type=debt) 登记债务，不许无声欠债
- 修 bug：完成后 log_debug 记录症状/根因/修法/验证
- 陈述「某功能在某文件」之前，先 search_code 求证

## 收工（缺一不可）
1. feature/fix 先执行相应测试并生成当前源码的质量报告；update_task 置 done + result_note + files，设 record_session:true 一并归档
2. 未完成任务 checkpoint（进展 + 下一步具体动作）
3. 落地的功能 register_feature（入口文件 + 测试文件）
4. update_task 已返回自动会话编号时不重复 log_session；否则用 log_session 如实记录改动文件清单。纯问答无需新建任务或重复记账

## 每个里程碑节点
snapshot_codebase + audit_structure 对账；audit_security 安全体检；audit_license 许可证审计
<!-- pm-mcp:agents-md:v1:end -->

<!-- 以下为项目自定义段落，pm-mcp 增量合并时保留，不被覆盖 -->
## 记忆约定（项目自定义 · ZCode 每次打开项目自动加载）
- **AI 主动记账，不等用户提醒**：只要会话有实质产出（改配置、改代码、跑通验证、做出决策、得到结论），就自行 `update_task` / `log_session` / `record_decision` / `annotate_file`，不需要用户说「记一下」。
- **记账三要素**：做了什么、证据是什么（命令/日志/文件）、下一步是什么。没核实的结论要标注「未核实」，不写成事实。
- **不记账的情况**：纯问答、纯查询、只读浏览——不新建任务、不重复 log_session。
- 台账（.pm/）是单一事实来源：陈述项目状态前先 `get_status` / `search_knowledge`，不要凭对话记忆。


<!-- ano:takeover:managed:v1:begin -->
<!-- ANO 接管工作流（受管段，自动维护） -->

schema: ano.takeover-managed-instructions/1

- 本段由 ANO 强制接管流程维护；策略状态以 `.ano/takeover/policy.json` 为准。
- 策略状态：enforced
- 默认工作流使用 ANO：brief / 任务 / 记忆 / 验收 / DAG。
- 旧 PM（PM-mcp 与 .pm/）在接管生效期间为只读来源，不主写。
- 移除本段不等于撤销授权；退出接管须执行 takeover disable/recover。
<!-- ano:takeover:managed:v1:end -->
