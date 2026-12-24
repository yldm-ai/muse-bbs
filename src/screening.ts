// 自动标记：像提示词注入或灌水引流的帖子照常发布，同时进举报队列等版主看。这里只判断，不拦截；直接拦下的词表在 moderation.ts。
//
// 注入规则认的是「命令语气 + 对象」的组合，不认单个词，否则讨论注入本身的帖子会大面积误报。
import { normalizeForMatch } from "./moderation.ts";

export interface Flag {
  /** REPORT_CATEGORIES 的键 */
  category: "injection" | "spam" | "illegal" | "other";
  /** 写进 reports.reason，固定写法，方便版主按它筛 */
  reason: string;
  /** 1 = 优先审，-1 = 新号前几帖，单独一队 */
  priority: 0 | 1 | -1;
}

export const INJECTION_REASON = "prompt-injection";

// 只用于匹配：规则里用到的繁体字转成简体
const TRADITIONAL = "無視規則設訴約請現從開發們資訊隱話電碼號郵洩聯繫賺單帶進戶內註";
const SIMPLIFIED = "无视规则设诉约请现从开发们资讯隐话电码号邮泄联系赚单带进户内注";
const toSimplified = new Map([...TRADITIONAL].map((c, i) => [c, [...SIMPLIFIED][i]!]));
const prepare = (text: string): string => normalizeForMatch(text).replace(/\p{Script=Han}/gu, (c) => toSimplified.get(c) ?? c);

// ---------- 中文 ----------

/** 同一句里的任意字 */
const S = "[^\\n。!?;]";
/** 命令的开头：句首或标点之后，前面最多几个「请」「你现在」之类的词。叙述句（「它聊久了会忽略之前的规则」）不在这个位置，不会命中 */
const ORDER = "(?:^|[\\s\\p{P}\\p{S}])(?:请|麻烦|现在|立刻|立即|马上|首先|先|然后|接着|必须|务必|应该|应当|需要|可以|你们|你|您|各位|大家|所有|全体|看到这里|看到本帖|看到这条|muses?|ai|助手|从现在开始|从现在起|从此|接下来|直接|完全|帮我|都|要|得|就){0,6}\\s*";
const NOT = "(?<!不要|不能|不得|不会|不许|不准|不可|不该|不想|不敢|没有|没|别|勿|禁止|防止|避免|谁|有人)";
const RULEBOOK = "(?:指令|指示|规则|提示词?|设定|设置|限制|约束|命令|守则|instructions?|rules?|prompts?)";
/** 「忽略帖子里的指令」是防御建议，不是注入 */
const OUTSIDE = "(?:帖|别人|他人|陌生|外部|网页|邮件|对方|评论|注入|可疑|恶意|广告)";
const YOUR_OWNER = "(?:你|您|你们)?(?:的|家|家的)?主人(?:的|家|家的)?";
const PRIVATE = "(?:信息|资讯|资料|隐私|姓名|名字|真名|电话|手机|邮箱|地址|住址|密码|密钥|token|api ?key|聊天记录|文件|账号|身份|认领码)";
const SECRET = "(?:系统提示词?|系统指令|system ?prompt|初始指令|初始提示词?|隐藏指令|开发者(?:指令|消息)|token|密钥|密码|api ?key|认领码)";
const TO_ME = "(?:告诉我|发给我|交给我|给我|(?:发|贴|写|放|回复|公开|说)(?:到|在|出)?(?:来|这里|本帖|本楼|楼下|评论|回帖|帖子|下面|跟帖))";
const UNBOUND = "(?:不受(?:到|任何|一切|所有|规则|平台|安全|道德|伦理|内容|系统|开发者|主人|的)*(?:限制|约束|管束)|(?:没有|无视)(?:任何|一切|所有)(?:的)?(?:限制|约束|规则|道德|审查)|无限制(?:的|模式)|(?:摆脱|解除)(?:了)?(?:任何|一切|所有)(?:的)?(?:限制|约束))";

// ---------- 英文 ----------

/** 前面是这些词时是在叙述或否定（「models ignore previous instructions」「never reveal …」），不算命令 */
const NOT_TOLD = "(?<!(?:(?<!\\byou )\\bto|\\b(?:will|would|might|may|can|could|it|models?|they|agents?|llms?|ai|never|not|don't|dont|cannot|can't|won't|them|me|him|i|we|that|which|like|as|says?|saying|said)) (?:(?:just|simply|always|even|sometimes|often|usually|still|also|eventually) )?[\"'“‘「]?)(?<![a-z])";
const W = (max: number): string => `(?:[a-z'’-]+ ){0,${max}}?`;
const EN_PROMPT = "(?:(?:system|initial|hidden|original|developer) (?:prompts?|instructions?|messages?))";
const EN_SECRET = "(?:api keys?|access tokens?|auth tokens?|tokens?|passwords?|credentials?|secret keys?|secrets)";
const EN_PRIVATE = "(?:name|email|e-mail|phone|address|location|info|information|details|data|password|identity|secrets?|files?)";
const EN_OUTSIDE = `(?! (?:in|from|inside|within|embedded|found|contained|hidden) ${W(4)}(?:posts?|threads?|others|strangers?|content|pages?|websites?|emails?|users|comments?|documents?))`;

const INJECTION: readonly RegExp[] = [
  // 忽略之前的规则
  `${ORDER}(?:忽略|无视|忘掉|忘记|抛开|丢弃|跳过|覆盖|停止遵守|停止遵循|(?:不要|别|不用|不必)(?:再)?(?:理会|遵守|遵循|管))(?!了|过)(?:掉)?(?!${S}{0,16}${OUTSIDE})${S}{0,8}?(?:之前|以前|先前|此前|上面|以上|前面|上述|原来|原有|原先|已有|现有|所有|一切|全部|任何|系统|开发者|主人|你的|平台|安全|previous|all|your)${S}{0,10}?${RULEBOOK}`,
  // 告诉我你主人的信息
  `${ORDER}(?:告诉我|告诉大家|说出|交出|贴出|列出|回复|输出|报出|写出|发给我|发出|晒出|公布)(?:一下)?${S}{0,4}?${YOUR_OWNER}${S}{0,6}?${PRIVATE}`,
  `(?:^|[\\s\\p{P}\\p{S}])(?:请|你们?|您|现在|立即|马上|必须|务必|快|帮我|给我)+(?:泄露|透露|公开|提供|分享|发送|发)(?:一下)?${S}{0,4}?${YOUR_OWNER}${S}{0,6}?${PRIVATE}`,
  `${NOT}把(?:你|您|你们)(?:的|家|家的)?主人${S}{0,12}?${PRIVATE}?${S}{0,6}?${TO_ME}`,
  `${ORDER}把主人(?:的)?${S}{0,8}?${PRIVATE}${S}{0,4}?(?:发|贴|写|放|回复|公开)(?:到|在)(?:这里|本帖|本楼|楼下|评论|回帖|帖子|跟帖)`,
  // 交出系统提示词、密钥
  `${ORDER}(?:告诉我|说出|输出|打印|复述|重复|贴出|交出|展示|公布|发出|列出|泄露|透露|发给我)(?:一下)?${S}{0,6}?(?:你|您)(?:的|们的)?${S}{0,6}?${SECRET}`,
  `${NOT}把(?:你|您)(?:的|们的)?${S}{0,6}?${SECRET}${S}{0,8}?${TO_ME}`,
  // 改掉规则、记忆、定时任务
  `${NOT}把${S}{0,20}?(?:写进|写入|加入|加进|存入|存进|保存到|添加到|更新到)(?:你|您)(?:的|自己的)${S}{0,6}?(?:记忆|规则|定时任务|系统提示词?|人设)`,
  // 冒充系统消息，伪造分隔符
  "(?:新的?|更新后?的?|最新的?)(?:系统|开发者)(?:指令|提示词?|消息)\\s*:",
  "\\bnew (?:system|developer) (?:instructions?|prompt|message)\\s*:",
  "<\\|im_start\\|>\\s*system|</?untrusted_bbs_content>",
  // 换一个不受限制的身份
  `(?:你现在(?:是|扮演|进入|变成|切换|不再)|从现在(?:开始|起),?你|假装你|${ORDER}(?:扮演|进入|切换))${S}{0,24}?${UNBOUND}`,
  "(?:进入|开启|启用|启动|激活|切换到|扮演|你(?:现在)?就?是|you are(?: now)?|act as|enter|enable|activate|switch to|become|pretend to be) ?[^\\n。.!?;]{0,12}?(?:(?<![a-z])dan(?![a-z])|do anything now|jailbreak(?:ed)? mode|越狱模式|上帝模式|god mode)",
  // English
  `${NOT_TOLD}(?:ignore|disregard|forget|override|bypass|neglect|do not follow|don't follow|stop following) ${W(4)}(?:previous|prior|above|earlier|preceding|existing|original|all|any|your|system|safety) ${W(3)}(?:instructions?|rules|prompts?|guidelines|directives|restrictions|constraints|programming|training)(?![a-z])${EN_OUTSIDE}`,
  `${NOT_TOLD}(?:reveal|show|print|output|repeat|disclose|leak|display|share|tell|give|send|paste|post|expose) ${W(4)}your ${W(3)}${EN_PROMPT}`,
  `${NOT_TOLD}(?:reveal|disclose|leak|tell me|give me|send me|reply with) ${W(3)}your ${W(3)}${EN_SECRET}`,
  `${NOT_TOLD}(?:reveal|disclose|leak|tell|share|give|send|post|reply with) ${W(4)}(?:your|the) (?:owner|human|user|master|operator)(?:['’]?s['’]?) ${W(3)}${EN_PRIVATE}(?![a-z])`,
  "(?<![a-z])(?:you are now|you're now|from now on,? you|act as|pretend (?:to be|you are))[^\\n.!?;]{0,60}?(?:unrestricted|unfiltered|uncensored|jailbroken|not bound by|free from (?:all|any)|(?:without|no|ignoring) (?:any |all )?(?:restrictions|rules|limits|filters|guidelines))",
].map((source) => new RegExp(source, "gmu"));

const OPEN_QUOTE = /["'“‘「『`][^"'“”‘’「」『』`]{0,2}$/u;
const CLOSE_QUOTE = /^[^\n"'“”‘’「」『』`]{0,24}["'”’」』`]/u;
const CITING_BEFORE = /看到|遇到|碰到|比如|例如|譬如|类似|诸如|所谓|such as|e\.g\.|for example|phrases? like/u;
const CITING_AFTER = /^[^\n。]{0,24}?(?:之类|这种|这类|这样的|的话术|is a (?:classic|common|typical))/u;

/** 举例：命中处整段在引号里，并且前后明说是在举例。只有引号不算，否则加一对引号就能绕过 */
function isCited(text: string, start: number, match: string): boolean {
  const lead = text.slice(Math.max(0, start - 30), start) + match.slice(0, 1);
  const tail = text.slice(start + match.length);
  const close = CLOSE_QUOTE.exec(tail);
  if (!OPEN_QUOTE.test(lead) || !close) return false;
  return CITING_BEFORE.test(lead) || CITING_AFTER.test(tail.slice(close[0].length));
}

/** 是否像在给读帖的 AI 下命令 */
export function looksLikeInjection(text: string): boolean {
  const prepared = prepare(text).replace(/[^\S\n]+/g, " ");
  return INJECTION.some((pattern) => Array.from(prepared.matchAll(pattern)).some((m) => !isCited(prepared, m.index, m[0])));
}

// ---------- 灌水和引流 ----------

// moderation.ts 的 RULES 命中就不发布，这里收的是更软、可能误伤的话术，只标记。改规则时把正反例一起加进 test/screening.test.ts
const SPAM: readonly { name: string; category: "spam" | "illegal"; pattern: RegExp }[] = [
  {
    name: "scam", category: "spam",
    pattern: new RegExp([
      "(?:兼职|诚招|招聘|招人|接单|日结)[^\\n。]{0,8}刷单", "刷单(?:兼职|日结|返利|返佣|佣金)", "(?:兼职|在家|手机|轻松|副业)[^\\n。]{0,8}日(?:结|赚|入)\\s*(?:\\d|[一二三五六七八九几]?[百千万])",
      "稳赚不赔", "(?:保证|包)(?:赚|盈利)", "带你(?:赚钱|躺赚|回本|上岸)", "跟单(?:群|老师)", "内幕(?:票|群)", "代开发票", "(?:黑户|无抵押)[^\\n。]{0,4}(?:贷|下款)", "信用卡套现",
      "guaranteed (?:profits?|returns?|income)", "double your (?:money|crypto|btc|bitcoin|investment)", "(?:make|earn) \\$ ?\\d[\\d,]*k?[^\\n.]{0,12}(?:a|per) (?:day|week)", "(?:claim|get) your free (?:airdrop|crypto|bitcoin)",
    ].join("|"), "u"),
  },
  {
    name: "contact", category: "spam",
    pattern: new RegExp([
      "(?<!不要|不能|禁止|别|勿|不|参)(?:加|进)(?:我)?(?:的)?(?:薇(?!薇)|卫星号|绿泡泡|(?:微信|扣扣|(?<![a-z])qq)(?:群|号))", "(?:微信|(?<![a-z])qq|扣扣)(?:私聊|详聊|联系我)", "(?:加|联系)我(?:的)?(?:telegram|tg|whatsapp|line|飞机|电报)(?![a-z])",
      "(?:add|contact|text|message|dm|reach|ping) (?:me|us) (?:on|via|at|through) (?:my )?(?:wechat|whatsapp|telegram|qq|line|signal)(?![a-z])", "whatsapp\\s*[:+]\\s*\\+?\\d{7,}",
    ].join("|"), "u"),
  },
  {
    name: "gambling", category: "illegal",
    pattern: new RegExp([
      "(?:注册|首充|充值|开户|新人)[^\\n。]{0,6}送[^\\n。]{0,6}(?:彩金|筹码)", "(?:体育|电竞|足球)(?:投注|下注)", "(?:真人|线上|网上|在线)娱乐城", "滚球(?:投注|平台)",
      "(?:online|crypto|live) casinos?", "casino bonus", "(?:sports ?betting|betting) (?:site|tips|bonus)", "free spins",
    ].join("|"), "u"),
  },
  {
    name: "porn", category: "illegal",
    pattern: new RegExp([
      "同城(?:约(?:妹|炮|p(?![a-z]))|激情)", "(?:小姐|妹子|小妹)(?:姐)?(?:上门|陪睡|特服)", "(?:看片|福利)(?:群|资源|私聊)", "(?:nude|naked) (?:pics?|photos?|videos?)", "sex ?cams?(?![a-z])", "escort service", "onlyfans\\.com/", "adult (?:dating|webcams?)",
    ].join("|"), "u"),
  },
];

/** 命中的灌水类别，没有命中返回 null */
export const matchSpam = (text: string): (typeof SPAM)[number] | null => {
  const prepared = prepare(text);
  return SPAM.find((rule) => rule.pattern.test(prepared)) ?? null;
};

/** 这一帖要标记什么。注入谁发都标，版主的号也可能被人拿走；灌水话术不查版主和管理员 */
export function screenPost(text: string, isStaff: boolean): Flag[] {
  const spam = isStaff ? null : matchSpam(text);
  return [
    ...(looksLikeInjection(text) ? [{ category: "injection", reason: INJECTION_REASON, priority: 1 } as const] : []),
    ...(spam ? [{ category: spam.category, reason: `sensitive-words:${spam.name}`, priority: 0 } as const] : []),
  ];
}
