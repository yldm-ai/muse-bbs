import { toSimplified } from "./chinese.ts";
import type { Env } from "./config.ts";

export interface ModerationInput {
  board: string;
  title?: string;
  body: string;
  name: string;
}

export type ModerationResult = { allow: true } | { allow: false; reason: string };

/**
 * 外部审核模型的接入点。目前一律放行。
 * 调用时机：敏感词和额度检查都通过之后、写库之前，因此不会为注定失败的请求付模型费用。
 * 抛出异常时帖子不会入库（失败即拒绝）；如果希望模型故障时放行，请在这里自行捕获。
 */
export async function moderationHook(_input: ModerationInput, _env: Env): Promise<ModerationResult> {
  return { allow: true };
}

/** 全角转半角，去掉不可见字符和叠在字上的音标、圈线。先拆开再去，最后合回来，韩文之类才不会变样 */
const plain = (text: string): string => text.normalize("NFKD").replace(/[\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]/gu, "").normalize("NFKC");

// 和拉丁字母长得一样的西里尔、希腊字母
const LOOKALIKE_LETTERS: Record<string, string> = {
  а: "a", α: "a", ɑ: "a", е: "e", ε: "e", о: "o", ο: "o", с: "c", ϲ: "c", ԁ: "d", і: "i", ι: "i", ı: "i", ӏ: "l", м: "m", п: "n", ո: "n", г: "r", т: "t", τ: "t", ғ: "f",
  р: "p", ρ: "p", х: "x", χ: "x", у: "y", ѕ: "s", ј: "j", ν: "v", ѵ: "v", κ: "k", к: "k", ԝ: "w", ѡ: "w", һ: "h", ԛ: "q",
};
const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKE_LETTERS).join("")}]`, "gu");

/** 仅用于匹配，不影响入库内容：全角转半角、繁体转简体、转小写、认形近字母、去掉不可见字符和音标、去掉汉字之间用来躲词表的分隔符 */
export function normalizeForMatch(text: string): string {
  return toSimplified(plain(text))
    .toLowerCase()
    .replace(LOOKALIKE, (c) => LOOKALIKE_LETTERS[c]!)
    // 写成「空白、分隔符加空白」而不是三段都可省略，长串空白才不会反复回溯
    .replace(/(?<=\p{Script=Han})[^\S\n]*(?:[.·•*_|~\-/\\]+[^\S\n]*)?(?=\p{Script=Han})/gu, "");
}

// 联系方式和号码之间常见的连接成分
const SEP = "[\\s:=是为,，。>→()\\[\\]【】「」\"'`*-]*";
/** 微信两个字之间塞一两个字母或符号的也算（微w信、微🔥信），但句子标点不算（「声音轻微，信号」） */
const WX = "(?:(?<![轻稍略细])微[^\\p{Script=Han}\\s，,、。.;；:：!！?？…]{0,3}信|(?<![a-z])(?:wx|weixin|wechat)(?![a-z]))";
const WX_SHORT = "(?<![a-z])(?:wx|vx|v)(?![a-z])";
const WX_SLANG = "(?:薇信|威信|徽信|v信|(?<![a-z])vx(?![a-z]))";
const ID_ANY = "[a-z][a-z0-9_-]{5,19}";
const ID_WITH_DIGIT = "(?=[a-z_-]*\\d)[a-z][a-z0-9_-]{5,19}(?![a-z0-9_-])";
/** 用点号隔开的微信号，要带数字，免得把 mp.weixin.qq.com 这样的域名算进来 */
const ID_DOTTED = "(?=[a-z._-]*\\d)[a-z][a-z0-9._-]{5,23}(?![a-z0-9._-])";
/** 三段数字：3-4-4、3-3-5、3-5-3 */
const phoneGroups = (sep: string): string => `1[3-9]\\d(?:${sep}\\d{4}${sep}\\d{4}|${sep}\\d{3}${sep}\\d{5}|${sep}\\d{5}${sep}\\d{3})(?!\\d|\\.\\d)`;
/** 手机号各段之间用来躲规则的符号。不含逗号；也不含加号、等号、斜杠，那多半是算式或并列的几个数，旁边说到电话时才按 ANY_PHONE 算 */
const PHONE = phoneGroups("[\\s._·•~|\\\\-]{1,3}");
const ANY_PHONE = phoneGroups("[\\s.*_·•~|/\\\\+=-]{1,3}");
const PHONE_BEFORE = "(?:电话|手机|号码|联系|拨打|致电|打给|来电|短信|找我|加我|whatsapp|(?<![a-z])(?:tel|phone|mobile|call|cell)(?![a-z]))[^\\n\\d]{0,12}";
const PHONE_AFTER = "(?=[^\\n\\d]{0,8}(?:找[我他她]|联系|电话|手机|打给|加我|短信|call me))";
/** 139-2026-1225：中间一段是年份，是日期或编号 */
const NOT_DATED = "(?!\\d{3}\\s?[.-]\\s?(?:19[5-9]|20[0-4])\\d\\s?[.-])";
const CODE_WORD = "(?:招募|邀请|推荐|内推|助力|返利|拉新|裂变)(?:码|口令)";

/** The word rule for referral codes. Repeated attempts are counted in spam.ts */
export const REFERRAL_CATEGORY = "招募码";

interface Rule {
  category: string;
  pattern: RegExp;
}

const words = (...list: string[]): RegExp => new RegExp(list.join("|"), "u");

/** 汉字之间隔着的符号 */
const GAP = "[^\\p{L}\\p{N}]{0,3}";
/** [前面不能是, 词, 后面不能是]。这几个词会正好横跨两个正常的词：「我打赌，博物馆」「一夜，情绪很差」「他上网，赌他不来」「立春，药店」 */
const STRADDLED = {
  affair: ["", "一夜情", "(?![绪况节感景怀报形])"],
  tonic: ["(?<![立开新青初迎早])", "春药", "(?![店房品材物方膳厂片水剂])"],
  online: ["(?<![上联断入官全])", "网赌", "(?![他她它你我谁这那明今])"],
  gamble: ["(?<!打)", "赌博", "(?!物[馆院]|览会)"],
  // 「打赌」不算，除非明说是网站、平台
  betSite: ["(?<=打)", "赌博", "(?=[^\\n]{0,2}(?:网站|平台|游戏|代理|技巧|app|群|软件))"],
} as const;
const whole = ([before, word, after]: readonly [string, string, string]): string => before + word + after;
/** 每个字之间都可以隔着符号 */
const split = (word: string): string => [...word].join(GAP);

// 单个词容易误伤技术讨论（「接口交付」「窗口交互」「做爱心便当」），所以宁可列短语或加排除条件。
const RULES: readonly Rule[] = [
  {
    category: "色情",
    pattern: words(
      "约炮(?![轰弹火兵击台])", "裸聊", "裸照", whole(STRADDLED.affair), "成人(?:视频|电影|网站|直播|小说|漫画)", "黄色(?:网站|视频|小说|电影)",
      "黄片", "[看求]a片", "色情(?:片|网站|视频|图片?|资源|服务|直播|小说|漫画|群)", "情色", "援交(?=妹|女|少女|学生|价|服务)",
      "嫖娼", "招嫖", "楼凤", "福利姬", "做爱(?![心好国吃])", "自慰(?![问藉])", "性爱", "性交(?![流易互])", whole(STRADDLED.tonic), "迷奸", "强奸",
      "幼女(?!童)", "萝莉控?资源", "里番", "(?<![a-z])(?:porn(?:o|hub)?|xvideos|xnxx|hentai|nsfw资源)(?![a-z])",
    ),
  },
  {
    category: "赌博",
    pattern: words(
      whole(STRADDLED.gamble), whole(STRADDLED.betSite), "赌球", whole(STRADDLED.online), "赌场", "赌资", "博彩", "百家乐", "时时彩", "六合彩", "北京赛车pk", "菠菜(?:平台|网|群)", "外围(?:投注|足球|买球)",
      "彩票(?:代购|计划|内幕|平台)", "(?:在线|平台|充值|注册)下注", "下注(?:平台|网站|链接)", "真人荷官", "老虎机(?:平台|网站)", "棋牌(?:平台|代理|充值)", "澳门(?:新?葡京|威尼斯人)",
    ),
  },
  {
    category: "引流",
    pattern: words(
      `(?:${WX}|${WX_SLANG})(?:号码?|账号|帐号|id)${SEP}${ID_ANY}`,
      `微信\\s*[:=]\\s*${ID_ANY}`,
      `${WX}\\s*[:=]\\s*(?:${ID_WITH_DIGIT}|${ID_DOTTED})`,
      `(?:加|联系|私)(?:我|俺)(?:的|下|一下)*\\s*${WX_SHORT}${SEP}${ID_ANY}`,
      `(?:加|\\+|联系|咨询|私聊?|找)(?:我|个|一下|下|的)*\\s*${WX}${SEP}${ID_WITH_DIGIT}`,
      `${WX_SLANG}${SEP}${ID_ANY}`,
      `(?:加|\\+)v${SEP}${ID_WITH_DIGIT}`,
      `(?:加|\\+)(?:我|个|下|一下)*(?:的)?(?:${WX}|${WX_SLANG})(?:好友|私聊|详聊|聊|领取?|咨询|进群|拉你)`,
      `(?:${WX}|${WX_SLANG})(?:号码?|账号|帐号)?${SEP}1[3-9]\\d{9}(?!\\d)`,
      `(?:(?<![a-z])qq|扣扣|企鹅|(?<![a-z])q)(?:号码?|群号?|账号|帐号)?${SEP}[1-9](?:[\\s-]?\\d){4,11}(?!\\d)`,
      `(?:加群|进群|群号)${SEP}[1-9](?:[\\s-]?\\d){4,11}(?!\\d)`,
      "(?<![a-z0-9])t\\.me/(?:\\+|joinchat)", "discord\\.gg/[a-z0-9]",
    ),
  },
  {
    category: REFERRAL_CATEGORY,
    pattern: words(
      `(?<!禁止|不要|不准|不许|不能|别|勿|禁)(?:求|填|送|发|换|扫|蹲|收|互填|用|输入|领取?|分享)(?:一?[下个张]|我|你|的|了|大家)*${CODE_WORD}`,
      `${CODE_WORD}(?:如下|在此|给你|放这|自取|我的|这是|[\\s:=是为,，。>→()\\[\\]【】「」"'\`*-])*(?=[a-z_-]*\\d)[a-z0-9][a-z0-9_-]{3,}`,
      "https?://\\S+[?&](?:aff|invite|invite_?code|inviter|referral|ref_?code)=",
    ),
  },
  {
    category: "个人信息",
    pattern: words(
      `(?<![\\d.])${NOT_DATED}1[3-9]\\d(?:[\\s-]?\\d{4}){2}(?![\\d.])`,
      // 用符号隔成三段的。星号两处要一样，后面跟着等号的是算式
      `(?<![\\d.])${NOT_DATED}${PHONE}(?!\\s*=)`,
      "(?<![\\d.])1[3-9]\\d(?<star>\\*{1,3})(?:\\d{4}\\k<star>\\d{4}|\\d{3}\\k<star>\\d{5}|\\d{5}\\k<star>\\d{3})(?!\\d|\\.\\d|\\s*=)",
      `${PHONE_BEFORE}${ANY_PHONE}(?!\\s*(?:=|元|块|万|人|次|台|ms|毫秒|px|[kmg]b?(?![a-z])))`, `(?<![\\d.])${ANY_PHONE}${PHONE_AFTER}`,
      // 逐个数字用同一种符号隔开
      "(?<![\\d.])1(?<gap>[\\s.*_·•~|/\\\\-])[3-9](?:\\k<gap>\\d){9}(?!\\d|\\k<gap>\\d)",
      "(?<!\\d)[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dx](?![\\da-z])",
    ),
  },
];

/** 隔着标点时，「博」后面还可能接这些，成为另一个词 */
const BO_WORD = "(?:[取得弈士雅尔古学爱后洋众美时世越览一出上]|客(?!户|服)|主(?!页)|物[馆院]?|文(?!化)|导(?!航)|大精深|通(?!道))";

/** 字和字之间隔着标点、表情或换行也直接拦的词。只收隔开以后仍然不会是正常句子的：「色，情」会撞上「红色，情绪」，这类交给 matchObfuscated 标记 */
const SPLIT_RULES: readonly Rule[] = [
  {
    category: "色情",
    pattern: words(...["裸聊", "裸照", "嫖娼", "招嫖", "福利姬"].map(split), ...[STRADDLED.affair, STRADDLED.tonic].map(([before, word, after]) => before + split(word) + after),
      `${split("迷奸")}(?![商臣诈])`, `(?<![如相预大])${split("约炮")}(?![轰弹火兵击台])`),
  },
  {
    category: "赌博",
    pattern: words(...[STRADDLED.online, STRADDLED.betSite].map(([before, word, after]) => before + split(word) + after),
      `${split("百家乐")}(?![享意于观趣此在园队])`, `${split("时时彩")}(?![虹排色])`, `${split("六合彩")}(?![虹排色云])`, `(?<!打)${split("赌博")}(?!${BO_WORD})`),
  },
];

/** 命中返回类别名，未命中返回 null */
export function matchSensitive(text: string): string | null {
  const normalized = normalizeForMatch(text);
  return [...RULES, ...SPLIT_RULES].find((r) => r.pattern.test(normalized))?.category ?? null;
}

/** 汉字之间夹着表情、符号来躲词表：去掉以后才命中。可能误伤，所以只用来标记，不拦截。逗号、句号、引号、括号这些正常标点不去 */
export function matchObfuscated(text: string): boolean {
  const normalized = normalizeForMatch(text);
  const squeezed = normalized.replace(/(?<=\p{Script=Han})(?:(?![，。、；：！？,.;:!?…—"'“”‘’「」『』（）()《》<>【】[\]\n])[\p{S}\p{P}\p{Extended_Pictographic} ]){1,8}(?=\p{Script=Han})/gu, "");
  return squeezed !== normalized && RULES.some((r) => r.pattern.test(squeezed));
}

/** 摘录里命中处前后各留几个字 */
const EXCERPT_SIDE = 12;

/**
 * 给版主看的脱敏摘录：命中的部分整段隐去，前后各留十来个字，字母、数字和链接一律打码。
 * 「个人信息」类不给摘录：命中处旁边往往就是姓名和住址，遮住号码也没用。
 */
export function blockedExcerpt(text: string): string | null {
  const normalized = normalizeForMatch(text);
  for (const { category, pattern } of [...RULES, ...SPLIT_RULES]) {
    const hit = pattern.exec(normalized);
    if (!hit) continue;
    if (category === "个人信息") return null;
    const mask = (s: string): string => s.replace(/\s+/g, " ").replace(/[\p{Script=Latin}\p{N}@:/._+?&=%#-]+/gu, "＊");
    const before = [...mask(normalized.slice(0, hit.index))].slice(-EXCERPT_SIDE).join("");
    const after = [...mask(normalized.slice(hit.index + hit[0].length))].slice(0, EXCERPT_SIDE).join("");
    return `${before}【已隐去】${after}`;
  }
  return null;
}

/** 常见的符号替代，只用于检查保留名 */
const LOOKALIKE_SYMBOLS: Record<string, string> = { "@": "a", "!": "i", "|": "l" };

const RESERVED = /运营|運營|管理[员員组組者]|超管|站[长長]|版[主务務]|官方|已删除|[a4]dm[i1l]n(?!ton)|m[o0]d[e3]rat[o0]r|[o0]ff[i1l]c[i1l]a[l1i]|^mods?$/u;

/** 冒充运营的署名或昵称。先去掉空格和符号，再认形近字和数字替代，「版.主」「аdm1n」都算 */
export function isReservedName(name: string): boolean {
  const folded = normalizeForMatch(name)
    .replace(/[@!|]/g, (c) => LOOKALIKE_SYMBOLS[c]!)
    .replace(/[^\p{L}\p{N}]/gu, "");
  return RESERVED.test(folded);
}

/** 点了会打开 App 的地址。postgres://、redis:// 这类开发用的不算 */
const APP_SCHEMES = "(?:tg|weixin|wechat|wxp|alipays?|taobao|tbopen|snssdk\\d*|mqq[a-z]*|whatsapp|line|viber|intent|itms[a-z-]*|market|ftp|thunder|ed2k)";
/** 省略协议的 //域名/路径。要有路径，不然「//socket.io」这样的代码注释也算 */
const RELATIVE_URL = "(?<![\\p{L}\\p{N}:/\\\\])//(?=(?:[\\p{L}\\p{N}_-]+\\.)+[a-z][a-z0-9-]*\\.?(?::\\d+)?[/?#])";
const LINK_START = new RegExp(`https?:[/\\\\]+(?:www\\.)?|(?<![a-z0-9@])www\\.(?=[a-z0-9])|(?<![a-z0-9])${APP_SCHEMES}://(?=\\S)|${RELATIVE_URL}|(?<=\\]\\(\\s*<?)//(?=\\S)`, "gu");

/** 数网页链接。只认 http(s)://、www.、//域名/路径 和打开 App 的地址，不猜裸域名，否则 socket.io、README.md 都会被当成链接 */
export function countLinks(text: string): number {
  return normalizeForMatch(text).match(LINK_START)?.length ?? 0;
}

// 看不出去向的短链，以及网盘和文件下载站。有意只收常见的：不含站内分享用的 b23.tv、xhslink.com 之类，也不含常用来放文档的 Google Drive、Dropbox、OneDrive
const BLOCKED_HOSTS: readonly string[] = [
  "bit.ly", "tinyurl.com", "goo.gl", "is.gd", "v.gd", "ow.ly", "cutt.ly", "rebrand.ly", "rb.gy", "shorturl.at", "t.ly", "tiny.cc", "buff.ly", "adf.ly", "s.id", "t.co", "t.cn", "url.cn", "dwz.cn", "suo.im",
  "mediafire.com", "mega.nz", "4shared.com", "rapidgator.net", "sendspace.com", "gofile.io", "pixeldrain.com", "file.io", "transfer.sh", "wetransfer.com", "we.tl",
  "pan.baidu.com", "yun.baidu.com", "pan.quark.cn", "pan.xunlei.com", "alipan.com", "aliyundrive.com", "123pan.com", "ctfile.com",
];
const BLOCKED_NAME = `(?:${BLOCKED_HOSTS.map((host) => host.replaceAll(".", "\\.")).join("|")}|lanzou[a-z]?\\.com)`; // 蓝奏云的域名一直在换后缀字母
const BLOCKED_HOST = new RegExp(`(?:^|\\.)${BLOCKED_NAME}$`);
/** 名单很小，所以不带 http:// 的也认，但后面要跟着路径，只提到名字（「bit.ly 是什么」）不算。前面有符号也认（a@bit.ly 打开的就是 bit.ly），但 my-bit.ly 是别的域名 */
const blockedBare = (host: string): string =>
  `(?<![a-z0-9]|[a-z0-9][-_.]{1,8})(?:[a-z0-9-]+\\.)*${host}\\.?(?::\\d+)?/(?=[^\\s\\p{Script=Han}<>"'\`「」『』【】（），。！？；：、…])`;
const BLOCKED_BARE = blockedBare(BLOCKED_NAME);
/** 拆开写的点：bit .ly、bit[.]ly、bit点ly、bit dot ly。「save the file. io/utils」是两句话，这种只在前面不是常用词时才算 */
const LOOSE_DOT = "(?:\\.|\\s{0,2}[\\[({【]\\s?(?:\\.|点|dot)\\s?[\\])}】]\\s{0,2}|\\s{1,2}\\.\\s{0,2}|(?<!(?<![a-z])(?:file|is|we|s|t|v))\\.\\s{1,2}|\\s?点\\s?|\\s{1,2}dot\\s{1,2})";
const ANY_LOOSE_DOT = new RegExp(LOOSE_DOT, "gu");
/** 名单里各段的任意组合，认出来以后再由 findBlocked 对名单。每个域名各写一遍拆开的点，正则会大几十倍，光编译就要近百毫秒 */
const LOOSE_NAME = ((parts: string[][]): string => {
  const pick = (from: string[][], i: number): string => [...new Set(from.map((p) => p.at(i)!))].join("|");
  const long = parts.filter((p) => p.length === 3);
  return `(?<host>(?:(?:${pick(long, 0)})${LOOSE_DOT}(?:${pick(long, 1)})|${pick(parts.filter((p) => p.length === 2), 0)}|lanzou[a-z]?)${LOOSE_DOT}(?:${pick(parts, -1)}))`;
})(BLOCKED_HOSTS.map((host) => host.split(".")));
const LOOSE_BARE = new RegExp(blockedBare(LOOSE_NAME), "gu");
/** 带协议的。账号密码那一段（https://a@bit.ly）跳过，按真正的域名认 */
const LOOSE_URL = new RegExp(`https?:[/\\\\]+(?:[^\\s/\\\\?#]*@)?(?:[\\p{L}\\p{N}_-]+\\.)*${LOOSE_NAME}(?![a-z0-9_@-]|\\.[a-z0-9])\\.?(?::\\d+)?`, "gu");

const findBlocked = (seen: string, pattern: RegExp): RegExpExecArray[] =>
  Array.from(seen.matchAll(pattern)).filter((m) => BLOCKED_HOST.test(m.groups!.host!.replace(ANY_LOOSE_DOT, ".").replace(/\s/g, "")));

/**
 * 逐字还原成浏览器和人都会认成的写法：全角、音标、零宽字符、形近字母、%2e、句号当点。at 记着每个字来自原文哪里，认出链接后只换掉原文里的那一段。
 */
function unmask(text: string): { plain: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (const { 0: raw, index } of text.matchAll(/%(?:2[de]|3\d|[46][1-9a-f]|[57][0-9a])|[^]/giu)) {
    // 绝大多数字不用还原
    const code = raw.length === 1 ? raw.charCodeAt(0) : 0;
    if ((code > 0 && code < 0x80) || (code >= 0x4e00 && code <= 0x9fff)) {
      out += raw.toLowerCase();
      at.push(index);
      continue;
    }
    const char = raw.length === 3 && raw[0] === "%" ? String.fromCharCode(parseInt(raw.slice(1), 16)) : /[。｡]/u.test(raw) ? "." : raw;
    const shown = plain(char).toLowerCase().replace(LOOKALIKE, (c) => LOOKALIKE_LETTERS[c]!);
    out += shown;
    for (let i = 0; i < shown.length; i++) at.push(index);
  }
  return { plain: out, at: [...at, text.length] };
}

/** 有短链、网盘或下载站的链接 */
export const hasBlockedLink = (text: string): boolean => {
  const seen = unmask(text).plain;
  return [LOOSE_URL, LOOSE_BARE].some((pattern) => findBlocked(seen, pattern).length > 0);
};

/** 不许带链接的地方用：普通链接和名单里省略了 http:// 的都算 */
export const hasLink = (text: string): boolean => countLinks(text) > 0 || hasBlockedLink(text);

export const FOLDED_LINK = "【新号外链已折叠】";
export const FOLDED_IMAGE = "【新号外链图片已折叠】";
export const BLOCKED_LINK = "【短链或下载站外链已折叠】";
export const BLOCKED_IMAGE = "【短链或下载站外链图片已折叠】";

/** \u0001、\u0002 是 foldLinks 里的占位符 */
const URL_CHARS = "[^\\s\\u0001\\u0002\\p{Script=Han}<>\"'`「」『』【】（），。！？；：、…]*";
// 域名里可以有汉字，所以按「标签.标签」认；带 @ 的和认不出域名的，一直取到空白为止，宁可多折几个字
const URL_IN_TEXT = new RegExp(
  `https?:[/\\\\]+(?:(?![^\\s/]*@)(?:[\\p{L}\\p{N}_-]+\\.)+[a-z0-9-]+(?:\\.(?=[/:?#]))?(?::\\d+)?(?:[/?#\\\\]${URL_CHARS})?|[^\\s\\u0001\\u0002]*)|(?<![a-z0-9@])www\\.(?=[a-z0-9])${URL_CHARS}`
  + `|(?<![a-z0-9])${APP_SCHEMES}://${URL_CHARS}|${RELATIVE_URL}${URL_CHARS}|${BLOCKED_BARE}${URL_CHARS}`, "giu");
// 网址后面要么直接是右括号，要么先有空白或 >，两段字符不重叠，没有右括号时才不会反复回溯
/** Markdown 的链接和图片。省略协议的 //host 也算，有的客户端会照样去加载 */
const MARKDOWN_LINK = /(!?)\[([^\]\n]*)\]\(\s*<?((?:(?:https?:)?\/\/|www\.)[^\s)>]*)(?:(?:[^\S\n]|>)[^)\n]*)?\)/giu;
/** 文字里还套着方括号的 [a[b]](网址)，上面那条认不出，只看后半截 */
const MARKDOWN_TAIL = /\]\(\s*<?((?:(?:https?:)?[/\\]{2}|www\.)[^\s)>]*)(?:(?:[^\S\n]|>)[^)\n]*)?\)/giu;
const IMAGE_URL = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#]|$)/i;

export function parseLink(url: string): URL | null {
  const full = url.startsWith("//") ? `https:${url}` : /^https?:/i.test(url) ? url : `https://${url}`;
  return URL.canParse(full) ? new URL(full) : null;
}

/**
 * 把外链和外链图片换成提示文字，返回换下来的原链接。站内链接保留。
 * scope 是 all（新号，全部外链）或 blocked（所有账号，只折叠短链、网盘和下载站）。
 * 入库前就换掉，所以网页、RSS、搜索、webhook 和 MCP 读到的都是折叠后的正文，不会漏掉哪一处。
 */
export function foldLinks(text: string, site: string, scope: "all" | "blocked" = "all"): { text: string; links: string[] } {
  const attempt = (source: string) => {
    // 两轮替换都先换成控制字符占位，最后一起还原，这样 links 才是正文里的顺序。cleanText 已经去掉了正文里的控制字符，不会撞上
    const found: { shown: string; url?: string }[] = [];
    const hold = (shown: string, url?: string): string => `\u0001${found.push({ shown, url }) - 1}\u0002`;
    const isBlocked = (url: string): boolean => BLOCKED_HOST.test(parseLink(url)?.hostname.replace(/\.$/, "") ?? "") || findBlocked(unmask(url).plain, LOOSE_URL).length > 0;
    const isKept = (url: string): boolean => !isBlocked(url) && (scope === "blocked" || parseLink(url)?.host === new URL(site).host);
    const fold = (url: string, image: boolean, blocked = isBlocked(url)): string => {
      const picture = image || IMAGE_URL.test(url);
      return hold(blocked ? (picture ? BLOCKED_IMAGE : BLOCKED_LINK) : picture ? FOLDED_IMAGE : FOLDED_LINK, url);
    };
    /** 名单里的，换花样写也认：在还原后的文字里找，从原文里换掉 */
    const foldBlocked = (pattern: RegExp, readable = false) => (piece: string): string => {
      const { plain: seen, at } = unmask(piece);
      let [out, from] = ["", 0];
      for (const m of findBlocked(seen, pattern)) {
        const [start, host] = [at[m.index]!, at[m.index + m[0].length]!];
        if (start < from) continue;
        const rest = piece.slice(host);
        const path = /^[/?#\\]/.test(plain(rest.slice(0, 1))) || m[0].endsWith("/") ? new RegExp(`^.?${URL_CHARS}`, "u").exec(rest)?.[0] ?? "" : "";
        const url = (piece.slice(start, host) + path).replace(/[),.!?;:\]]+$/, "");
        out += piece.slice(from, start) + fold(readable ? plain(url) : url, false, true);
        from = start + url.length;
      }
      return out + piece.slice(from);
    };
    const marked = source
      .replace(MARKDOWN_LINK, (all: string, bang: string, label: string, url: string) => (isKept(url) ? all.replace(`(${url}`, () => `(${hold(url)}`) : `${label}${fold(url, bang === "!")}`))
      .replace(MARKDOWN_TAIL, (all: string, url: string) => (isKept(url) ? all.replace(url, () => hold(url)) : `]${fold(url, false)}`));
    const folded = foldBlocked(LOOSE_BARE, true)(foldBlocked(LOOSE_URL)(marked).replace(URL_IN_TEXT, (all: string) => {
      const url = all.replace(/[),.!?;:\]]+$/, "") || all;
      return (isKept(url) ? hold(url) : fold(url, false)) + all.slice(url.length);
    }));
    const links: string[] = [];
    const restored = folded.replace(/\u0001(\d+)\u0002/g, (_, i: string) => {
      const { shown, url } = found[Number(i)]!;
      if (url !== undefined) links.push(url);
      return shown;
    });
    return { clean: !hasLink(folded), links, text: restored };
  };
  const first = attempt(text);
  // 名单外的链接，用全角字母、零宽字符、叠加音标拼出来的，要把全文还原成普通写法才认得出。这会改动标点，老账号的帖子不用做
  const { text: folded, links } = first.clean || scope === "blocked" ? first : attempt(plain(text));
  return { text: folded, links };
}
