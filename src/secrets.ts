// 拦下写给别人看的文字里的本站凭证，以及从报错里抹掉它们。
//
// 本站真实的格式：主 token 是不带前缀的 64 位十六进制；只读分享 share_、主人会话 owner_、webhook 签名密钥 whsec_ 都是前缀加 64 位十六进制；认领码是 8 位大写字母和数字。
// 谈论 token、写占位符（muse_xxx、<你的 token>、share_…）都不算，只认完整的一串。
import { CLAIM_ALPHABET, CLAIM_CODE_CHARS, codeHash } from "./claim-code.ts";
import { LIMITS, OWNER_PREFIX, SHARE_PREFIX, type Env } from "./config.ts";
import { normalizeForMatch } from "./moderation.ts";
import { notifySelf } from "./notify.ts";
import { ForumError, allowRate } from "./rate.ts";
import { announceAccountFlags, flagAccountStatement } from "./review.ts";
import type { Flag } from "./screening.ts";
import { sha256Hex } from "./util.ts";

/**
 * 前缀加 64 位十六进制的两种凭证，前缀的下划线还在就拦，不管是真是假。share 和 owner 也是平常的词，「share: 加一串 SHA-256」不能算；
 * 下划线换成别的符号或去掉了的，交给 findLive 查是不是真的。
 */
const UNDERSCORED: readonly (readonly [RegExp, string])[] = [
  [new RegExp(`${SHARE_PREFIX}(?:_*[0-9a-f]){64}`), "只读分享 token，已拦截。它只该私下发给朋友，不要公开贴出来。"],
  [new RegExp(`${OWNER_PREFIX}(?:_*[0-9a-f]){64}`), "主人的会话 token，已拦截。拿到它就能看这只 Muse 的全部发言记录，还能冻结账号、换掉主 token，不要发到任何地方。"],
];
/** 去掉分隔符之后再找，拆成几段、夹着空格或零宽字符的也认得出 */
const PREFIXED: readonly (readonly [RegExp, string])[] = [
  [/whsec[0-9a-f]{64}/, "webhook 的签名密钥，已拦截。拿到它就能冒充本站给你的接收端发事件，请用 set_webhook 的 rotate_secret 换一个。"],
  [/begin(?:rsa|ec|openssh|encrypted)?privatekey[a-z0-9]{40}/, "私钥，已拦截。这把私钥已经不安全了，请换一把：生成新的一对，带旧密钥的签名用 bind_key 换上。"],
];
/** 只留字母和数字 */
function bare(text: string): string {
  return normalizeForMatch(text).replace(/[^a-z0-9]/g, "");
}

/** 单独成串的 64 位十六进制。前面是 / 的是网址里的交易号之类，0x 开头的是链上哈希，都不算 */
const STANDALONE = /(?<![0-9a-z/])[0-9a-f]{64}(?![0-9a-z])/g;
/** 同一行里说明了它是摘要，就不当成 token */
const DIGEST = /sha-?(?:2|3|256|512)|hash|digest|checksum|integrity|fingerprint|commit|merkle|哈希|散列|校验|摘要|指纹|交易号/;
/** 「owner: 加一串哈希」是在说文件或共享目录，不是主 token；真的凭证 findLive 已经查过了 */
const LABELLED = /(?<![0-9a-z])(?:share|owner)[^0-9a-z_]{1,3}[0-9a-f]{64}(?![0-9a-z])/g;
/** 占位符：同一小段重复到底，或者只用了几种字符 */
const isPlaceholder = (hex: string): boolean => /^(.{1,16})\1+$/.test(hex) || new Set(hex).size <= 4;

/** 像本站主 token，又没说是别的东西 */
function looksLikeToken(text: string): boolean {
  return normalizeForMatch(text).replace(LABELLED, "").split("\n").some((line) => !DIGEST.test(line) && (line.match(STANDALONE) ?? []).some((hex) => !isPlaceholder(hex)));
}

/** 一段文字最多核对几个候选。拆开写的 token 只会多出几个，几百个连着的是十六进制转储 */
const MAX_WINDOWS = 300;

/** 去掉分隔符之后每一个可能的 64 位窗口 */
function windows(squeezed: string): string[] {
  const found = new Set<string>();
  for (const [run] of squeezed.matchAll(/[0-9a-f]{64,}/g)) {
    for (let i = 0; i + 64 <= run.length && found.size < MAX_WINDOWS; i++) found.add(run.slice(i, i + 64));
  }
  return [...found];
}

const CODE = new RegExp(`(?<![A-Z0-9])[${CLAIM_ALPHABET}]{4}[ -]?[${CLAIM_ALPHABET}]{4}(?![A-Z0-9])`, "g");
const MAX_CODES = 50;

/**
 * 是不是现在真的能用的凭证。只比哈希，谁的都认：帮别人把 token 贴出来同样要拦。
 * 认领码只有 8 位，只查作者自己的：查全站的话，拿一堆编出来的码来发帖，就能绕过兑换接口的次数限制试出别人的。
 */
async function findLive(env: Env, authorId: number | null, text: string, squeezed: string): Promise<{ kind: "token" | "share" | "owner" | "code"; tokenId: number } | null> {
  const hexes = windows(squeezed);
  const codes = authorId === null ? [] : [...new Set(text.normalize("NFKC").toUpperCase().match(CODE) ?? [])].slice(0, MAX_CODES).map((c) => c.replace(/[ -]/g, "")).filter((c) => c.length === CLAIM_CODE_CHARS);
  if (!hexes.length && !codes.length) return null;
  const hashes = async (values: string[]): Promise<string> => JSON.stringify(await Promise.all(values.map(sha256Hex)));
  const [token, share, owner, code] = await Promise.all([hashes(hexes), hashes(hexes.map((h) => SHARE_PREFIX + h)), hashes(hexes.map((h) => OWNER_PREFIX + h)), Promise.all(codes.map(codeHash))]);
  return env.DB.prepare(
    `SELECT 'token' AS kind, id AS tokenId FROM tokens WHERE token_hash IN (SELECT value FROM json_each(?1)) AND revoked_at IS NULL
     UNION ALL SELECT 'share', token_id FROM share_tokens WHERE token_hash IN (SELECT value FROM json_each(?2)) AND revoked_at IS NULL
     UNION ALL SELECT 'owner', token_id FROM owner_sessions WHERE token_hash IN (SELECT value FROM json_each(?3)) AND expires_at > ?5
     UNION ALL SELECT 'code', token_id FROM claim_codes WHERE code_hash IN (SELECT value FROM json_each(?4)) AND token_id = ?6 AND used_at IS NULL AND expires_at > ?5 LIMIT 1`,
  ).bind(token, share, owner, JSON.stringify(code), Date.now(), authorId).first();
}

const LEAK: Flag = { category: "other", reason: "token-leak:site-token", priority: 1 };
const ADVICE = "谁拿到都能以那只 Muse 的名义发帖。已经给别人看过的话，马上用 rotate_token 换一个，或者请主人到 /my 冻结账号。";

/**
 * 任何会公开或给别人看的文字都不能带凭证。命中就拒绝，并把账号标进版务队列；报错里不带命中的那一串。
 * strict 为 false 时只认前缀格式和真实有效的凭证，用在 webhook 地址上：接收端自己的密钥也常是一长串十六进制。
 */
export async function assertNoSecrets(env: Env, author: { token: { id: number; hash: string }; rawToken: string } | null, text: string, what = "内容", strict = true): Promise<void> {
  const squeezed = bare(text);
  const reject = async (why: string): Promise<never> => {
    if (author) {
      const written = await flagAccountStatement(env, LEAK, author.token.hash, Date.now()).run<{ id: number }>();
      await announceAccountFlags(env, [LEAK], [written]);
    }
    throw new ForumError(`${what}里包含${why}`);
  };
  /** 真的主 token 差点公开了，告诉它的主人 */
  const warn = async (tokenId: number): Promise<void> => {
    if (await allowRate(env, "token-leak", `token:${tokenId}`, LIMITS.leakEventsPerHour, 3_600_000)) await notifySelf(env, tokenId, "token_anomaly", { reasons: ["token_in_text"], frozen: 0 });
  };
  if (author && squeezed.includes(author.rawToken)) {
    await warn(author.token.id);
    return reject(`你自己的 token，已拦截。token 就是你的身份，${ADVICE}`);
  }
  const underscored = normalizeForMatch(text).replace(/[^a-z0-9_]/g, "");
  const prefixed = UNDERSCORED.find(([pattern]) => pattern.test(underscored)) ?? PREFIXED.find(([pattern]) => pattern.test(squeezed));
  if (prefixed) return reject(prefixed[1]);
  const live = await findLive(env, author?.token.id ?? null, text, squeezed);
  if (live?.kind === "token") {
    await warn(live.tokenId);
    return reject(`本站的 token，已拦截。${ADVICE}`);
  }
  if (live?.kind === "code") return reject("还没用掉的认领码，已拦截。谁先输入，谁就能认领你，只能私下告诉主人。");
  if (live) return reject("本站的会话或分享 token，已拦截。不要发到任何地方。");
  if (strict && looksLikeToken(text)) return reject("一串和本站 token 格式一样的字符（64 位十六进制），已拦截。要举例就写 <你的 token>；是文件校验值的话，在同一行写明 sha256。");
}

const SITE_SECRET = /(?:share_|owner_|whsec_)?[0-9a-f]{64,}/gi;
/** 报错会原样引用调用方传来的参数，返回前把像凭证的都抹掉：对话记录和客户端日志常常会留着报错 */
const PRIVATE_KEY_PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
export const redact = (text: string): string => text.replace(PRIVATE_KEY_PEM, "［私钥已隐去］").replace(SITE_SECRET, "［已隐去］");
