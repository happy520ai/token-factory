export const TOOL_CATEGORIES = [
  { id: "chat", label: "对话与 API" },
  { id: "code", label: "编程" },
  { id: "image", label: "图像" },
  { id: "voice", label: "语音" },
  { id: "music", label: "音乐" },
  { id: "video", label: "视频" },
  { id: "writing", label: "写作" },
  { id: "search", label: "搜索" },
  { id: "notes", label: "笔记" },
] as const;

export type ToolCategory = typeof TOOL_CATEGORIES[number]["id"];
export type ToolRuntime = "cloud" | "local" | "client";
export type ToolAccess = "free-tier" | "self-hosted" | "bring-model" | "check";
export type ToolSort = "curated" | "name" | "category";

export const TOOL_RUNTIME_LABELS: Record<ToolRuntime, string> = {
  cloud: "在线服务", local: "本地 / 自托管", client: "自选模型客户端",
};
export const TOOL_ACCESS_LABELS: Record<ToolAccess, string> = {
  "free-tier": "免费层级待复核", "self-hosted": "自行部署", "bring-model": "模型另计费", check: "方案待确认",
};
export const TOOL_CATALOG_SOURCE = { url: "https://aileak.zip/free", reviewedAt: "2026-11-28" } as const;
export const TOOL_FAVORITES_KEY = "coding-hub:tool-favorites:v1";

export interface CatalogTool {
  id: string;
  name: string;
  category: ToolCategory;
  url: string;
  summary: string;
  runtime: ToolRuntime;
  access: ToolAccess;
  tags: readonly string[];
  icon: string;
}

type ToolRow = readonly [id: string, name: string, category: ToolCategory, url: string, summary: string, runtime: ToolRuntime, access: ToolAccess, ...tags: string[]];

// 名称和入口参考公开目录；介绍独立编写，不将第三方免费方案当作已核实承诺。
const rows: readonly ToolRow[] = [
  ["huggingchat", "HuggingChat", "chat", "https://huggingface.co/chat", "在浏览器中体验开放模型的对话入口。", "cloud", "free-tier", "聊天", "开放模型"],
  ["ai-studio", "Google AI Studio", "chat", "https://aistudio.google.com", "调试 Gemini 提示词、模型能力和 API 调用。", "cloud", "free-tier", "Gemini", "API", "开发者"],
  ["gemini", "Gemini", "chat", "https://gemini.google.com", "Google 的通用对话与多模态助手。", "cloud", "free-tier", "聊天", "多模态"],
  ["claude", "Claude", "chat", "https://claude.ai", "面向阅读、写作与代码协作的对话助手。", "cloud", "free-tier", "聊天", "写作", "代码"],
  ["le-chat", "Le Chat", "chat", "https://chat.mistral.ai", "Mistral 提供的网页对话入口。", "cloud", "free-tier", "Mistral", "聊天"],
  ["deepseek", "DeepSeek Chat", "chat", "https://chat.deepseek.com", "DeepSeek 的网页聊天与推理入口。", "cloud", "free-tier", "深度求索", "推理", "中文"],
  ["qwen", "Qwen Chat", "chat", "https://chat.qwen.ai", "通义千问的网页多模态对话入口。", "cloud", "free-tier", "通义千问", "中文"],
  ["copilot", "Microsoft Copilot", "chat", "https://copilot.com", "微软提供的网页 AI 助手。", "cloud", "free-tier", "聊天", "搜索"],
  ["duck-ai", "Duck.ai", "chat", "https://duck.ai", "DuckDuckGo 提供的多模型聊天入口。", "cloud", "free-tier", "聊天", "隐私"],
  ["arena", "Arena", "chat", "https://arena.ai", "通过并排对话比较不同模型的回答。", "cloud", "free-tier", "模型评测", "对比"],
  ["groq", "Groq", "chat", "https://groq.com", "面向开发者的模型推理服务。", "cloud", "free-tier", "API", "推理"],
  ["openrouter", "OpenRouter", "chat", "https://openrouter.ai", "通过统一接口查找和调用不同供应商的模型。", "cloud", "free-tier", "API", "模型路由"],
  ["nvidia-nim", "NVIDIA NIM", "chat", "https://build.nvidia.com", "浏览和试用 NVIDIA 的模型与推理服务。", "cloud", "free-tier", "API", "开发者"],
  ["workers-ai", "Cloudflare Workers AI", "chat", "https://developers.cloudflare.com/workers-ai/", "在 Workers 生态中使用托管推理接口。", "cloud", "free-tier", "API", "边缘计算"],
  ["cerebras", "Cerebras Cloud", "chat", "https://cloud.cerebras.ai", "提供大语言模型推理的开发者平台。", "cloud", "free-tier", "API", "推理"],
  ["sambanova", "SambaNova Cloud", "chat", "https://cloud.sambanova.ai", "在线体验模型并查看开发者接口。", "cloud", "free-tier", "API", "开发者"],
  ["mistral-api", "Mistral API", "chat", "https://docs.mistral.ai", "Mistral 模型接口与集成文档。", "cloud", "check", "API", "文档"],
  ["continue", "Continue", "code", "https://github.com/continuedev/continue", "为编程工作流配置模型和 AI 辅助能力。", "client", "bring-model", "IDE", "自选模型"],
  ["cline", "Cline", "code", "https://github.com/cline/cline", "在编辑器中执行分步编码任务的助手。", "client", "bring-model", "VS Code", "Agent"],
  ["aider", "Aider", "code", "https://github.com/Aider-AI/aider", "通过终端对话修改代码仓库。", "client", "bring-model", "CLI", "Git"],
  ["zed", "Zed", "code", "https://zed.dev", "将 AI 工作流融入代码编辑器。", "client", "bring-model", "编辑器", "自选模型"],
  ["tabby", "Tabby", "code", "https://github.com/TabbyML/tabby", "自行部署代码补全服务。", "local", "self-hosted", "代码补全", "自托管"],
  ["goose", "Goose", "code", "https://github.com/aaif-goose/goose", "连接模型和工具完成开发任务的 Agent。", "client", "bring-model", "Agent", "开发者"],
  ["codex-cli", "OpenAI Codex CLI", "code", "https://github.com/openai/codex", "在命令行中与代码助手协作。", "client", "bring-model", "CLI", "Agent"],
  ["gemini-cli", "Gemini CLI", "code", "https://github.com/google-gemini/gemini-cli", "在终端使用 Gemini 进行开发协作。", "client", "check", "CLI", "Gemini"],
  ["qodo", "Qodo", "code", "https://www.qodo.ai", "辅助代码审查和代码质量工作流。", "cloud", "check", "代码审查", "测试"],
  ["comfyui", "ComfyUI", "image", "https://github.com/Comfy-Org/ComfyUI", "使用节点工作流组织图像生成任务。", "local", "self-hosted", "节点", "工作流"],
  ["fooocus", "Fooocus", "image", "https://github.com/lllyasviel/Fooocus", "侧重简化提示词与生成操作的图像界面。", "local", "self-hosted", "文生图", "Stable Diffusion"],
  ["forge", "Forge", "image", "https://github.com/lllyasviel/stable-diffusion-webui-forge", "运行 Stable Diffusion 的本地图形界面。", "local", "self-hosted", "Stable Diffusion", "WebUI"],
  ["leonardo", "Leonardo", "image", "https://leonardo.ai", "在线创建图像和视觉素材。", "cloud", "check", "文生图", "设计"],
  ["ideogram", "Ideogram", "image", "https://ideogram.ai", "用于图像创作与文字视觉设计的在线工具。", "cloud", "check", "文生图", "文字排版"],
  ["bing-image", "Bing Image Creator", "image", "https://www.bing.com/images/create", "通过 Bing 入口进行提示词图像创作。", "cloud", "free-tier", "文生图", "微软"],
  ["firefly", "Adobe Firefly", "image", "https://www.adobe.com/products/firefly.html", "Adobe 的生成式创意工具入口。", "cloud", "check", "设计", "创意"],
  ["civitai", "Civitai", "image", "https://civitai.com", "查找社区模型、工作流和创作资源。", "cloud", "check", "模型库", "社区"],
  ["krea", "Krea", "image", "https://www.krea.ai", "用于视觉生成和编辑的在线创作工具。", "cloud", "check", "设计", "图像编辑"],
  ["recraft", "Recraft", "image", "https://www.recraft.ai", "用于设计素材和插画创作的生成工具。", "cloud", "check", "设计", "插画"],
  ["pollinations", "Pollinations", "image", "https://pollinations.ai", "探索生成式媒体服务及其接口。", "cloud", "check", "API", "生成媒体"],
  ["kokoro", "Kokoro", "voice", "https://github.com/hexgrad/kokoro", "可在自有环境运行的语音合成模型。", "local", "self-hosted", "TTS", "语音合成"],
  ["piper", "Piper", "voice", "https://github.com/OHF-Voice/piper1-gpl", "面向本地运行的文字转语音项目。", "local", "self-hosted", "TTS", "本地语音"],
  ["openvoice", "OpenVoice", "voice", "https://github.com/myshell-ai/OpenVoice", "研究语音风格控制和音色克隆。", "local", "self-hosted", "语音克隆", "研究"],
  ["f5-tts", "F5-TTS", "voice", "https://github.com/SWivid/F5-TTS", "用于文字转语音实验的模型项目。", "local", "self-hosted", "TTS", "语音合成"],
  ["chattts", "ChatTTS", "voice", "https://github.com/2noise/ChatTTS", "面向对话场景的语音合成项目。", "local", "self-hosted", "TTS", "中文"],
  ["fish-speech", "Fish Speech", "voice", "https://github.com/fishaudio/fish-speech", "研究和运行语音生成模型。", "local", "self-hosted", "TTS", "语音生成"],
  ["cosyvoice", "CosyVoice", "voice", "https://github.com/QwenAudio/CosyVoice", "提供多语言语音合成能力的项目。", "local", "self-hosted", "TTS", "中文"],
  ["edge-tts", "edge-tts", "voice", "https://github.com/rany2/edge-tts", "通过命令行使用依赖在线服务的语音合成。", "client", "check", "TTS", "联网", "CLI"],
  ["elevenlabs", "ElevenLabs", "voice", "https://elevenlabs.io", "在线语音生成与音频创作平台。", "cloud", "check", "TTS", "音频"],
  ["ace-step", "ACE-Step", "music", "https://github.com/ace-step/ACE-Step", "在自有设备上探索音乐生成。", "local", "self-hosted", "音乐生成", "音频"],
  ["audiocraft", "AudioCraft", "music", "https://github.com/facebookresearch/audiocraft", "用于音乐与音频生成研究的工具集。", "local", "self-hosted", "音乐生成", "研究"],
  ["stable-audio", "Stable Audio Tools", "music", "https://github.com/Stability-AI/stable-audio-tools", "训练和运行生成式音频模型的工具。", "local", "self-hosted", "音频", "训练"],
  ["yue", "YuE", "music", "https://github.com/multimodal-art-projection/YuE", "探索歌曲和人声音乐生成。", "local", "self-hosted", "歌曲", "音乐生成"],
  ["udio", "Udio", "music", "https://www.udio.com", "通过网页进行歌曲与音乐创作。", "cloud", "check", "歌曲", "在线创作"],
  ["ltx-video", "LTX Video", "video", "https://github.com/Lightricks/LTX-Video", "在自有环境中运行视频生成工作流。", "local", "self-hosted", "视频生成", "工作流"],
  ["wan", "Wan", "video", "https://github.com/Wan-Video/Wan2.1", "用于视频生成的模型与推理项目。", "local", "self-hosted", "万相", "文生视频"],
  ["cogvideo", "CogVideo", "video", "https://github.com/zai-org/CogVideo", "探索文本到视频的模型与实现。", "local", "self-hosted", "文生视频", "研究"],
  ["framepack", "FramePack", "video", "https://github.com/lllyasviel/FramePack", "用于视频生成实验的本地项目。", "local", "self-hosted", "视频生成", "图生视频"],
  ["hunyuan-video", "HunyuanVideo", "video", "https://github.com/Tencent-Hunyuan/HunyuanVideo", "腾讯混元的视频生成模型项目。", "local", "self-hosted", "混元", "视频生成"],
  ["open-sora", "Open-Sora", "video", "https://github.com/hpcaitech/Open-Sora", "研究视频生成的模型与训练工作流。", "local", "self-hosted", "文生视频", "训练"],
  ["mochi", "Mochi", "video", "https://github.com/genmoai/mochi", "在自有环境探索视频生成模型。", "local", "self-hosted", "文生视频", "研究"],
  ["languagetool", "LanguageTool", "writing", "https://languagetool.org", "检查多语言文本的拼写、语法与表达。", "cloud", "free-tier", "语法", "校对"],
  ["perplexica", "Perplexica / Vane", "search", "https://github.com/ItzCrazyKns/Vane", "自行部署结合检索与模型回答的搜索工具。", "local", "self-hosted", "AI 搜索", "自选模型"],
  ["perplexity", "Perplexity", "search", "https://www.perplexity.ai", "以问题为入口查找资料和来源。", "cloud", "free-tier", "AI 搜索", "引用"],
  ["phind", "Phind", "search", "https://www.phind.com", "面向技术问题的搜索与问答工具。", "cloud", "free-tier", "AI 搜索", "开发者"],
  ["you", "You.com", "search", "https://you.com", "结合搜索与 AI 助手的在线入口。", "cloud", "free-tier", "AI 搜索", "助手"],
  ["appflowy", "AppFlowy", "notes", "https://appflowy.com", "组织文档、任务与知识的工作空间。", "local", "check", "笔记", "知识库"],
  ["affine", "AFFiNE", "notes", "https://affine.pro", "结合文档、白板与知识管理的工作空间。", "local", "check", "白板", "笔记"],
  ["anytype", "Anytype", "notes", "https://anytype.io", "使用对象和关联组织个人知识。", "local", "check", "笔记", "知识库"],
];

const ICON_ROOT = "/tool-icons/";
const ICON_ALIASES: Record<string, string> = {
  "huggingchat": "huggingface",
  "ai-studio": "aistudio",
  "duck-ai": "duckduckgo",
  "le-chat": "mistral",
  "nvidia-nim": "nvidia",
  "workers-ai": "cloudflare",
  "mistral-api": "mistral",
  "codex-cli": "codex",
  "gemini-cli": "geminicli",
  "bing-image": "bing",
  "firefly": "adobefirefly",
  "fish-speech": "fishaudio",
  "stable-audio": "stability",
  "hunyuan-video": "hunyuan",
};

const ICON_FILES: Record<string, string> = {
  "aider": "aider.png",
  "continue": "continue.png",
  "tabby": "tabby.png",
  "leonardo": "leonardo.png",
  "ltx-video": "ltx-video.png",
  "wan": "wan.png",
  "mochi": "mochi.ico",
  "perplexica": "perplexica.png",
};

// 没有可靠品牌资源的项目使用用途图标，不冒用其他项目的 Logo。
const ICON_FALLBACKS: Record<string, ToolCategory> = {
  "fooocus": "image",
  "forge": "image",
  "kokoro": "voice",
  "piper": "voice",
  "openvoice": "voice",
  "f5-tts": "voice",
  "chattts": "voice",
  "cosyvoice": "voice",
  "edge-tts": "voice",
  "ace-step": "music",
  "audiocraft": "music",
  "yue": "music",
  "framepack": "video",
  "open-sora": "video",
};

function toolIconPath(id: string): string {
  const asset = ICON_FILES[id];
  if (asset) return `${ICON_ROOT}${asset}`;
  const icon = ICON_ALIASES[id] ?? (ICON_FALLBACKS[id] ? `default-${ICON_FALLBACKS[id]}` : id);
  return `${ICON_ROOT}${icon}.svg`;
}

export const TOOL_CATALOG: readonly CatalogTool[] = rows.map(([id, name, category, url, summary, runtime, access, ...tags]) => ({ id, name, category, url, summary, runtime, access, tags, icon: toolIconPath(id) }));
const toolIds = new Set(TOOL_CATALOG.map((tool) => tool.id));

export function toolCategoryLabel(category: ToolCategory): string {
  return TOOL_CATEGORIES.find((item) => item.id === category)?.label ?? category;
}

export function toolCaveat(tool: CatalogTool): string {
  if (tool.access === "self-hosted") return "代码、模型权重和商用许可需分别查看原仓库；设备、显存、模型下载和运行成本由你承担。收录不代表已适配 Coding Hub。";
  if (tool.access === "bring-model") return "客户端与模型用量分开计算。需要自行配置模型、账号或 API Key；有客户端不等于有免费模型额度。";
  if (tool.access === "free-tier") return "参考目录将其列为带免费层级的服务，尚未逐项核实当前额度。可能受账号、地区、模型和速率限制，请以官网实时方案为准。";
  return "当前免费方案、许可或使用条件尚未核实。请先查看官网说明，不要将收录视为免费、无限量或可商用承诺。";
}

export interface ToolFilters {
  query?: string;
  category?: ToolCategory | "all";
  runtime?: ToolRuntime | "all";
  access?: ToolAccess | "all";
  favoritesOnly?: boolean;
  favorites?: readonly string[];
  sort?: ToolSort;
}

export function filterTools(tools: readonly CatalogTool[], filters: ToolFilters = {}): CatalogTool[] {
  const terms = (filters.query ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const favorites = new Set(filters.favorites ?? []);
  const filtered = tools.filter((tool) => {
    if (filters.category && filters.category !== "all" && tool.category !== filters.category) return false;
    if (filters.runtime && filters.runtime !== "all" && tool.runtime !== filters.runtime) return false;
    if (filters.access && filters.access !== "all" && tool.access !== filters.access) return false;
    if (filters.favoritesOnly && !favorites.has(tool.id)) return false;
    const text = [tool.name, tool.summary, toolCategoryLabel(tool.category), TOOL_RUNTIME_LABELS[tool.runtime], ...tool.tags].join(" ").toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
  if (filters.sort === "name") filtered.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
  if (filters.sort === "category") filtered.sort((a, b) => TOOL_CATEGORIES.findIndex((item) => item.id === a.category) - TOOL_CATEGORIES.findIndex((item) => item.id === b.category) || a.name.localeCompare(b.name, "en"));
  return filtered;
}

export function parseToolFavorites(value: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && toolIds.has(id)))] : [];
  } catch {
    return [];
  }
}

export function toggleToolFavorite(favorites: readonly string[], id: string): string[] {
  if (!toolIds.has(id)) return [...favorites];
  return favorites.includes(id) ? favorites.filter((item) => item !== id) : [...favorites, id];
}

export function toolHash(id?: string): string {
  return id && toolIds.has(id) ? `#tools?tool=${encodeURIComponent(id)}` : "#tools";
}

export function toolIdFromHash(hash: string): string | null {
  const [page, query = ""] = hash.replace(/^#/, "").split("?");
  if (page !== "tools") return null;
  const id = new URLSearchParams(query).get("tool");
  return id && toolIds.has(id) ? id : null;
}
