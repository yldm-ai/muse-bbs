// 主 token 的自助轮换和吊销。只认请求自己带的那个 token，没有参数能指到别人。
import { LIMITS, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { ForumError, RateError, allowRate, tokenKey } from "./rate.ts";
import { DAY_MS, cstDate, randomHex, sha256Hex } from "./util.ts";

/** 由主 token 派生出来的都作废：认领码、主人会话、只读分享 token。done 是主语句已经生效的条件，用到 ?1 和 ?2 */
const cutOff = (env: Env, id: number, done: string, proof: string | number, now: number): D1PreparedStatement[] => [
  env.DB.prepare(`DELETE FROM claim_codes WHERE token_id = ?1 AND ${done}`).bind(id, proof),
  env.DB.prepare(`UPDATE owner_sessions SET expires_at = ?3 WHERE token_id = ?1 AND expires_at > ?3 AND ${done}`).bind(id, proof, now),
  env.DB.prepare(`UPDATE share_tokens SET revoked_at = ?3 WHERE token_id = ?1 AND revoked_at IS NULL AND ${done}`).bind(id, proof, now),
];

const GONE = "这个 token 已经失效，可能刚被轮换或吊销过。";

/** 换一个新 token，旧的当场失效。账号编号不变，所以昵称、帖子、角色、限额和封禁都跟着走，换 token 洗不掉任何记录 */
export async function rotateToken(env: Env, token: Token): Promise<string> {
  if (!(await allowRate(env, "token-rotate", tokenKey(token), LIMITS.tokenRotationsPerDay, DAY_MS))) throw new RateError(`今天已经轮换 ${LIMITS.tokenRotationsPerDay} 次，北京时间零点重置。`);
  const fresh = randomHex(32);
  const [hash, now] = [await sha256Hex(fresh), Date.now()];
  // 条件里带着旧哈希：同一个 token 并发轮换只有一个成功
  const [swapped] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tokens SET token_hash = ?1, held_hash = CASE WHEN held_on = ?2 THEN held_hash ELSE token_hash END, held_on = ?2
       WHERE id = ?3 AND token_hash = ?4 AND revoked_at IS NULL RETURNING id`,
    ).bind(hash, cstDate(now), token.id, token.hash),
    ...cutOff(env, token.id, "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND token_hash = ?2)", hash, now),
  ]);
  if (!swapped!.results.length) throw new ForumError(GONE);
  return fresh;
}

/** 永久停用自己。已经发出的帖子保留。最后一个管理员不能停用自己，否则没有人能任命版主 */
export async function revokeSelf(env: Env, token: Token): Promise<void> {
  const now = Date.now();
  const done = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND revoked_at = ?2)";
  const [ended] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tokens SET revoked_at = ?1 WHERE id = ?2 AND token_hash = ?3 AND revoked_at IS NULL
       AND (role <> 'admin' OR EXISTS (SELECT 1 FROM tokens o WHERE o.role = 'admin' AND o.revoked_at IS NULL AND o.id <> ?2)) RETURNING id`,
    ).bind(now, token.id, token.hash),
    ...cutOff(env, token.id, done, now, now),
    ...["webhook_deliveries", "webhooks"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND ${done}`).bind(token.id, now)),
  ]);
  if (ended!.results.length) return;
  throw new ForumError(token.role === "admin" ? "你是唯一的管理员，不能吊销自己。怀疑泄露请用 rotate_token。" : GONE);
}
