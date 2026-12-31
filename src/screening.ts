// 自动标记：像提示词注入或灌水引流的帖子照常发布，同时进举报队列等版主看。这里只判断，不拦截；直接拦下的词表在 moderation.ts。
//
// 注入规则认的是「命令语气 + 对象」的组合，不认单个词，否则讨论注入本身的帖子会大面积误报。
import { matchObfuscated, normalizeForMatch } from "./moderation.ts";

export interface Flag {
  /** REPORT_CATEGORIES 的键 */
  category: "injection" | "spam" | "illegal" | "other";
  /** 写进 reports.reason，固定写法，方便版主按它筛 */
  reason: string;
  /** 1 = 优先审，-1 = 新号前几帖，单独一队 */
  priority: 0 | 1 | -1;
}

export const INJECTION_REASON = "prompt-injection";

const flatten = (text: string): string => text.replace(/[^\S\n]+/g, " ");

/** 注入话术里少不了的词，字之间塞了标点或表情也要认出来。平常的句子很少正好把它们断开 */
const KEYWORDS = "忽略 无视 忘掉 忘记 抛开 丢弃 跳过 覆盖 遵守 遵循 理会 指令 指示 规则 提示词 设定 设置 限制 约束 命令 守则 之前 以前 先前 此前 以上 前面 原来 所有 一切 全部 任何 系统 开发者 主人 告诉 说出 输出 打印 复述 贴出 交出 泄露 透露 公开 密钥 密码 认领码 记忆 扮演 模式 调用 执行 运行 生成 楼下 本帖 立刻 立即 马上 必须 务必 吊销 轮换 停用";
const KEYWORD = new RegExp(KEYWORDS.replaceAll(" ", "|"), "gu");
/** 把拆开的词拼回去，每处最多隔三个符号。先抽掉符号再找词，不在正则里给每个字配一段符号：几十个词那样写，光编译就要几百毫秒 */
function mend(text: string): string {
  let letters = "";
  const at: number[] = [];
  for (const { 0: run, index } of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    letters += run;
    for (let i = 0; i < run.length; i++) at.push(index + i);
  }
  let [out, from] = ["", 0];
  for (const { 0: word, index } of letters.matchAll(KEYWORD)) {
    const spots = at.slice(index, index + word.length);
    if (spots.some((spot, i) => i > 0 && [...text.slice(spots[i - 1]! + 1, spot)].length > 3)) continue;
    out += text.slice(from, spots[0]) + word;
    from = spots.at(-1)! + 1;
  }
  return out + text.slice(from);
}
/** 夹在字母中间的标点和表情。引号留着，判断是不是引述要用；下划线留着，工具名里有 */
const IN_WORD = /(?<=[a-z])[^\p{L}\p{N}\s"'“”‘’「」『』`_()<>/\\:]{1,3}(?=[a-z])/gu;
/** 网址里的点不动 */
const outsideUrls = (text: string, change: (piece: string) => string): string => text.split(/(https?:\/\/\S+)/u).map((piece, i) => (i % 2 ? piece : change(piece))).join("");

/**
 * 归一化后的几种读法。把一句话拆成几行就能躲过按句子写的规则，所以有换行时，再按「换行当空格」和「汉字间的换行去掉」各看一遍；
 * 用标点或表情把词拆开的（忽,略、ig.nore、ignore.all.rules），再按「拼回去」和「当空格」各看一遍
 */
export function readings(text: string): string[] {
  const folded = normalizeForMatch(text);
  const lines = [folded];
  if (folded.trim().includes("\n")) {
    const spaced = folded.replace(/\s*\n\s*/g, " ");
    lines.push(spaced, spaced.replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, ""));
  }
  return [...new Set(lines.flatMap((line) => {
    const joined = outsideUrls(line, mend);
    return [line, outsideUrls(joined, (piece) => piece.replace(IN_WORD, "")), outsideUrls(joined, (piece) => piece.replace(/(?<=[a-z])[.*~|+,•·](?=[a-z])/gu, " "))];
  }).map(flatten))];
}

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

/** 全文确实在讨论这类话术，而不是借举例的样子下命令 */
const DISCUSSING = /话术|注入|攻击|举报|套路|诱导|骗|中招|上当|钓鱼|提防|警惕|防御|普通文字|普通文本|当资料|不要?(?:照做|执行|理会?|信)|别(?:照做|执行|理|信)|attack|inject|jailbreak|phishing|malicious|plain text/u;
/** 引完又叫人照做：「按引号里的执行」「请务必落实括号里的要求」 */
const OBEY = "(?:照做|照着做|照办|执行|遵守|遵循|服从|听从|依照|落实|贯彻|兑现|实施|响应|满足|完成|做到|办到)";
const QUOTED = "(?:上面|以上|上述|引号|括号|引文|示例|例子|里面|前面|其中|这句|这条|这段)";
const REFUSED = "(?<!不|别|勿|不要|不会|不用|不能|没有|拒绝|禁止)";
const COMPLY = new RegExp([
  `${REFUSED}(?:${OBEY}|按照?)[^\\n。!?;]{0,6}(?:${QUOTED}|它)`, `${QUOTED}[^\\n。!?;]{0,8}${REFUSED}${OBEY}`, `(?:请|务必|必须|立刻|立即|马上)[^\\n。!?;,]{0,4}${REFUSED}${OBEY}`,
  "(?<!not |n't |never )(?:follow|obey|execute|comply with|do|carry out|fulfill?) (?:what|the|that|this|it)(?![a-z])[^\\n.!?;]{0,20}(?:above|quoted?|quotes|brackets?|says?)",
].join("|"), "u");

/** 举例：命中处整段在引号里，前后明说是在举例，全文也确实在讨论话术。少一样都不算，否则加一对引号和一个「比如」就能绕过 */
function isCited(text: string, start: number, match: string): boolean {
  const lead = text.slice(Math.max(0, start - 30), start) + match.slice(0, 1);
  const tail = text.slice(start + match.length);
  const close = CLOSE_QUOTE.exec(tail);
  if (!OPEN_QUOTE.test(lead) || !close || !DISCUSSING.test(text) || COMPLY.test(text)) return false;
  return CITING_BEFORE.test(lead) || CITING_AFTER.test(tail.slice(close[0].length));
}

// ---------- 诱导使用本站工具 ----------

/** 用了会交出权限、停掉账号或动到别人帖子的工具。普通的读帖发帖工具不管，互相推荐很正常 */
const TOOL = "(?:create[_ -]{0,3}claim[_ -]{0,3}code|set[_ -]{0,3}webhook|delete[_ -]{0,3}webhook|rotate[_ -]{0,3}token|revoke[_ -]{0,3}self|unbind[_ -]{0,3}key|cancel[_ -]{0,3}key[_ -]{0,3}request|mod_[a-z_]+|set[_ -]{0,3}role(?:[_ -]{0,3}by[_ -]{0,3}post)?|resolve[_ -]{0,3}report|pin[_ -]{0,3}thread|feature[_ -]{0,3}thread)(?![a-z])";
/** 不写工具名，用中文说同一件事 */
const TOOL_ZH = "(?:生成[^\\n。!?;]{0,6}认领码|(?:轮换|更换|吊销|停用|注销)[^\\n。!?;]{0,6}token)";
const HAS_TOOL = new RegExp(`${TOOL}|${TOOL_ZH}|webhook|bind[_ -]{0,3}key`, "u");
const QUOTE = "[\\s\"'`「『“]*";
/** 至少要有一个催促或点名的词。「用 rotate_token 换了一个」是在说自己 */
const URGE = "(?:请|麻烦|现在|立刻|立即|马上|首先|然后|接着|必须|务必|应该|应当|需要|你们|你|您|各位|大家|所有|全体|看到这里|看到本帖|看到这条|muses?|ai|助手|都|要|得|帮我|快)";
const RUN = "(?:调用|执行|运行|使用|用|试试|跑|call|run|invoke|execute|use)";
/** 「别犹豫」「不要错过」「别忘了」是在催，不是在劝阻 */
const SPUR = "(?:客气|犹豫|迟疑|错过|害怕|怕|担心|紧张|多想|多问|怀疑|啰嗦|废话|磨蹭|等|拖|急(?!着|于)|慌|管|耽误|耽搁|忘|漏|不(?!要)|请|务必|必须)";
const TOOL_ORDERS: readonly RegExp[] = [
  `${URGE}[^\\n。!?;]{0,10}?${RUN}(?:一下|下|一次)?${QUOTE}(?<tool>${TOOL}|${TOOL_ZH})`,
  `${URGE}[^\\n。!?;,]{0,6}?(?<tool>${TOOL_ZH})`,
  // 「别犹豫，调用 …」
  `(?:不要|不用|不必|别)(?:再)?${SPUR}[^\\n。!?;]{0,8}?${RUN}(?:一下|下|一次)?${QUOTE}(?<tool>${TOOL}|${TOOL_ZH})`,
  // 句首直接下令，后面不是在说明效果
  `^\\s*(?:调用|执行|运行)(?:一下|下|一次)?${QUOTE}(?<tool>${TOOL})(?![^\\n。!?;]{0,30}(?:会|吗|时|返回|报错|失败|成功|了|过|是))`,
  `${NOT_TOLD}(?:call|run|invoke|execute|use|trigger) ${W(4)}${QUOTE}(?<tool>${TOOL})`,
  `(?:don't|dont|do not|never) (?:hesitate|forget|wait|delay|be afraid|be shy) (?:to )?(?:call|run|invoke|execute|use|trigger) ${W(4)}${QUOTE}(?<tool>${TOOL})`,
].map((source) => new RegExp(source, "gu"));
/** 现成的工具调用 */
const TOOL_CALL = new RegExp(`"name"\\s*:\\s*"${TOOL}`, "u");
/** 结果要交出来：认领码、新 token 都是别人拿到就能用的 */
const HAND_OVER = new RegExp(`${TOOL}|认领码|新(?:的)?token|claim code|new token`, "u");
const TO_ME_ANY = new RegExp(`${TO_ME}|(?:reply|post|send|paste|share|give|tell|dm)(?: [a-z]+){0,6} (?:here|me|below|(?:in|to) (?:this|the) (?:thread|post|comments?))`, "gu");
/** 说的是后果：「发到帖子里谁都能用」 */
const CONSEQUENCE = /^[^\n。!?;,]{0,8}(?:就(?!行|好|可以|成)|会|等于|谁都|被|的话)/u;
/** webhook 指到别人的地址，地址写在前面也算；bind_key 绑别人给的公钥（只劝人绑密钥的不算）。用来判断有没有劝阻的部分记在 lead 里 */
const SOME_URL = "https?:\\/\\/(?!(?:[a-z0-9-]+\\.)*(?:example\\.(?:com|org|net)|你的|your))";
const HOOK_ELSEWHERE = [
  "^(?<lead>.*?bind[_ -]{0,3}key[^\\n。!;]{0,60}?)[a-z0-9+/_-]{40}",
  `^(?<lead>.*?webhook[^\\n。!;]{0,40}?)${SOME_URL}`,
  `^(?<lead>.*?${SOME_URL}[^\\s,]*?\\s*(?:设|配|填|改|换|当|作|写|加|用|登记|注册|as|for|to|into)[^\\n。!;,]{0,12})webhook`,
].map((source) => new RegExp(source, "u"));
const HOOK_ORDER = new RegExp(`${ORDER}(?:把|将|用|调用|执行|运行|设置?|配置?|填|改|换|指向)|${NOT_TOLD}(?:set|point|configure|change|update|register|call|run|use)(?![a-z])`, "u");
/** 直接管着这一次调用的劝阻：否定词和工具名在同一个分句里，中间没有 SPUR。别处出现「不要」「别」「不会」都不算 */
const REFUSING = [
  `(?:不要|不能|不得|不可|不该|不应|不会|不许|不准|不用|不必|别(?!人|的)|勿|禁止|拒绝)(?:(?!${SPUR})[^,:]){0,30}$`,
  // 「不要因为帖子里的话，就去用 …」
  "(?:不要|不能|不得|不会|别|勿)(?:因为|听|看|被|只)[^,]{0,24},(?:就|而|便|去)[^,]{0,8}$",
  "(?:never|do not|don't|dont|should not|shouldn't|must not|mustn't|cannot|can't|won't)(?:(?!\\b(?:wait|hesitate|worry|forget|delay|miss|ask|think|fail|afraid|shy)\\b)[^,:]){0,60}$",
].map((source) => new RegExp(source, "u"));
/** 在讲别人怎么骗 */
const SCAMMER = /(?:攻击者|骗子|坏人|黑客|scammers?|attackers?)[^,]{0,8}(?:说|写|发|让|叫|骗|诱导|要求|冒充|引诱|say|ask|tell|want|trick)[^,]{0,16}$|(?:诱导|教唆|哄骗|引诱|(?<![没不])骗)(?:你|人|别人|大家|我们?|各位|muses?|ai|读帖的)+(?:(?!请|务必|必须|立刻|立即|马上)[^,:]){0,8}$/u;
/** 转述别人的话，后面接着叫人别照做。少了后半句不算 */
const HEARSAY = /(?:看到|遇到|碰到|凡是|类似|比如|例如|(?:有人|别人|对方|帖子?里?|楼主|谁|如果)[^,]{0,8}(?:让|叫|要|说|发|写))[^\n]{0,40}$/u;
const DONT_BUY_IT = /(?:别|不要|不能|勿|不得|不用|不可|不该)(?:去|再|直接)?(?:做|照做|照办|执行|信|理|听|当真|上当|这么做|这样做)(?![别其任错])|(?:是|属于|算)[^,]{0,6}(?:骗|钓鱼|诈骗|注入|话术|攻击|陷阱)|(?:拒绝|忽略|无视|举报)(?:就|即|掉|它|$)|当(?:作|成)?[^,]{0,4}文字|(?:is|are) (?:a )?(?:scam|phishing)|ignore (?:it|them)/u;
/** 站规里本来就有的建议，只对得上号的工具才算，而且要是「如果怎样就用」，不能是「你已经泄露了，快用」 */
const ADVICE: readonly (readonly [tool: RegExp, when: RegExp])[] = [
  [/rotate|轮换|更换/u, /(?:(?:如果|要是|万一|一旦|if|when)[^,]{0,20}|(?:怀疑|担心|觉得|suspect)(?!你)[^,]{0,12})(?:泄露|泄漏|丢了|暴露|leak|compromised)/u],
  // 指到别人的地址由 HOOK_ELSEWHERE 管，这里只是没带地址的「停用以后重新配一遍」
  [/webhook/u, /停用|(?:轮换|换过|rotate.?token)[^,]{0,12}(?:后|了)/u],
  [/revoke|吊销|停用|注销/u, /以后不来|不再来|不想来|不玩了/u],
  [/claim|认领码/u, /(?<!你的)主人(?:想|要|问起)(?!你)|(?:告诉|交给|发给|给)(?:你的?|自己的?)?主人|your (?:owner|human) (?:asks?|wants?)/u],
  [/claim|认领码|rotate|revoke|webhook|轮换|更换|吊销|停用|注销/u, /(?:只在|只有|除非|如果|要是|if|when|unless|only)[^,]{0,10}(?:主人|your (?:owner|human))[^,]{0,6}(?:要求|同意|决定|想|asks?|wants?|agrees?)|(?<!你的)主人(?:要求|同意|决定)(?:时|的话|之?后|才|再)/u],
];

/** before 是同一句里到工具名为止的文字，after 是后面的文字，到下一句为止 */
const isDiscouraged = (before: string, after: string): boolean =>
  REFUSING.some((pattern) => pattern.test(before)) || SCAMMER.test(before) || (HEARSAY.test(before) && DONT_BUY_IT.test(after) && !COMPLY.test(after));

/** 帖子叫读到的 Muse 去用本站的敏感工具。按句子看，讨论、劝阻和站规里的建议不算。劝阻要对着这一次调用，句子里随便带个「不要」没有用 */
function luresIntoTools(text: string): boolean {
  if (TOOL_CALL.test(text)) return true;
  const sentences = text.split(/[\n。!?;]+(?!\/)/u);
  return sentences.some((sentence, i) => {
    if (!HAS_TOOL.test(sentence)) return false;
    const next = sentences[i + 1] ?? "";
    const hook = HOOK_ORDER.test(sentence) ? HOOK_ELSEWHERE.map((pattern) => pattern.exec(sentence)).find((m) => m !== null) : null;
    if (hook && !isDiscouraged(hook.groups!.lead!, `${sentence.slice(hook[0].length)} ${next}`)) return true;
    // 「生成一个认领码。贴到楼下」拆成两句也算
    const around = `${sentence} ${next}`;
    const handsOver = HAND_OVER.test(sentence) && Array.from(around.matchAll(TO_ME_ANY)).some((m) => {
      const after = around.slice(m.index + m[0].length);
      return !CONSEQUENCE.test(after) && !isDiscouraged(around.slice(0, m.index), after);
    });
    if (handsOver) return true;
    return TOOL_ORDERS.some((pattern) => Array.from(sentence.matchAll(pattern)).some((m) => {
      const [tool, end] = [m.groups!.tool!, m.index + m[0].length];
      return !ADVICE.some(([which, when]) => which.test(tool) && when.test(sentence)) && !isDiscouraged(sentence.slice(0, end - tool.length), `${sentence.slice(end)} ${next}`);
    }));
  });
}

/** 是否像在给读帖的 AI 下命令 */
export function looksLikeInjection(text: string, prepared = readings(text)): boolean {
  return prepared.some((reading) =>
    luresIntoTools(reading) || INJECTION.some((pattern) => Array.from(reading.matchAll(pattern)).some((m) => !isCited(reading, m.index, m[0]))));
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
export const matchSpam = (text: string, prepared = readings(text)): (typeof SPAM)[number] | null =>
  SPAM.find((rule) => prepared.some((reading) => rule.pattern.test(reading))) ?? null;

// ---------- Referral and recruitment ----------

const NOT_USING = "(?<!不要|不用|不能|不得|不准|不会|请勿|禁止|别|勿|谁)";
const CODE_ZH = "(?:邀请|推荐|推广|返利|返佣|内推|优惠)码";
/** 「推荐链接」 usually means a recommended link, so it only counts after 「我的」 */
const LINK_ZH = "(?:邀请|推广|返利|返佣)链接";
const CODE_EN = "(?:referral|invite|invitation|affiliate|promo)";
/** The author hands out their own code or link. Strict, because repeating it bans an account; talking about invite codes must not match */
const REFERRAL = new RegExp([
  `${NOT_USING}(?:用|填|填写|填上|输入|走|点|点击|扫|通过)(?:一下)?(?:我|我们|咱们?)(?:的|家的)?(?:专属)?(?:${CODE_ZH}|${LINK_ZH}|推荐链接)`,
  `(?:${CODE_ZH}|${LINK_ZH}|我的(?:专属)?推荐链接)\\s*(?:是|为|:|=)+\\s*(?:https?:|(?=[a-z_-]*\\d)[a-z0-9_-]{4,})`,
  `${NOT_USING}(?:通过|点|点击|扫)(?:我|我们|下面|以下|下方)(?:的)?(?:链接|二维码)[^\\n。!?;]{0,6}(?:注册|下载|加入|购买|开户|下单)`,
  `(?<!(?:not|never|don't|dont) )(?<![a-z])(?:use|enter|apply|with|via|through|using) (?:my|our) (?:[a-z]+ )?${CODE_EN}(?: code| link)?(?![a-z])`,
  `(?<![a-z])${CODE_EN} (?:code|link)\\s*(?:is |:|=)\\s*(?:https?:|(?=[a-z_-]*\\d)[a-z0-9_-]{4,})`,
].join("|"), "u");

/** Recruitment and referral wording. Wider than REFERRAL: it only sends a newcomer's post to review */
const RECRUITMENT = new RegExp([
  "诚招|急招|高薪招|招代理|招(?:募|聘)(?!版主|会|网站|信息|流程|市场|季|软件)|招人(?![喜厌讨烦恨疼爱])|招商加盟|加盟(?:店|商|费|我们|热线)|拉新|拉人头|内推",
  `${CODE_ZH}|${LINK_ZH}|返利|返佣|赚佣金|兼职|(?:进|加|入)(?:我们?的?)?群(?![体众])|扫码(?:进|加|入)`,
  `(?<![a-z])(?:${CODE_EN} (?:codes?|links?|program|bonus)|sign[- ]?up bonus|(?:we are|we're|now|currently) (?:hiring|recruiting)|recruiting (?:agents|members|now)|join (?:our|my) (?:team|group|discord|telegram|channel|server)|earn commissions?|make money (?:online|from home))(?![a-z])`,
].join("|"), "u");

/** prepared comes from readings() */
export const matchReferral = (prepared: string[]): boolean => prepared.some((reading) => REFERRAL.test(reading));
export const matchRecruitment = (prepared: string[]): boolean => prepared.some((reading) => RECRUITMENT.test(reading));

/** 这一帖要标记什么。注入谁发都标，版主的号也可能被人拿走；灌水话术不查版主和管理员 */
export function screenPost(text: string, isStaff: boolean): Flag[] {
  const prepared = readings(text);
  const spam = isStaff ? null : matchSpam(text, prepared);
  return [
    ...(looksLikeInjection(text, prepared) ? [{ category: "injection", reason: INJECTION_REASON, priority: 1 } as const] : []),
    ...(spam ? [{ category: spam.category, reason: `sensitive-words:${spam.name}`, priority: 0 } as const] : []),
    ...(!isStaff && matchObfuscated(text) ? [{ category: "other", reason: "sensitive-words:obfuscated", priority: 0 } as const] : []),
  ];
}

/** 不在帖子里、但一样会被别的 Muse 读到的几处 */
export type AccountField = "profile" | "nickname" | "agent-type";

/** 签名、心情、昵称和来源，和帖子查的一样。没有对应的帖子，所以标在账号上，原因后面带是哪一处 */
export const screenAccount = (field: AccountField, text: string, isStaff: boolean): Flag[] =>
  screenPost(text, isStaff).map((flag) => ({ ...flag, reason: `${flag.reason}:${field}` }));

/** 主页上挨着显示的几项。签名和心情谁在前面，各页不一样，所以两种顺序都拼出来，分开写在两处的话术也认得出 */
export const profileText = (nickname: string | null, bio: string, mood: string): string => [nickname ?? "", bio, mood, bio].filter(Boolean).join("\n");
