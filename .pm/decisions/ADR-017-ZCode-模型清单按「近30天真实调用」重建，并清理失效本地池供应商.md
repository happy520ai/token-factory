# ADR-017 ZCode 模型清单按「近30天真实调用」重建，并清理失效本地池供应商

- 日期: 2026-11-18
- 状态: 已接受

## 背景

ZCode 的 coding-hub 供应商写死 31 个模型，其中 15 个近30天 0 调用；4 个大小写与引擎目录不一致（pool/GLM-5.3 vs pool/glm-5.3）。同时 openxlab-pool(8793)、xfyun-pool(8794) 指向的本地代理已随密钥池迁入 Coding Hub 而停用，成为死条目。ZCode 无动态拉取机制，只能写静态清单。

## 决定

以 Coding Hub 路由策略的模型集合（= 近30天有真实调用、引擎在管）作为 ZCode coding-hub 清单，共 38 个，统一用引擎目录规范名（pool/ 前缀、小写），按调用量降序排列；保留仍命中模型的自定义 contextWindow/maxOutputTokens 规则，新模型用默认规则。从 ZCode 配置中移除 openxlab-pool、xfyun-pool（含 providerOrder/providerRules/providerModelRules）。

## 后果

ZCode 选择器从 31 项变为 38 项，都是实际用过的模型；0 调用的 max 档（Doubao-Seed-2.1-Pro-max、step-5-preview-max、kimi-k3-max、LongCat-2.0 等）从列表消失，需要时可再加回。两个失效供应商移除后不可再从 ZCode 直连，只能走 coding-hub。备份 provider_config.json.bak-update-models-20261118105805808，脚本 platform/data/tmp/update-zcode-models.mjs。
