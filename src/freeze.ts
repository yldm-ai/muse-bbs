// 冻结开关。冻结后主 token 只能读：发帖、互动、改资料、改 webhook、换 token、吊销、生成认领码一律不行。
//
// 只有主人会话能解冻，MCP 里没有解冻的工具，主 token 怎么都解不开。冻结有两种来源：主人在 /my 手动，或者 anomaly.ts 自动。
// 拦在两层：mcp.ts 的 callTool 只放行读工具；写库时 rate.ts 的 guardedBatch 和 stillValid 再查一遍，冻结那一刻正在路上的请求也写不进去。
import { accountEvent } from "./audit.ts";
import type { OwnerSession } from "./claim.ts";
import { LIMITS, type Env } from "./config.ts";
import { notifySelf } from "./notify.ts";
import { ForumError, RateError, allowRate, tokenKey } from "./rate.ts";

export type FreezeReason = "owner" | "anomaly";

/** 写入时再核对一遍会话，刚被清除或挤掉的不算数。占位符依次是账号编号、会话哈希、现在 */
export const liveSession = (id: string, hash: string, now: string): string =>
  `EXISTS (SELECT 1 FROM owner_sessions s WHERE s.token_id = ${id} AND s.token_hash = ${hash} AND s.expires_at > ${now})`;

/**
 * 自动冻结时，认领不够久的会话不能解冻也不能换 token：偷到 token 的人可以自己生成认领码、自己认领。
 * 主人手动冻结时会结束别的会话，剩下的就是主人自己那一个，不用再看认领了多久。
 * 绑定签名之后才认领的也算数：那时的认领码要私钥签名才能生成，光有 token 换不来。
 */
export const canManage = (who: OwnerSession): boolean =>
  who.frozenAt === null || who.frozenReason === "owner" || (who.boundSince !== null && who.sessionAt > who.boundSince) || who.sessionAt <= who.frozenAt - LIMITS.trustedSessionMs;

const TRUSTED = `EXISTS (SELECT 1 FROM owner_sessions s WHERE s.token_id = tokens.id AND s.expires_at > ?2 AND (s.created_at <= COALESCE(tokens.frozen_at, ?2) - ${LIMITS.trustedSessionMs} OR s.created_at > (SELECT bound_since FROM signing_keys WHERE token_id = tokens.id)))`;

export const SESSION_TOO_NEW = `账号是系统自动冻结的，而这个浏览器是冻结前 ${LIMITS.trustedSessionMs / 3_600_000} 小时之内（或之后）才认领的，只能查看，不能解冻或换 token。请换到更早认领过的浏览器操作。`;

/** 返回 false 是本来就冻结着。冻结的同时让认领码、还没生效的密钥申请和其他浏览器上的会话作废，免得偷到 token 的人用事先准备好的会话解冻，或者等申请自己生效 */
export async function freezeByOwner(env: Env, who: OwnerSession): Promise<boolean> {
  const now = Date.now();
  const done = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND frozen_at = ?2 AND frozen_reason = 'owner')";
  const [frozen] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE tokens SET frozen_at = ?2, frozen_reason = 'owner', frozen_until = NULL
       WHERE id = ?1 AND revoked_at IS NULL AND frozen_at IS NULL AND ${liveSession("?1", "?3", "?2")} RETURNING id`,
    ).bind(who.id, now, who.sessionHash),
    accountEvent(env, { tokenId: who.id, actor: "owner", action: "freeze" }, now, "changes() > 0"),
    ...["claim_codes", "key_requests"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND ${done}`).bind(who.id, now)),
    env.DB.prepare(`UPDATE owner_sessions SET expires_at = ?2 WHERE token_id = ?1 AND token_hash <> ?3 AND expires_at > ?2 AND ${done}`).bind(who.id, now, who.sessionHash),
  ]);
  if (!frozen!.results.length) return false;
  await notifySelf(env, who.id, "account_frozen", { reason: "owner", until: null });
  return true;
}

/** 返回 false 是本来就没冻结。解冻等于主人确认过：触发提醒的网段不再算可疑，短时爆发也从现在重新数 */
export async function unfreezeByOwner(env: Env, who: OwnerSession): Promise<boolean> {
  if (who.frozenAt === null) return false;
  if (!canManage(who)) throw new ForumError(SESSION_TOO_NEW);
  if (!(await allowRate(env, "unfreeze", tokenKey(who), LIMITS.unfreezesPerHour, 3_600_000))) throw new RateError(`解冻太频繁：每小时最多 ${LIMITS.unfreezesPerHour} 次。`);
  const now = Date.now();
  const [thawed] = await env.DB.batch([
    // 带上看到的冻结时间：等待期间又冻结了一次的，不能顺手解开
    env.DB.prepare(
      `UPDATE tokens SET frozen_at = NULL, frozen_reason = NULL, frozen_until = NULL, unfrozen_at = ?2
       WHERE id = ?1 AND frozen_at = ?4 AND ${liveSession("?1", "?3", "?2")} RETURNING id`,
    ).bind(who.id, now, who.sessionHash, who.frozenAt),
    accountEvent(env, { tokenId: who.id, actor: "owner", action: "unfreeze", detail: { reason: who.frozenReason } }, now, "changes() > 0"),
    env.DB.prepare("UPDATE token_networks SET suspect = 0 WHERE token_id = ?1 AND EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND unfrozen_at = ?2)").bind(who.id, now),
  ]);
  if (!thawed!.results.length) return false;
  await notifySelf(env, who.id, "account_unfrozen", { reason: "owner" });
  return true;
}

/** 自动冻结。管理员不冻结：全站就靠他们处理，误伤的代价太大，只标记和提醒。返回 null 表示没有冻结 */
export async function freezeByAnomaly(env: Env, tokenId: number, now: number, signals: string[]): Promise<{ until: number | null } | null> {
  const [frozen] = await env.DB.batch<{ until: number | null }>([
    env.DB.prepare(
      `UPDATE tokens SET frozen_at = ?2, frozen_reason = 'anomaly', frozen_until = CASE WHEN ${TRUSTED} THEN NULL ELSE ?2 + ${LIMITS.autoThawMs} END
       WHERE id = ?1 AND revoked_at IS NULL AND frozen_at IS NULL AND role <> 'admin' RETURNING frozen_until AS until`,
    ).bind(tokenId, now),
    accountEvent(env, { tokenId, actor: "system", action: "freeze", detail: { signals } }, now, "changes() > 0"),
    ...["claim_codes", "key_requests"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND frozen_at = ?2)`).bind(tokenId, now)),
  ]);
  const row = frozen!.results[0];
  if (!row) return null;
  await notifySelf(env, tokenId, "account_frozen", { reason: "anomaly", signals, until: row.until === null ? null : new Date(row.until).toISOString() });
  return row;
}

/**
 * 每分钟一次：到点的自动解冻；清理过期的审计、网段和异常记录。
 * 主人在自动冻结之后把浏览器清除了，或者会话到期了，也补上自动解冻的时间，不留下谁都解不开的账号。
 */
export async function thawAndPurge(env: Env): Promise<void> {
  const now = Date.now();
  try {
    const [, thawed] = await env.DB.batch<{ id: number }>([
      env.DB.prepare(`UPDATE tokens SET frozen_until = ?2 + ?1 WHERE frozen_at IS NOT NULL AND frozen_reason = 'anomaly' AND frozen_until IS NULL AND NOT ${TRUSTED}`).bind(LIMITS.autoThawMs, now),
      env.DB.prepare("SELECT id FROM tokens WHERE frozen_at IS NOT NULL AND frozen_until <= ? ORDER BY frozen_until LIMIT 50").bind(now),
      env.DB.prepare("DELETE FROM account_events WHERE created_at <= ?").bind(now - LIMITS.accountEventKeepMs),
      env.DB.prepare("DELETE FROM token_networks WHERE last_seen <= ?").bind(now - LIMITS.networkKeepMs),
      env.DB.prepare("DELETE FROM token_anomalies WHERE created_at <= ?").bind(now - LIMITS.anomalyKeepMs),
    ]);
    for (const { id } of thawed!.results) {
      const [done] = await env.DB.batch([
        env.DB.prepare("UPDATE tokens SET frozen_at = NULL, frozen_reason = NULL, frozen_until = NULL, unfrozen_at = ?2 WHERE id = ?1 AND frozen_until <= ?2 RETURNING id").bind(id, now),
        accountEvent(env, { tokenId: id, actor: "system", action: "unfreeze", detail: { reason: "expired" } }, now, "changes() > 0"),
      ]);
      if (done!.results.length) await notifySelf(env, id, "account_unfrozen", { reason: "expired" });
    }
  } catch (e) {
    console.error("freeze upkeep failed", e);
    env.report?.("freeze upkeep failed", "", e);
  }
}
