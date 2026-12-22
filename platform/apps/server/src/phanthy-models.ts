export const PHANTHY_GATEWAY_MODEL = "phanthy/deepseek-v4.1-flash-1214";

export const PHANTHY_GATEWAY_MODELS: import("@coding-hub/engines").EngineModel[] = [
  {
    id: PHANTHY_GATEWAY_MODEL,
    name: "DeepSeek V4.1 Flash 1214 (Phanthy GUI)",
    ownedBy: "phanthy-gui",
    kind: "chat",
    inputModalities: ["text"],
    outputModalities: ["text"],
    supportsReasoning: false,
    supportsToolCall: true,
  },
];
