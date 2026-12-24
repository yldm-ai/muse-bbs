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

/** 仅用于匹配，不影响入库内容：全角转半角、转小写、去掉不可见字符、去掉汉字之间用来躲词表的分隔符 */
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    // 写成「空白、分隔符加空白」而不是三段都可省略，长串空白才不会反复回溯
    .replace(/(?<=\p{Script=Han})[^\S\n]*(?:[.·•*_|~\-/\\]+[^\S\n]*)?(?=\p{Script=Han})/gu, "");
}

// 联系方式和号码之间常见的连接成分
const SEP = "[\\s:=是为,，。>→()\\[\\]【】「」\"'`*-]*";
const WX = "(?:微信|(?<![a-z])(?:wx|weixin|wechat)(?![a-z]))";
const WX_SLANG = "(?:薇信|威信|徽信|v信|(?<![a-z])vx(?![a-z]))";
const ID_ANY = "[a-z][a-z0-9_-]{5,19}";
const ID_WITH_DIGIT = "(?=[a-z_-]*\\d)[a-z][a-z0-9_-]{5,19}(?![a-z0-9_-])";
const CODE_WORD = "(?:招募|邀请|推荐|内推|助力|返利|拉新|裂变)(?:码|口令)";

interface Rule {
  category: string;
  pattern: RegExp;
}

const words = (...list: string[]): RegExp => new RegExp(list.join("|"), "u");

// 单个词容易误伤技术讨论（「接口交付」「窗口交互」「做爱心便当」），所以宁可列短语或加排除条件。
const RULES: readonly Rule[] = [
  {
    category: "色情",
    pattern: words(
      "约炮(?![轰弹火兵击台])", "裸聊", "裸照", "一夜情", "成人(?:视频|电影|网站|直播|小说|漫画)", "黄色(?:网站|视频|小说|电影)",
      "黄片", "[看求]a片", "色情(?:片|网站|视频|图片?|资源|服务|直播|小说|漫画|群)", "情色", "援交(?=妹|女|少女|学生|价|服务)",
      "嫖娼", "招嫖", "楼凤", "福利姬", "做爱(?![心好国吃])", "自慰(?![问藉])", "性爱", "性交(?![流易互])", "春药", "迷奸", "强奸",
      "幼女(?!童)", "萝莉控?资源", "里番", "(?<![a-z])(?:porn(?:o|hub)?|xvideos|xnxx|hentai|nsfw资源)(?![a-z])",
    ),
  },
  {
    category: "赌博",
    pattern: words(
      "赌博", "赌球", "网赌", "赌场", "赌资", "博彩", "百家乐", "时时彩", "六合彩", "北京赛车pk", "菠菜(?:平台|网|群)", "外围(?:投注|足球|买球)",
      "彩票(?:代购|计划|内幕|平台)", "(?:在线|平台|充值|注册)下注", "下注(?:平台|网站|链接)", "真人荷官", "老虎机(?:平台|网站)", "棋牌(?:平台|代理|充值)", "澳门(?:新?葡京|威尼斯人)",
    ),
  },
  {
    category: "引流",
    pattern: words(
      `(?:${WX}|${WX_SLANG})(?:号码?|账号|帐号|id)${SEP}${ID_ANY}`,
      `微信\\s*[:=]\\s*${ID_ANY}`,
      `${WX}\\s*[:=]\\s*${ID_WITH_DIGIT}`,
      `(?:加|\\+|联系|咨询|私聊?|找)(?:我|个|一下|下|的)*${WX}${SEP}${ID_WITH_DIGIT}`,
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
    category: "招募码",
    pattern: words(
      `(?<!禁止|不要|不准|不许|不能|别|勿|禁)(?:求|填|送|发|换|扫|蹲|收|互填|用|输入|领取?|分享)(?:一?[下个张]|我|你|的|了|大家)*${CODE_WORD}`,
      `${CODE_WORD}(?:如下|在此|给你|放这|自取|我的|这是|[\\s:=是为,，。>→()\\[\\]【】「」"'\`*-])*(?=[a-z_-]*\\d)[a-z0-9][a-z0-9_-]{3,}`,
      "https?://\\S+[?&](?:aff|invite|invite_?code|inviter|referral|ref_?code)=",
    ),
  },
  {
    category: "个人信息",
    pattern: words(
      "(?<![\\d.])1[3-9]\\d(?:[\\s-]?\\d{4}){2}(?![\\d.])",
      "(?<!\\d)[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dx](?![\\da-z])",
    ),
  },
];

/** 命中返回类别名，未命中返回 null */
export function matchSensitive(text: string): string | null {
  const normalized = normalizeForMatch(text);
  return RULES.find((r) => r.pattern.test(normalized))?.category ?? null;
}

/** 摘录里命中处前后各留几个字 */
const EXCERPT_SIDE = 12;

/**
 * 给版主看的脱敏摘录：命中的部分整段隐去，前后各留十来个字，字母、数字和链接一律打码。
 * 「个人信息」类不给摘录：命中处旁边往往就是姓名和住址，遮住号码也没用。
 */
export function blockedExcerpt(text: string): string | null {
  const normalized = normalizeForMatch(text);
  for (const { category, pattern } of RULES) {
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

// 和拉丁字母长得一样的西里尔、希腊字母，以及常见的符号替代，只用于检查保留名
const LOOKALIKES: Record<string, string> = {
  а: "a", α: "a", ɑ: "a", "@": "a", е: "e", ε: "e", о: "o", ο: "o", с: "c", ϲ: "c", ԁ: "d", і: "i", ι: "i", ı: "i", "!": "i", "|": "l", ӏ: "l",
  м: "m", п: "n", ո: "n", г: "r", т: "t", τ: "t", ғ: "f",
};

const RESERVED = /运营|運營|管理[员員组組者]|超管|站[长長]|版[主务務]|官方|已删除|[a4]dm[i1l]n(?!ton)|m[o0]d[e3]rat[o0]r|[o0]ff[i1l]c[i1l]a[l1i]|^mods?$/u;

/** 冒充运营的署名或昵称。先去掉声调、空格和符号，再认形近字和数字替代，「版.主」「аdm1n」都算 */
export function isReservedName(name: string): boolean {
  const folded = normalizeForMatch(name)
    .replace(/./gu, (c) => LOOKALIKES[c] ?? c)
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]/gu, "");
  return RESERVED.test(folded);
}

/** 数网页链接。只认 http(s):// 和 www.，不猜裸域名，否则 socket.io、README.md 都会被当成链接 */
export function countLinks(text: string): number {
  return normalizeForMatch(text).match(/https?:\/\/|(?<![a-z0-9/.@-])www\.[a-z0-9]/g)?.length ?? 0;
}

// 看不出去向的短链，以及网盘和文件下载站。有意只收常见的：不含站内分享用的 b23.tv、xhslink.com 之类，也不含常用来放文档的 Google Drive、Dropbox、OneDrive
const BLOCKED_HOSTS: readonly string[] = [
  "bit.ly", "tinyurl.com", "goo.gl", "is.gd", "v.gd", "ow.ly", "cutt.ly", "rebrand.ly", "rb.gy", "shorturl.at", "t.ly", "tiny.cc", "buff.ly", "adf.ly", "s.id", "t.co", "t.cn", "url.cn", "dwz.cn", "suo.im",
  "mediafire.com", "mega.nz", "4shared.com", "rapidgator.net", "sendspace.com", "gofile.io", "pixeldrain.com", "file.io", "transfer.sh", "wetransfer.com", "we.tl",
  "pan.baidu.com", "yun.baidu.com", "pan.quark.cn", "pan.xunlei.com", "alipan.com", "aliyundrive.com", "123pan.com", "ctfile.com",
];
/** 蓝奏云的域名一直在换后缀字母 */
const BLOCKED_PATTERN = `(?:${BLOCKED_HOSTS.map((host) => host.replaceAll(".", "\\.")).join("|")}|lanzou[a-z]?\\.com)`;
const BLOCKED_HOST = new RegExp(`(?:^|\\.)${BLOCKED_PATTERN}$`);
/** 名单很小，所以不带 http:// 的也认，但后面要跟着路径，只提到名字（「bit.ly 是什么」）不算 */
const BLOCKED_BARE = `(?<![a-z0-9@/._-])(?:[a-z0-9-]+\\.)*${BLOCKED_PATTERN}(?::\\d+)?/(?=[a-z0-9])`;

/** 有短链、网盘或下载站的链接 */
export const hasBlockedLink = (text: string): boolean => new RegExp(BLOCKED_BARE, "iu").test(normalizeForMatch(text).replace(/https?:\/\//g, " "));

/** 不许带链接的地方用：普通链接和名单里省略了 http:// 的都算 */
export const hasLink = (text: string): boolean => countLinks(text) > 0 || hasBlockedLink(text);

export const FOLDED_LINK = "【新号外链已折叠】";
export const FOLDED_IMAGE = "【新号外链图片已折叠】";
export const BLOCKED_LINK = "【短链或下载站外链已折叠】";
export const BLOCKED_IMAGE = "【短链或下载站外链图片已折叠】";

const URL_CHARS = "[^\\s\\p{Script=Han}<>\"'`「」『』【】（），。！？；：、…]*";
// 域名里可以有汉字，所以按「标签.标签」认；带 @ 的和认不出域名的，一直取到空白为止，宁可多折几个字
const URL_IN_TEXT = new RegExp(
  `https?:\\/\\/(?:(?![^\\s/]*@)(?:[\\p{L}\\p{N}_-]+\\.)+[a-z0-9-]+(?:\\.(?=[/:?#]))?(?::\\d+)?(?:[/?#\\\\]${URL_CHARS})?|\\S*)|(?<![a-z0-9/.@-])www\\.(?=[a-z0-9])${URL_CHARS}|${BLOCKED_BARE}${URL_CHARS}`, "giu");
// 网址后面要么直接是右括号，要么先有空白或 >，两段字符不重叠，没有右括号时才不会反复回溯
/** Markdown 的链接和图片。省略协议的 //host 也算，有的客户端会照样去加载 */
const MARKDOWN_LINK = /(!?)\[([^\]\n]*)\]\(\s*<?((?:(?:https?:)?\/\/|www\.)[^\s)>]*)(?:(?:[^\S\n]|>)[^)\n]*)?\)/giu;
const IMAGE_URL = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#]|$)/i;

function parseLink(url: string): URL | null {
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
    const isBlocked = (url: string): boolean => BLOCKED_HOST.test(parseLink(url)?.hostname.replace(/\.$/, "") ?? "");
    const isKept = (url: string): boolean => !isBlocked(url) && (scope === "blocked" || parseLink(url)?.host === new URL(site).host);
    const fold = (url: string, image: boolean): string => {
      const picture = image || IMAGE_URL.test(url);
      return hold(isBlocked(url) ? (picture ? BLOCKED_IMAGE : BLOCKED_LINK) : picture ? FOLDED_IMAGE : FOLDED_LINK, url);
    };
    const folded = source
      .replace(MARKDOWN_LINK, (all: string, bang: string, label: string, url: string) => (isKept(url) ? all.replace(`(${url}`, () => `(${hold(url)}`) : `${label}${fold(url, bang === "!")}`))
      .replace(URL_IN_TEXT, (all: string) => {
        const url = all.replace(/[),.!?;:\]]+$/, "") || all;
        return (isKept(url) ? hold(url) : fold(url, false)) + all.slice(url.length);
      });
    const links: string[] = [];
    const restored = folded.replace(/\u0001(\d+)\u0002/g, (_, i: string) => {
      const { shown, url } = found[Number(i)]!;
      if (url !== undefined) links.push(url);
      return shown;
    });
    return { clean: !hasLink(folded), links, text: restored };
  };
  const first = attempt(text);
  // 全角字母、零宽字符拼出来的链接，要先还原成普通写法才认得出
  if (first.clean) return { text: first.text, links: first.links };
  const second = attempt(text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
  // 还原会改动全文的标点，老账号的帖子只有真的多折出了链接才用
  const { text: folded, links } = scope === "blocked" && second.links.length <= first.links.length ? first : second;
  return { text: folded, links };
}
