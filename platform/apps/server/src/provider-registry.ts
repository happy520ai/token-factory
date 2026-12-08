/**
 * Provider 元数据注册表。
 *
 * AIHOT 的活动条目只有「平台名 + 活动页链接」，没有 base_url —— 这正是 43 条
 * 「不可接入」的根因：认得出品台，却不知道怎么把 key 接进来。这里为常见免费 /
 * 付费平台补上 base_url、注册入口、协议与建议引擎，让「看到」直接变成「可接」。
 *
 * 只填有把握的 base_url；填错比不填更糟（会造出一个永远调不通的 provider）。
 * 没有 base_url 的条目只给注册入口，标注「需手动接入」。
 */

export interface ProviderRegistryEntry {
  slug: string;
  name: string;
  /** 别名（中文/英文/简称），用于把活动里的平台名对上来。 */
  aliases: string[];
  baseUrl: string;
  apiKeyUrl: string;
  protocols: string[];
  /** 建议引擎：账号型走 Agent2API，纯 key 走 Magpie。 */
  engineHint: "agent2api" | "magpie" | "";
}

export const PROVIDER_REGISTRY: ProviderRegistryEntry[] = [
  { slug: "nvidia-nim", name: "NVIDIA NIM", aliases: ["nvidia", "nvidia nim", "英伟达"], baseUrl: "https://integrate.api.nvidia.com/v1", apiKeyUrl: "https://build.nvidia.com/settings/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "groq", name: "Groq", aliases: ["groq"], baseUrl: "https://api.groq.com/openai/v1", apiKeyUrl: "https://console.groq.com/keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "openrouter", name: "OpenRouter", aliases: ["openrouter"], baseUrl: "https://openrouter.ai/api/v1", apiKeyUrl: "https://openrouter.ai/keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "together", name: "Together", aliases: ["together", "together ai"], baseUrl: "https://api.together.xyz/v1", apiKeyUrl: "https://api.together.xyz/settings/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "fireworks", name: "Fireworks", aliases: ["fireworks", "fireworks ai"], baseUrl: "https://api.fireworks.ai/inference/v1", apiKeyUrl: "https://fireworks.ai/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "deepinfra", name: "DeepInfra", aliases: ["deepinfra"], baseUrl: "https://api.deepinfra.com/v1/openai", apiKeyUrl: "https://deepinfra.com/dash/api_keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "mistral", name: "Mistral", aliases: ["mistral", "mistral ai"], baseUrl: "https://api.mistral.ai/v1", apiKeyUrl: "https://console.mistral.ai/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "moonshot", name: "Moonshot", aliases: ["moonshot", "月之暗面", "kimi"], baseUrl: "https://api.moonshot.cn/v1", apiKeyUrl: "https://platform.moonshot.cn/console/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "siliconflow", name: "SiliconFlow", aliases: ["硅基流动", "siliconflow"], baseUrl: "https://api.siliconflow.cn/v1", apiKeyUrl: "https://cloud.siliconflow.cn/account/ak", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "deepseek", name: "DeepSeek", aliases: ["deepseek", "深度求索"], baseUrl: "https://api.deepseek.com/v1", apiKeyUrl: "https://platform.deepseek.com/api_keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "zhipu", name: "智谱 BigModel", aliases: ["智谱", "bigmodel", "zhipu"], baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "bailian", name: "阿里百炼", aliases: ["百炼", "bailian", "阿里云百炼", "dashscope"], baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyUrl: "https://bailian.console.aliyun.com/", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "qianfan", name: "百度千帆", aliases: ["千帆", "qianfan", "百度千帆", "文心"], baseUrl: "https://qianfan.baidubce.com/v2", apiKeyUrl: "https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "hunyuan", name: "腾讯混元", aliases: ["混元", "hunyuan", "腾讯混元"], baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", apiKeyUrl: "https://console.cloud.tencent.com/hunyuan/api-key", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "spark", name: "讯飞星火", aliases: ["星火", "spark", "讯飞星火"], baseUrl: "https://spark-api-open.xf-yun.com/v1", apiKeyUrl: "https://console.xfyun.cn/services/bm4", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "stepfun", name: "阶跃星辰", aliases: ["阶跃星辰", "stepfun", "step"], baseUrl: "https://api.stepfun.com/v1", apiKeyUrl: "https://platform.stepfun.com/interface-key", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "minimax", name: "MiniMax", aliases: ["minimax", "minimax code", "minimax"], baseUrl: "https://api.minimaxi.com/v1", apiKeyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "lingyi", name: "零一万物", aliases: ["零一万物", "lingyi", "lingyiwanwu"], baseUrl: "https://api.lingyiwanwu.com/v1", apiKeyUrl: "https://platform.lingyiwanwu.com/apikeys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "sensenova", name: "商汤 SenseNova", aliases: ["sensenova", "商汤", "商汤SenseNova"], baseUrl: "https://api.sensenova.cn/v1", apiKeyUrl: "https://console.sensecore.cn/", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "volcengine-ark", name: "火山方舟", aliases: ["火山方舟", "volcengine", "ark", "豆包"], baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKeyUrl: "https://console.volcengine.com/ark", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "fal", name: "fal", aliases: ["fal", "fal ai"], baseUrl: "https://queue.fal.run", apiKeyUrl: "https://fal.ai/dashboard/keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "elevenlabs", name: "ElevenLabs", aliases: ["elevenlabs"], baseUrl: "https://api.elevenlabs.io/v1", apiKeyUrl: "https://elevenlabs.io/app/settings/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "telnyx", name: "Telnyx", aliases: ["telnyx"], baseUrl: "https://api.telnyx.com/v2", apiKeyUrl: "https://portal.telnyx.com/api-keys", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "reducto", name: "Reducto", aliases: ["reducto"], baseUrl: "https://api.reducto.ai/v1", apiKeyUrl: "https://app.reducto.ai/dashboard", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "livekit", name: "LiveKit", aliases: ["livekit"], baseUrl: "", apiKeyUrl: "https://cloud.livekit.io/projects", protocols: [], engineHint: "" },
  { slug: "nous", name: "Nous Portal", aliases: ["nous", "nous portal", "nous research"], baseUrl: "https://api.nousresearch.com/v1", apiKeyUrl: "https://portal.nousresearch.com", protocols: ["openai-chat"], engineHint: "magpie" },
  { slug: "opencode", name: "OpenCode", aliases: ["opencode", "open code"], baseUrl: "", apiKeyUrl: "https://opencode.ai/settings", protocols: [], engineHint: "" },
  { slug: "devin", name: "Devin", aliases: ["devin", "devin desktop"], baseUrl: "", apiKeyUrl: "https://app.devin.ai/settings", protocols: [], engineHint: "" },
  { slug: "zed", name: "Zed", aliases: ["zed"], baseUrl: "", apiKeyUrl: "https://zed.dev/account", protocols: [], engineHint: "" },
  { slug: "50x", name: "50X", aliases: ["50x"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "agnes", name: "Agnes AI", aliases: ["agnes", "agnes ai"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "somark", name: "SoMark", aliases: ["somark"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "meoo", name: "秒悟 Meoo", aliases: ["秒悟", "meoo"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "wps-lingxi", name: "WPS 灵犀", aliases: ["wps", "wps灵犀", "灵犀"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "shusheng-duanyan", name: "书生·端砚", aliases: ["书生", "端砚", "书生端砚"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "ace-music", name: "ACE Music", aliases: ["ace music", "acemusic"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "ucloud", name: "UCloud 星图", aliases: ["ucloud", "星图"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "mobileclaw", name: "移动云 MobileClaw", aliases: ["移动云", "mobileclaw"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "qiniu", name: "七牛云", aliases: ["七牛云", "七牛", "qiniu"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "chaosuan", name: "超算互联网", aliases: ["超算互联网", "超算"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "ant-bailing", name: "蚂蚁百灵", aliases: ["蚂蚁百灵", "百灵"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "nace", name: "Nace AI", aliases: ["nace", "nace ai", "drex"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "vmodel", name: "VModel", aliases: ["vmodel"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "tencent-tokenhub", name: "腾讯云 TokenHub", aliases: ["tokenhub", "腾讯云tokenhub"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "tencent-edgeone", name: "腾讯 EdgeOne", aliases: ["edgeone", "腾讯edgeone"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "tencent-adp", name: "腾讯云 ADP", aliases: ["adp", "腾讯云adp"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "tencent-cloudbase", name: "腾讯云开发", aliases: ["腾讯云开发", "云开发", "cloudbase"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "huawei-codearts", name: "华为云码道", aliases: ["华为云码道", "码道"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "minicpm", name: "面壁 MiniCPM", aliases: ["面壁", "minicpm", "面壁智能"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "rime", name: "Rime", aliases: ["rime"], baseUrl: "", apiKeyUrl: "", protocols: [], engineHint: "" },
  { slug: "cloudflare", name: "Cloudflare", aliases: ["cloudflare", "cloudflare workers ai"], baseUrl: "https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1", apiKeyUrl: "https://dash.cloudflare.com/profile/api-tokens", protocols: ["openai-chat"], engineHint: "magpie" },
];

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "");
}

/** 把活动里的平台名对到注册表条目（精确 → 别名包含）。 */
export function matchRegistryEntry(
  providerName: string,
  entries: ProviderRegistryEntry[] = PROVIDER_REGISTRY,
): ProviderRegistryEntry | null {
  const key = normalize(providerName);
  if (!key) return null;
  const exact = entries.find(
    (entry) => normalize(entry.name) === key || normalize(entry.slug) === key,
  );
  if (exact) return exact;
  const aliasHit = entries.find((entry) =>
    entry.aliases.some((alias) => {
      const aliasKey = normalize(alias);
      return aliasKey === key || (aliasKey.length >= 2 && key.includes(aliasKey)) || (key.length >= 2 && aliasKey.includes(key));
    }),
  );
  return aliasHit ?? null;
}
