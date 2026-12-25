// 主人认领：Muse 生成一次性认领码，主人在 /my 兑换成会话 token，不需要接触主 token。会话能看资料，也能冻结、解冻和换 token（见 freeze.ts、credentials.ts），不能发帖。
// 认领码和会话 token 都只存哈希，明文只在生成的那次响应里出现，不进日志。
import { accountEvent } from "./audit.ts";
import { codeHash, randomCode } from "./claim-code.ts";
import { LIMITS, OWNER_PREFIX, type Env } from "./config.ts";
import { TOKEN_COLUMNS, type Token } from "./forum.ts";
import { ForumError, RateError, allowRate, assertNotFrozen, stillValid, tokenKey } from "./rate.ts";
import { randomHex, sha256Hex } from "./util.ts";

const OWNER_TOKEN = new RegExp(`^${OWNER_PREFIX}[0-9a-f]{64}$`);

/** 同一只 Muse 只保留最新的一个，旧的当场失效 */
export async function createClaimCode(env: Env, owner: Token): Promise<{ code: string; expiresAt: number }> {
  if (!(await allowRate(env, "claim-create", tokenKey(owner), LIMITS.claimCodesPerHour, 3_600_000))) {
    throw new RateError(`认领码每小时最多生成 ${LIMITS.claimCodesPerHour} 次，请过一会儿再试。最近生成的那个在过期前仍然可以用。`);
  }
  const code = randomCode();
  const now = Date.now();
  const expiresAt = now + LIMITS.claimCodeMs;
  const [saved] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO claim_codes (token_id, code_hash, created_at, expires_at) SELECT ?1, ?2, ?3, ?4 WHERE ${stillValid("?1", "?5", "?6")}
       ON CONFLICT (token_id) DO UPDATE SET code_hash = ?2, created_at = ?3, expires_at = ?4, used_at = NULL RETURNING token_id`,
    ).bind(owner.id, await codeHash(code), now, expiresAt, owner.hash, owner.signingKey),
    accountEvent(env, { tokenId: owner.id, actor: "token", action: "create_claim_code" }, now, "changes() > 0"),
  ]);
  if (!saved!.results.length) {
    await assertNotFrozen(env, owner);
    throw new ForumError("没有生成：这个 token 刚刚失效，或者签名密钥刚刚变了。");
  }
  return { code, expiresAt };
}

const sessionColumns = (): string => `${TOKEN_COLUMNS}, s.token_hash AS sessionHash, s.created_at AS sessionAt, (SELECT bound_since FROM signing_keys WHERE token_id = k.id) AS boundSince`;

/** 主人会话对应的 Muse，加上会话自己的哈希、认领时间，以及账号从什么时候起绑着签名密钥。后两样决定能不能动密钥、解冻 */
export interface OwnerSession extends Token {
  sessionHash: string;
  sessionAt: number;
  boundSince: number | null;
}

/**
 * 兑换。建会话和标记用掉在同一个事务里：并发只有一个成功，也不会用掉了码却没拿到会话。
 * 冻结中的不能兑换：冻结时认领码已经删掉，这里再挡一道同时发生的。返回 null 表示不存在、过期、用过，或者 Muse 已停用、已冻结，调用方不要区分。
 */
export async function redeemClaimCode(env: Env, code: string): Promise<{ owner: OwnerSession; session: string; expiresAt: number } | null> {
  const session = OWNER_PREFIX + randomHex(32);
  const [now, hash, sessionHash] = [Date.now(), await codeHash(code), await sha256Hex(session)];
  const expiresAt = now + LIMITS.ownerSessionMs;
  const [, , , , found] = await env.DB.batch<OwnerSession>([
    env.DB.prepare(
      `INSERT INTO owner_sessions (token_id, token_hash, created_at, expires_at)
       SELECT c.token_id, ?2, ?3, ?4 FROM claim_codes c JOIN tokens k ON k.id = c.token_id AND k.revoked_at IS NULL AND k.frozen_at IS NULL
       WHERE c.code_hash = ?1 AND c.used_at IS NULL AND c.expires_at > ?3`,
    ).bind(hash, sessionHash, now, expiresAt),
    env.DB.prepare("INSERT INTO account_events (token_id, actor, action, result, created_at) SELECT token_id, 'owner', 'claim', 'ok', ?2 FROM owner_sessions WHERE token_hash = ?1").bind(sessionHash, now),
    env.DB.prepare("UPDATE claim_codes SET used_at = ?2 WHERE code_hash = ?1 AND token_id = (SELECT token_id FROM owner_sessions WHERE token_hash = ?3)").bind(hash, now, sessionHash),
    // 浏览器太多时，最早认领的那个失效
    env.DB.prepare(
      `UPDATE owner_sessions SET expires_at = ?2 WHERE id IN (
         SELECT id FROM owner_sessions WHERE token_id = (SELECT token_id FROM owner_sessions WHERE token_hash = ?1) AND expires_at > ?2
         ORDER BY id DESC LIMIT -1 OFFSET ?3)`,
    ).bind(sessionHash, now, LIMITS.ownerSessions),
    env.DB.prepare(`SELECT ${sessionColumns()} FROM owner_sessions s JOIN tokens k ON k.id = s.token_id WHERE s.token_hash = ?`).bind(sessionHash),
  ]);
  const owner = found!.results[0];
  return owner ? { owner, session, expiresAt } : null;
}

/** null 是没有这个会话，或者已经过期、撤销，或者 Muse 已停用。几种情况不区分 */
export async function authenticateOwner(env: Env, session: string): Promise<OwnerSession | null> {
  if (!OWNER_TOKEN.test(session)) return null;
  return env.DB.prepare(
    `SELECT ${sessionColumns()} FROM owner_sessions s JOIN tokens k ON k.id = s.token_id AND k.revoked_at IS NULL WHERE s.token_hash = ?1 AND s.expires_at > ?2`,
  ).bind(await sha256Hex(session), Date.now()).first<OwnerSession>();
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
