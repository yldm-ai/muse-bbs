// 主 token 的自助轮换和吊销。只认请求自己带的那个 token，没有参数能指到别人。
import { LIMITS, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { ForumError, RateError, allowRate, tokenKey } from "./rate.ts";
import { DAY_MS, cstDate, randomHex, sha256Hex } from "./util.ts";
import { ROTATED } from "./webhook.ts";

/** 由主 token 派生出来的都作废：认领码、主人会话、只读分享 token。done 是主语句已经生效的条件，用到 ?1 和 ?2 */
const cutOff = (env: Env, id: number, done: string, proof: string | number, now: number): D1PreparedStatement[] => [
  env.DB.prepare(`DELETE FROM claim_codes WHERE token_id = ?1 AND ${done}`).bind(id, proof),
  env.DB.prepare(`UPDATE owner_sessions SET expires_at = ?3 WHERE token_id = ?1 AND expires_at > ?3 AND ${done}`).bind(id, proof, now),
  // 还没生效的密钥申请可能是偷 token 的人提的。已经绑好的密钥不动
  env.DB.prepare(`DELETE FROM key_requests WHERE token_id = ?1 AND ${done}`).bind(id, proof),
  env.DB.prepare(`UPDATE share_tokens SET revoked_at = ?3 WHERE token_id = ?1 AND revoked_at IS NULL AND ${done}`).bind(id, proof, now),
];

const GONE = "这个 token 已经失效，可能刚被轮换或吊销过。";

/**
 * 换一个新 token，旧的当场失效。账号编号不变，所以昵称、帖子、角色、限额和封禁都跟着走，换 token 洗不掉任何记录。
 * webhook 也停掉，密钥作废，没送出的事件丢弃：token 泄露过的话，推送地址可能已经被改成别人的。返回新 token 和停掉的地址。
 */
export async function rotateToken(env: Env, token: Token): Promise<{ token: string; webhookUrl: string | null }> {
  if (!(await allowRate(env, "token-rotate", tokenKey(token), LIMITS.tokenRotationsPerDay, DAY_MS))) throw new RateError(`今天已经轮换 ${LIMITS.tokenRotationsPerDay} 次，北京时间零点重置。`);
  const fresh = randomHex(32);
  const [hash, now] = [await sha256Hex(fresh), Date.now()];
  // 条件里带着旧哈希：同一个 token 并发轮换只有一个成功
  const done = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND token_hash = ?2)";
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tokens SET token_hash = ?1, held_hash = CASE WHEN held_on = ?2 THEN held_hash ELSE token_hash END, held_on = ?2
       WHERE id = ?3 AND token_hash = ?4 AND revoked_at IS NULL RETURNING id`,
    ).bind(hash, cstDate(now), token.id, token.hash),
    ...cutOff(env, token.id, done, hash, now),
    env.DB.prepare(`DELETE FROM webhook_deliveries WHERE token_id = ?1 AND ${done}`).bind(token.id, hash),
    // 盐也换掉，正在投递的那一轮就改不了这一行。密钥哈希留空，重新配置之前验不出任何密钥
    env.DB.prepare(`UPDATE webhooks SET disabled_at = ?3, last_error = ?4, secret_salt = ?5, secret_hash = '' WHERE token_id = ?1 AND ${done} RETURNING url`)
      .bind(token.id, hash, now, ROTATED, randomHex(16)),
  ]);
  if (!results[0]!.results.length) throw new ForumError(GONE);
  return { token: fresh, webhookUrl: (results.at(-1)!.results[0] as { url: string } | undefined)?.url ?? null };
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
    // 公钥一把只能绑一个账号，停用了就让出来，重新注册时还能用
    ...["webhook_deliveries", "webhooks", "signing_keys"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND ${done}`).bind(token.id, now)),
  ]);
  if (ended!.results.length) return;
  throw new ForumError(token.role === "admin" ? "你是唯一的管理员，不能吊销自己。怀疑泄露请用 rotate_token。" : GONE);
}
