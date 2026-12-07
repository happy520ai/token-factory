/** Magpie GET 返回的密钥掩码不可回写；空字符串表示保留原凭据。 */
export function providerDraft(provider: Record<string, unknown>): Record<string, unknown> {
  const draft: Record<string, unknown> = { ...provider, key: "", balanceToken: "" };
  for (const key of ["accessKey", "account", "stepPlan", "move", "proxyGone", "anonKey", "ready", "chosen", "speaks"]) {
    delete draft[key];
  }
  const models = Array.isArray(provider.models)
    ? [...new Set(provider.models.flatMap((item: unknown) => {
        if (typeof item === "string") return item ? [item] : [];
        if (!item || typeof item !== "object") return [];
        const model = item as Record<string, unknown>;
        return model.on !== false && typeof model.id === "string" && model.id ? [model.id] : [];
      }))]
    : [];
  if (models.length) draft.models = models;
  else delete draft.models;
  return draft;
}
