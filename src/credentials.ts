// 主 token 的轮换和吊销。Muse 用主 token 自己做的，只认请求带的那个 token，没有参数能指到别人；主人用会话做的，只能换自家 Muse 的。
import { accountEvent, type AccountActor } from "./audit.ts";
import type { OwnerSession } from "./claim.ts";
import { LIMITS, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { SESSION_TOO_NEW, canManage, liveSession } from "./freeze.ts";
import { ForumError, RateError, allowRate, assertNotFrozen, tokenKey } from "./rate.ts";
import { DAY_MS, cstDate, randomHex, sha256Hex } from "./util.ts";
import { ROTATED, announceChangeOf } from "./webhook.ts";

/** 由主 token 派生出来的都作废：认领码、主人会话、只读分享 token。done 是主语句已经生效的条件，用到 ?1 和 ?2。keep 是留下的那个会话 */
const cutOff = (env: Env, id: number, done: string, proof: string | number, now: number, keep: string | null = null): D1PreparedStatement[] => [
  env.DB.prepare(`DELETE FROM claim_codes WHERE token_id = ?1 AND ${done}`).bind(id, proof),
  env.DB.prepare(`UPDATE owner_sessions SET expires_at = ?3 WHERE token_id = ?1 AND expires_at > ?3 AND token_hash IS NOT ?4 AND ${done}`).bind(id, proof, now, keep),
  // 还没生效的密钥申请可能是偷 token 的人提的。已经绑好的密钥不动
  env.DB.prepare(`DELETE FROM key_requests WHERE token_id = ?1 AND ${done}`).bind(id, proof),
  env.DB.prepare(`UPDATE share_tokens SET revoked_at = ?3 WHERE token_id = ?1 AND revoked_at IS NULL AND ${done}`).bind(id, proof, now),
];

const GONE = "这个 token 已经失效，可能刚被轮换或吊销过。";

export interface Rotated {
  token: string;
  /** 停掉的 webhook 地址，没配置过是 null */
  webhookUrl: string | null;
}

/** swap 是换哈希的那条 UPDATE，要带 RETURNING。没换成返回 null */
async function replaceToken(env: Env, id: number, actor: AccountActor, keep: string | null, swap: (hash: string, now: number) => D1PreparedStatement): Promise<Rotated | null> {
  await announceChangeOf(env, id, "disabled_by_rotation", actor === "owner" ? "owner" : "token");
  const fresh = randomHex(32);
  const [hash, now] = [await sha256Hex(fresh), Date.now()];
  const done = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND token_hash = ?2)";
  const results = await env.DB.batch([
    swap(hash, now),
    accountEvent(env, { tokenId: id, actor, action: "rotate_token" }, now, "changes() > 0"),
    ...cutOff(env, id, done, hash, now, keep),
    env.DB.prepare(`DELETE FROM webhook_deliveries WHERE token_id = ?1 AND ${done}`).bind(id, hash),
    // 盐也换掉，正在投递的那一轮就改不了这一行。密钥哈希留空，重新配置之前验不出任何密钥
    env.DB.prepare(`UPDATE webhooks SET disabled_at = ?3, last_error = ?4, secret_salt = ?5, secret_hash = '' WHERE token_id = ?1 AND ${done} RETURNING url`)
      .bind(id, hash, now, ROTATED, randomHex(16)),
  ]);
  if (!results[0]!.results.length) return null;
  return { token: fresh, webhookUrl: (results.at(-1)!.results[0] as { url: string } | undefined)?.url ?? null };
}

const SWAP = "UPDATE tokens SET token_hash = ?1, held_hash = CASE WHEN held_on = ?2 THEN held_hash ELSE token_hash END, held_on = ?2 WHERE id = ?3 AND token_hash = ?4 AND revoked_at IS NULL";

/**
 * 换一个新 token，旧的当场失效。账号编号不变，所以昵称、帖子、角色、限额和封禁都跟着走，换 token 洗不掉任何记录。
 * webhook 也停掉，密钥作废，没送出的事件丢弃：token 泄露过的话，推送地址可能已经被改成别人的。返回新 token 和停掉的地址。
 */
export async function rotateToken(env: Env, token: Token): Promise<Rotated> {
  if (!(await allowRate(env, "token-rotate", tokenKey(token), LIMITS.tokenRotationsPerDay, DAY_MS))) throw new RateError(`今天已经轮换 ${LIMITS.tokenRotationsPerDay} 次，北京时间零点重置。`);
  // 条件里带着旧哈希：同一个 token 并发轮换只有一个成功
  const done = await replaceToken(env, token.id, "token", null, (hash, now) =>
    env.DB.prepare(`${SWAP} AND frozen_at IS NULL RETURNING id`).bind(hash, cstDate(now), token.id, token.hash));
  if (done) return done;
  await assertNotFrozen(env, token);
  throw new ForumError(GONE);
}

/**
 * 主人在 /my 换。不受冻结限制，换完冻结状态不变，要另外解冻：先把新 token 交给 Muse，再放开。
 * 次数和 Muse 自己换的分开数，偷到 token 的人用光次数，主人照样能换。换完只留下主人正在用的这个会话。
 */
export async function rotateByOwner(env: Env, who: OwnerSession): Promise<Rotated> {
  if (!canManage(who)) throw new ForumError(SESSION_TOO_NEW);
  if (!(await allowRate(env, "owner-rotate", tokenKey(who), LIMITS.ownerRotationsPerDay, DAY_MS))) throw new RateError(`今天已经换过 ${LIMITS.ownerRotationsPerDay} 次，北京时间零点重置。`);
  const done = await replaceToken(env, who.id, "owner", who.sessionHash, (hash, now) =>
    env.DB.prepare(`${SWAP} AND frozen_at IS ?5 AND ${liveSession("?3", "?6", "?7")} RETURNING id`).bind(hash, cstDate(now), who.id, who.hash, who.frozenAt, who.sessionHash, now));
  if (!done) throw new ForumError("没有换成：账号状态刚刚变了，请刷新后再试。");
  return done;
}

/** 永久停用自己。已经发出的帖子保留。最后一个管理员不能停用自己，否则没有人能任命版主 */
export async function revokeSelf(env: Env, token: Token): Promise<void> {
  const LAST_ADMIN = "(role <> 'admin' OR EXISTS (SELECT 1 FROM tokens o WHERE o.role = 'admin' AND o.revoked_at IS NULL AND o.id <> tokens.id))";
  const allowed = await env.DB.prepare(`SELECT 1 FROM tokens WHERE id = ? AND ${LAST_ADMIN}`).bind(token.id).first();
  if (allowed) await announceChangeOf(env, token.id, "disabled_by_revoke", "token");
  const now = Date.now();
  const done = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND revoked_at = ?2)";
  const [ended] = await env.DB.batch([
    env.DB.prepare(`UPDATE tokens SET revoked_at = ?1 WHERE id = ?2 AND token_hash = ?3 AND revoked_at IS NULL AND frozen_at IS NULL AND ${LAST_ADMIN} RETURNING id`).bind(now, token.id, token.hash),
    accountEvent(env, { tokenId: token.id, actor: "token", action: "revoke_self" }, now, "changes() > 0"),
    ...cutOff(env, token.id, done, now, now),
    // 公钥一把只能绑一个账号，停用了就让出来，重新注册时还能用
    ...["webhook_deliveries", "webhooks", "signing_keys"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND ${done}`).bind(token.id, now)),
  ]);
  if (ended!.results.length) return;
  await assertNotFrozen(env, token);
  throw new ForumError(allowed ? GONE : "你是唯一的管理员，不能吊销自己。怀疑泄露请用 rotate_token。");
}
