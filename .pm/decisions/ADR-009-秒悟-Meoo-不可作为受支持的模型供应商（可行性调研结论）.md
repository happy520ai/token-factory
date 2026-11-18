# ADR-009 秒悟 Meoo 不可作为受支持的模型供应商（可行性调研结论）

- 日期: 2026-11-16
- 状态: 已接受

## 背景

你希望把「秒悟 Meoo」接进 Coding Hub 当模型出口，做成代理转发去用其内部模型。已核实 Meoo 开放平台（docs.meoo.com/open）、产品文档（features/ai.md、models.md、cli.md）、定价页、ToS、@aliyun-meoo/cli 与 ali-meoo/meoo-sdk-go，以及公开社区实践。本仓库此前无任何 Meoo 引用，EngineId 为封闭联合类型 magpie|agent2api。

## 决定

不把秒悟 Meoo 作为受支持的模型供应商接入 Coding Hub。理由：① 开放平台 /open/v1 没有 chat/completions、models 等推理端点，只有项目 + Agent Run + SSE，语义是「让 Agent 在项目沙箱里生成/改应用」，不是无状态补全；② 唯一 OpenAI 形状的 api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions 只面向「Meoo 生成的应用内部」，凭证 MEOO_PROJECT_API_KEY 由 Meoo 自动签发并注入应用运行环境，官方未提供开发者控制台自助入口、也未授权外部复用（CLI 的 cloud pull-env 只同步 Supabase 变量，不含该 Key）；③ Meoo CLI 没有 model/chat/serve/proxy/gateway 命令；④ ToS 3.3.2 禁止转售/分发与未授权自动化，开放平台亦声明当前仅建议用于开发和预发联调；⑤ 模型清单按项目经 agent/capabilities 动态返回，计费为积分（输入/输出/缓存分档）而非 token 包，且有套餐级并发上限。若要「用 Meoo 里的模型」，优先走底层供应商（Qwen 系列本质是阿里云百炼 DashScope，本身 OpenAI 兼容、可自助申请 Key；Kimi/GLM/MiniMax/DeepSeek 在 Agent2API 已有对应 provider），经 Meoo 反而更贵更不稳。

## 后果

若仍要内部试验：路径 A 最贴近「代理转发」，但取决于能否取得 MEOO_PROJECT_API_KEY（官方未提供自助入口），需先做最小验证；路径 B 语义损失大（无 temperature/max_tokens/system role、可能触发工具调用与长时间构建、积分非 token），只适合内部玩；路径 C（接底层供应商）为推荐主路。若后续决定接入，应另立新 ADR 并升级本条。当前不创建 Meoo adapter、不改动 EngineId。
