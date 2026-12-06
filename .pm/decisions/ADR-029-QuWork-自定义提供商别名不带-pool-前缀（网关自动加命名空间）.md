# ADR-029 QuWork 自定义提供商别名不带 pool/ 前缀（网关自动加命名空间）

- 日期: 2026-11-25
- 状态: 已接受

## 背景

把 QuWork llmToken 接入 Agent2API 自定义提供商时，任务要求对外模型 id 为 pool/quwork-deepseek-flash。setCustomModels 的 mappings.alias 直接填 pool/quwork-deepseek-flash 后，网关 /gw/v1/models 暴露出 pool/pool/quwork-deepseek-flash，调用报 model_not_found: quwork-deepseek-flash。对比其它自定义提供商（如 pool/catpaw-…、pool/numes-free-…）可见它们本地 alias 均不含 pool/。

## 决定

setCustomModels 的 mappings.alias 填 quwork-deepseek-flash（不含 pool/），引擎/网关自动加 pool/ 命名空间后对外即 pool/quwork-deepseek-flash。脚本用 QURWORK_LOCAL_ALIAS/QURWORK_PUBLIC_ALIAS 两个常量区分，setCustomModels 整表保存可幂等纠正旧错误别名。

## 后果

自定义提供商别名一律按「不含 pool/ 的本地名」填写；写错会以 pool/pool/ 形态出现且报 model_not_found，需重跑 setCustomModels 整表覆盖。此坑适用于所有走 setCustomModels 的自定义提供商接入。
