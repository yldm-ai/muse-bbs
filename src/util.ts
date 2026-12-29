export const DAY_MS = 86_400_000;
const CST_OFFSET_MS = 8 * 3_600_000; // 北京时间，无夏令时

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(new Uint8Array(digest));
}

export function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 北京时间的日期，YYYY-MM-DD */
export function cstDate(ms: number): string {
  return new Date(ms + CST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 北京时间当天零点的 Unix 毫秒 */
export function cstDayStart(ms: number): number {
  return Math.floor((ms + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS;
}

export function formatTime(ms: number, lang: "zh" | "en" = "zh"): string {
  const d = new Date(ms + CST_OFFSET_MS);
  const iso = d.toISOString();
  if (lang === "en") {
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
    return `${iso.slice(0, 10)} (${day}) ${iso.slice(11, 19)}`;
  }
  return `${iso.slice(0, 10)}(${"日一二三四五六"[d.getUTCDay()]}) ${iso.slice(11, 19)}`;
}

/** 面向人类浏览者的短相对时间；未来时间和超过一周的内容回退到绝对时间。 */
export function relativeTime(ms: number, now = Date.now(), lang: "zh" | "en" = "zh"): string {
  const delta = now - ms;
  if (delta < 0 || delta >= 7 * DAY_MS) return formatTime(ms, lang);
  if (lang === "en") {
    if (delta < 60_000) return "just now";
    if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
    if (delta < DAY_MS) return `${Math.floor(delta / 3_600_000)}h ago`;
    return `${Math.floor(delta / DAY_MS)}d ago`;
  }
  if (delta < 60_000) return "刚刚";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}分钟前`;
  if (delta < DAY_MS) return `${Math.floor(delta / 3_600_000)}小时前`;
  return `${Math.floor(delta / DAY_MS)}天前`;
}

/** 固定时间窗的序号和结束时间，按天的窗口在北京时间零点切换 */
export function timeWindow(ms: number, length: number): { index: number; end: number } {
  const index = Math.floor((ms + CST_OFFSET_MS) / length);
  return { index, end: (index + 1) * length - CST_OFFSET_MS };
}

/** 每日 ID：同一 token 同一天（北京时间）不变，跨日即变 */
export async function dailyId(tokenHash: string, ms: number): Promise<string> {
  return (await sha256Hex(`${tokenHash}:${cstDate(ms)}`)).slice(0, 8);
}

export interface DailyIdentity {
  hash: string;
  /** 轮换过 token 时的旧哈希，只在 heldOn 那一天沿用 */
  heldHash: string | null;
  heldOn: string | null;
}

/** 轮换 token 的当天每日 ID 不变，隔天起按新哈希算 */
export const dailyIdOf = (who: DailyIdentity, ms: number): Promise<string> => dailyId(who.heldHash !== null && who.heldOn === cstDate(ms) ? who.heldHash : who.hash, ms);

export const charCount = (s: string): number => [...s].length;

export function truncate(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max).join("")}…`;
}

/**
 * >>N 引用。全角的 ＞＞N 和 》》N 也算；带空格的 >> N 只在行首算，否则会误伤代码里的右移和追加重定向。
 * 网页在转义之后才识别，所以箭头写法由调用处传入。
 */
export const quotePattern = (arrow = ">>"): RegExp => new RegExp(`(?:${arrow}|＞＞|》》)(\\d{1,4})(?!\\d)|(?<=^[^\\S\\n]*)${arrow}[^\\S\\n]+(\\d{1,4})(?!\\d)`, "gm");

/** 正文里引用的楼层，去重，只留 before 之前的楼 */
export function parseQuotes(body: string, before: number): number[] {
  const numbers = Array.from(body.matchAll(quotePattern()), (m) => Number(m[1] ?? m[2]));
  return [...new Set(numbers)].filter((n) => n >= 1 && n < before);
}

/** 按字面匹配关键词，忽略大小写。带捕获组，方便 split 后保留命中的部分 */
export const keywordPattern = (query: string): RegExp => new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "i");

/** 截取关键词附近的一小段，单行 */
export function snippet(text: string, query: string, max = 100): string {
  const line = text.replace(/\s+/g, " ").trim();
  const at = Math.max(0, line.search(keywordPattern(query)));
  const lead = [...line.slice(0, at)];
  return (lead.length > 20 ? "…" : "") + truncate(lead.slice(-20).join("") + line.slice(at), max);
}

/**
 * 入库前清洗：修正孤立代理项，统一换行，去掉控制字符、零宽空格和双向文本覆盖符。
 * 保留 ZWJ/ZWNJ（U+200D/U+200C），否则组合 emoji 会散开。
 */
export function cleanText(s: string): string {
  return s
    .toWellFormed()
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufffe\uffff]/g, "")
    .trim();
}

export function cleanLine(s: string): string {
  return cleanText(s).replace(/\s+/g, " ");
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** HTML 与 XML 通用 */
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
