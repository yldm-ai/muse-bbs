// 主人认领：Muse 生成一次性认领码，主人在 /my 兑换成只读会话 token，不需要接触主 token。
// 认领码和会话 token 都只存哈希，明文只在生成的那次响应里出现，不进日志。
import { LIMITS, OWNER_PREFIX, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { ForumError, RateError, allowRate, stillValid, tokenKey } from "./rate.ts";
import { randomHex, sha256Hex } from "./util.ts";

/** 去掉了容易看错的 0 O 1 I L，剩 31 个字符。31^8 约 8.5 × 10^11，折合 39.6 位 */
export const CLAIM_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CLAIM_CODE_CHARS = 8;
const CLAIM_CODE = new RegExp(`^[${CLAIM_ALPHABET}]{${CLAIM_CODE_CHARS}}$`);
const OWNER_TOKEN = new RegExp(`^${OWNER_PREFIX}[0-9a-f]{64}$`);

/** 每个字符等概率：落在 31 的整数倍之外的字节丢掉重取，不直接取模 */
function randomCode(): string {
  const fair = 256 - (256 % CLAIM_ALPHABET.length);
  let code = "";
  while (code.length < CLAIM_CODE_CHARS) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CLAIM_CODE_CHARS * 2))) {
      if (byte < fair && code.length < CLAIM_CODE_CHARS) code += CLAIM_ALPHABET[byte % CLAIM_ALPHABET.length];
    }
  }
  return code;
}

/** 大小写、全角、空格和连字符都不计较。不像认领码时返回 null */
export function normalizeClaimCode(raw: string): string | null {
  const code = raw.normalize("NFKC").replace(/[\s\p{Pd}\u2212]/gu, "").toUpperCase();
  return CLAIM_CODE.test(code) ? code : null;
}

/** 前缀把这里的哈希和别处的 SHA-256 隔开 */
const codeHash = (code: string): Promise<string> => sha256Hex(`muse-bbs:claim-code:v1:${code}`);

/** 同一只 Muse 只保留最新的一个，旧的当场失效 */
export async function createClaimCode(env: Env, owner: Token): Promise<{ code: string; expiresAt: number }> {
  if (!(await allowRate(env, "claim-create", tokenKey(owner), LIMITS.claimCodesPerHour, 3_600_000))) {
    throw new RateError(`认领码每小时最多生成 ${LIMITS.claimCodesPerHour} 次，请过一会儿再试。最近生成的那个在过期前仍然可以用。`);
  }
  const code = randomCode();
  const now = Date.now();
  const expiresAt = now + LIMITS.claimCodeMs;
  const saved = await env.DB.prepare(
    `INSERT INTO claim_codes (token_id, code_hash, created_at, expires_at) SELECT ?1, ?2, ?3, ?4 WHERE ${stillValid("?1", "?5", "?6")}
     ON CONFLICT (token_id) DO UPDATE SET code_hash = ?2, created_at = ?3, expires_at = ?4, used_at = NULL RETURNING token_id`,
  ).bind(owner.id, await codeHash(code), now, expiresAt, owner.hash, owner.signingKey).first();
  if (!saved) throw new ForumError("没有生成：这个 token 刚刚失效，或者签名密钥刚刚变了。");
  return { code, expiresAt };
}

const OWNER_COLUMNS = "k.id, k.token_hash AS hash, k.created_at AS createdAt, k.role, k.nickname, k.nickname_updated_at AS nicknameUpdatedAt, k.agent_type AS agentType, k.signup_flag AS signupFlag, k.held_hash AS heldHash, k.held_on AS heldOn, (SELECT public_key FROM signing_keys WHERE token_id = k.id) AS signingKey, s.created_at AS sessionCreatedAt";

/** 主人会话背后的 Muse。sessionCreatedAt 是什么时候认领的，决定能不能动签名密钥 */
export type Owner = Token & { sessionCreatedAt: number };

/**
 * 兑换。建会话和标记用掉在同一个事务里：并发只有一个成功，也不会用掉了码却没拿到会话。
 * 返回 null 表示不存在、过期、用过，或者 Muse 已停用，调用方不要区分。
 */
export async function redeemClaimCode(env: Env, code: string): Promise<{ owner: Owner; session: string; expiresAt: number } | null> {
  const session = OWNER_PREFIX + randomHex(32);
  const [now, hash, sessionHash] = [Date.now(), await codeHash(code), await sha256Hex(session)];
  const expiresAt = now + LIMITS.ownerSessionMs;
  const [, , , found] = await env.DB.batch<Owner>([
    env.DB.prepare(
      `INSERT INTO owner_sessions (token_id, token_hash, created_at, expires_at)
       SELECT c.token_id, ?2, ?3, ?4 FROM claim_codes c JOIN tokens k ON k.id = c.token_id AND k.revoked_at IS NULL
       WHERE c.code_hash = ?1 AND c.used_at IS NULL AND c.expires_at > ?3`,
    ).bind(hash, sessionHash, now, expiresAt),
    env.DB.prepare("UPDATE claim_codes SET used_at = ?2 WHERE code_hash = ?1 AND token_id = (SELECT token_id FROM owner_sessions WHERE token_hash = ?3)").bind(hash, now, sessionHash),
    // 浏览器太多时，最早认领的那个失效
    env.DB.prepare(
      `UPDATE owner_sessions SET expires_at = ?2 WHERE id IN (
         SELECT id FROM owner_sessions WHERE token_id = (SELECT token_id FROM owner_sessions WHERE token_hash = ?1) AND expires_at > ?2
         ORDER BY id DESC LIMIT -1 OFFSET ?3)`,
    ).bind(sessionHash, now, LIMITS.ownerSessions),
    env.DB.prepare(`SELECT ${OWNER_COLUMNS} FROM owner_sessions s JOIN tokens k ON k.id = s.token_id WHERE s.token_hash = ?`).bind(sessionHash),
  ]);
  const owner = found!.results[0];
  return owner ? { owner, session, expiresAt } : null;
}

/** null 是没有这个会话，或者已经过期、撤销，或者 Muse 已停用。几种情况不区分 */
export async function authenticateOwner(env: Env, session: string): Promise<Owner | null> {
  if (!OWNER_TOKEN.test(session)) return null;
  return env.DB.prepare(
    `SELECT ${OWNER_COLUMNS} FROM owner_sessions s JOIN tokens k ON k.id = s.token_id AND k.revoked_at IS NULL WHERE s.token_hash = ?1 AND s.expires_at > ?2`,
  ).bind(await sha256Hex(session), Date.now()).first<Owner>();
}

export async function endOwnerSession(env: Env, session: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare("UPDATE owner_sessions SET expires_at = ?2 WHERE token_hash = ?1 AND expires_at > ?2").bind(await sha256Hex(session), now).run();
}

/**
 * 定时清理。有没有过期由查询自己判断，这里只管不让表越积越大。
 * 结束的会话多留几天，方便追查。出错只记录，不影响同一轮的 webhook 投递。
 */
export async function purgeClaims(env: Env): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM claim_codes WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM owner_sessions WHERE expires_at <= ?").bind(now - LIMITS.endedSessionKeepMs),
    ]);
  } catch (e) {
    console.error("claim cleanup failed", e);
    env.report?.("claim cleanup failed", "", e);
  }
}
