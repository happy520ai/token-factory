// Adapted independently from the MIT-licensed freebie-radar taxonomy and review concepts:
// https://github.com/ZiChuanLan/freebie-radar (Copyright (c) 2026 ZiChuanLan).
// This file uses the upstream project's six acquisition modes and freshness/evidence concepts.
const BASELINE_FREE_SOURCES = new Set([
  "aihot", "freellm", "freetoken", "ai-welfare",
  "gamerpower", "itad-giveaways", "sharewareonsale", "free-for-dev",
]);
const OBTAIN_SCORE = { free: 100, conditional: 72, trial: 40, lottery: 32, promo: 18, paid: 0, unknown: 0 };
const STALE_AFTER_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

// 常青清单（provider 级额度表）不该按时间过期；只有时效性活动才判「过旧」。
const STALE_ELIGIBLE_SOURCES = new Set([
  "aihot", "aihot-news",
  "gamerpower", "itad-giveaways", "llm-intel", "nodeloc", "sharewareonsale",
]);
const SOURCE_SCORE = {
  aihot: 92,
  freellm: 78,
  freetoken: 82,
  "ai-welfare": 82,
  "free-for-dev": 84,
  gamerpower: 80,
  "itad-giveaways": 78,
  "llm-intel": 60,
  nodeloc: 70,
  sharewareonsale: 68,
};

// 「免费被撤销」必须与免费/额度同现才算数：裸的「下线」会误伤
// 「下线了该模型的详细说明」这类额度变更播报。
const REVOKED = /(?:取消|撤销|停止|停用|关停|终止|暂停|关闭|下线)(?:了|掉|原有|所有|其|的|提供|供应|开放|使用|支持|现有|原先|此前|全部|\s){0,4}(?:免费|白嫖|限免|福利|赠品)|不再(?:提供|开放|支持|有|享受|含|包含|享有)?\s*(?:免费|白嫖|限免)|(?:免费(?:额度|档|层|服务|试用|使用|访问)?|白嫖|限免)(?:配额|次数|速率|速度)?\s*(?:已|已经)?\s*(?:取消|撤销|停止|结束|到期|下线|不再提供|不再含|缩水|减少|下调|削减|收紧)|免费\s*(?:已|已经|被)\s*(?:取消|撤销|停止|结束|到期|下线)/i;
const LOTTERY = /抽奖|抽\s*\d+\s*(?:份|个|名|位|人)|随机送|开奖|中奖|锦鲤|抽签|抽选|sweepstakes|\b(?:raffle|winners?|lucky\s+draw)\b/i;
const PROMO = /招商|加盟|代理|推广位|商务合作|带货|返佣|分成|充值后(?:使用|可用)|promo(?:tion)?\s+code/i;
const TRIAL = /免费试用|免费体验\s*\d+\s*(?:天|日|个月|月)|首月免费|试用期|体验期|到期收费|free\s+trial|free\s+for\s+\d+\s+days|demo\s+(?:is\s+)?available/i;
const CONDITIONAL = /回帖|盖楼|转发|关注.{0,8}(?:领取|获得|送)|邀请.{0,8}(?:领取|获得|送)|拉新|实名|绑卡|下单|首单|充值|评论.{0,8}(?:领取|获得)|签到.{0,8}(?:领取|获得|送)|注册(?:账号|后|即可)|验证邮箱|绑定手机|需登录|登录后|条件领取/i;
const PAID = /(?:售价|现价|到手价|仅需|支付|付费|收费|优惠价|折后价)\s*[¥￥$]?\s*\d|\bpaid\s+(?:plan|subscription)\b/i;
const FREE_SIGNAL = /免费|白嫖|限免|免费额度|免费模型|赠送|领取|0\s*元|零元|free\s*(?:tier|credits?|models?|tokens?|quota|access)|no-cost|complimentary/i;
const QUESTION = /求助|求推荐|有没有人|请问|值得吗|值不值|好不好|靠谱吗|还有吗|怎么(?:领|用|办)|如何(?:领|用|办)|有吗[？?]?$/i;
const CODE_PATTERNS = [
  /(?:兑换码|优惠码|邀请码|激活码|code)\s*[:：=]?\s*([A-Z0-9][A-Z0-9-]{4,23})/gi,
  /\b[A-Z0-9]{8,20}\b/g,
];

function classifyObtain(text, source, yuan) {
  if (LOTTERY.test(text)) return "lottery";
  if (PROMO.test(text)) return "promo";
  if (TRIAL.test(text)) return "trial";
  const withoutNegatedConditions = text.replace(/(?:无需|无须|不用|不必|不需要)\s*(?:注册|验证|绑定|登录|充值|下单|关注|实名|绑卡)/g, "");
  if (CONDITIONAL.test(withoutNegatedConditions)) return "conditional";
  // yuan is the face value of free credits in this feed, not the purchase price.
  if (PAID.test(text)) return "paid";
  if (FREE_SIGNAL.test(text) || BASELINE_FREE_SOURCES.has(source)) return "free";
  return "unknown";
}

function guessCategory(text) {
  if (/游戏|喜加一|Epic|Steam|GOG|GamerPower/i.test(text)) return "game";
  if (/云服务器|云服务|VPS|主机|域名|Cloudflare/i.test(text)) return "cloud";
  if (/AI|模型|Token|LLM|API|额度|算力/i.test(text)) return "ai";
  if (/开源|GitHub|软件|License|许可证/i.test(text)) return "software";
  if (/实物|食品|饮料|咖啡|奶茶|优惠券|外卖|购物/i.test(text)) return "goods";
  return "other";
}

function extractCodes(text) {
  const codes = new Set();
  for (const pattern of CODE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = (match[1] ?? match[0] ?? "").trim();
      if (value.length >= 6 && value.length <= 24 && /[A-Z]/i.test(value) && /\d/.test(value)) codes.add(value);
      if (codes.size >= 8) return [...codes];
    }
  }
  return [...codes];
}

function ageDays(timestamp, now) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return Math.max(0, (now - timestamp) / DAY_MS);
}

function freshnessScore(days) {
  if (days === null) return 55;
  return Math.max(0, Math.round(100 * Math.exp(-days / 14)));
}

/** Add conservative, explainable classification to a normalized feed row. */
export function enrichDeal(row, now = Date.now()) {
  const title = String(row.title ?? "");
  const detail = String(row.detail ?? "");
  const text = `${title} ${detail}`.slice(0, 12_000);
  const source = String(row.source ?? "");
  const revoked = REVOKED.test(text);
  const question = QUESTION.test(title);
  const obtain = revoked ? "unknown" : classifyObtain(text, source, row.yuan);
  const hasFreeSignal = FREE_SIGNAL.test(text) || BASELINE_FREE_SOURCES.has(source);
  // 源可以声明自己的形态：额度变化播报（llm-intel）是资讯，不是「有个东西能领」。
  // 声明为 info/news 的源不参与真福利判定，但仍进列表、可按领域与时效过滤。
  const declaredKind = String(row.kind ?? "").toLowerCase();
  const isInformational = declaredKind === "info" || declaredKind === "news" || source === "aihot-news";
  const isFreebie = !isInformational && !revoked && !question && hasFreeSignal && ["free", "conditional", "lottery", "trial"].includes(obtain);
  const contentKind = isInformational ? (declaredKind === "news" || source === "aihot-news" ? "news" : "info") : isFreebie ? "freebie" : "info";
  const firstSeenAt = Number(row.firstSeenAt || row.fetchedAt || now);
  const age = ageDays(firstSeenAt, now);
  const staleEligible = STALE_ELIGIBLE_SOURCES.has(source);
  const stale = staleEligible && age !== null && age > STALE_AFTER_DAYS;
  const expired = Boolean(row.endsAt && Number.isFinite(Date.parse(row.endsAt)) && Date.parse(row.endsAt) < now);
  const obtainScore = OBTAIN_SCORE[obtain];
  const evidenceScore = revoked ? 0 : hasFreeSignal ? (BASELINE_FREE_SOURCES.has(source) ? 82 : 100) : 20;
  const freshness = freshnessScore(age);
  const sourceScore = SOURCE_SCORE[source] ?? 58;
  const score = Math.max(0, Math.min(100, Math.round(obtainScore * 0.35 + evidenceScore * 0.25 + freshness * 0.2 + sourceScore * 0.2)));
  const reasons = [];
  if (revoked) reasons.push("检测到福利已撤销/失效表述");
  if (question) reasons.push("标题是求助或疑问，未作为可领取福利");
  if (obtain === "conditional") reasons.push("领取需要完成额外条件");
  if (obtain === "lottery") reasons.push("随机抽取，不能保证获得");
  if (obtain === "trial") reasons.push("试用/体验存在期限或后续收费条件");
  if (obtain === "promo") reasons.push("命中推广或引流表述");
  if (obtain === "paid") reasons.push("需要付费，不归入免费福利");
  if (stale) reasons.push(`首次发现已超过 ${STALE_AFTER_DAYS} 天`);
  if (expired) reasons.push("活动截止时间已过");
  if (isFreebie && !reasons.length) reasons.push("来源或文本包含明确免费福利信号");

  return {
    ...row,
    obtain,
    category: guessCategory(text),
    contentKind,
    isFreebie,
    isFresh: !stale && !expired,
    isExpired: expired,
    isStale: stale,
    ageDays: age === null ? null : Math.floor(age),
    score,
    quality: Math.max(1, Math.min(5, Math.round(score / 20))),
    review: "rules",
    reason: reasons.join("；") || "未发现足够明确的领取证据",
    codes: extractCodes(text),
  };
}

/** Filter enriched offers using the same server-side rules for UI and callers. */
export function filterDeals(items, filters = {}) {
  const query = String(filters.q ?? "").trim().toLowerCase();
  const obtain = String(filters.obtain ?? "");
  const category = String(filters.category ?? "");
  const kind = String(filters.kind ?? "");
  const maxAgeDays = Number(filters.maxAgeDays ?? 0);
  const minScore = Number(filters.minScore ?? 0);
  return items.filter((item) => {
    if (filters.freebieOnly && !item.isFreebie) return false;
    if (filters.freshOnly && !item.isFresh) return false;
    if (obtain && item.obtain !== obtain) return false;
    if (category && item.category !== category) return false;
    if (kind && item.contentKind !== kind) return false;
    if (Number.isFinite(maxAgeDays) && maxAgeDays > 0 && item.ageDays !== null && item.ageDays > maxAgeDays) return false;
    if (Number.isFinite(minScore) && item.score < minScore) return false;
    if (query && !`${item.title} ${item.provider} ${item.detail} ${item.codes.join(" ")}`.toLowerCase().includes(query)) return false;
    return true;
  }).sort((a, b) => b.score - a.score || b.fetchedAt - a.fetchedAt);
}
