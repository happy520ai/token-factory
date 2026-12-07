/**
 * 允许在「尚未持有管理员凭据」时访问的 API 路径。
 *
 * 登录本身必须在列，否则先有鸡还是先有蛋 —— 扫码登录的全部意义就是用一次
 * 手机批准换到会话，要求它先带会话会直接死锁。
 *
 * 放行不等于没有防护：每个 handler 自己仍然校验来源（loopback + 同源）、
 * challenge 归属 Cookie、手机批准状态。设备列表与撤销**不在**这里，
 * 它们管理绑定关系，必须留在管理员鉴权之后。
 */
const PRE_AUTH_PATHS = new Set([
  "/api/login",
  "/api/logout",
  "/api/session",
  "/api/healthz",
  // 扫码登录三步：生成二维码 / 轮询批准 / 换取会话。
  "/api/pairing/start",
  "/api/pairing/poll",
  "/api/pairing/finish",
]);

export function isPreAuthPath(path: string): boolean {
  return PRE_AUTH_PATHS.has(path);
}

/** 仅暴露给测试与自检，避免两处各写一份清单。 */
export const preAuthPaths: readonly string[] = [...PRE_AUTH_PATHS].sort();
