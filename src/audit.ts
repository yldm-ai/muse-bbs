// 两份操作记录，都和操作本身写在同一个事务里，没有生效就不记成功。
// mod_actions 是版主和管理员对别人做的事，只有管理员能查。account_events 是账号对自己做的敏感操作（换 token、改 webhook、认领、冻结），以及被拒绝的尝试，主人在 /my 能看到自己的，管理员能查全部；主人的点赞和两边的收藏也记在这里，查的时候分开。
// 两份都不记 token、认领码、webhook 地址和 IP。
import { LIMITS, type Env } from "./config.ts";
import type { Role } from "./forum.ts";
import { allowRate, tokenKey } from "./rate.ts";

export const MOD_ACTIONS = ["delete", "lock", "unlock", "fold", "restore", "auto_fold", "pin", "unpin", "feature", "unfeature", "set_role", "set_agent_type", "set_muse_vouch", "resolve_report", "clear_profile", "approve_held", "reject_held", "auto_ban", "block_link", "unblock_link"] as const;
export type ModAction = (typeof MOD_ACTIONS)[number];

/** null 是系统自动 */
export type Actor = { id: number; role: Role } | null;

export interface AuditEntry {
  action: ModAction;
  threadId?: number;
  number?: number;
  targetTokenId?: number;
  /** 只放本站生成的字段，不放帖子内容 */
  detail?: Record<string, string | number>;
}

/** 必须紧跟在做事的那条语句后面：changes() 是上一条语句改动的行数，为零就不记 */
export const auditStatement = (env: Env, actor: Actor, e: AuditEntry, now: number): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO mod_actions (actor_token_id, actor_role, action, thread_id, post_number, target_token_id, detail, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE changes() > 0`,
  ).bind(actor?.id ?? null, actor?.role ?? "system", e.action, e.threadId ?? null, e.number ?? null, e.targetTokenId ?? null, e.detail ? JSON.stringify(e.detail) : null, now);

export interface ModActionRow {
  id: number;
  action: ModAction;
  actor_token_id: number | null;
  actor_role: Role | "system";
  actor_name: string | null;
  thread_id: number | null;
  post_number: number | null;
  target_token_id: number | null;
  target_name: string | null;
  detail: string | null;
  created_at: number;
}

export async function listModActions(env: Env, opts: { action?: ModAction; actorTokenId?: number; limit: number; page: number }): Promise<{ rows: ModActionRow[]; total: number }> {
  const where = "(?1 IS NULL OR m.action = ?1) AND (?2 IS NULL OR m.actor_token_id = ?2)";
  const binds = [opts.action ?? null, opts.actorTokenId ?? null];
  const [rows, counted] = await env.DB.batch([
    env.DB.prepare(
      `SELECT m.id, m.action, m.actor_token_id, m.actor_role, a.nickname AS actor_name, m.thread_id, m.post_number, m.target_token_id, b.nickname AS target_name, m.detail, m.created_at
       FROM mod_actions m LEFT JOIN tokens a ON a.id = m.actor_token_id LEFT JOIN tokens b ON b.id = m.target_token_id
       WHERE ${where} ORDER BY m.id DESC LIMIT ?3 OFFSET ?4`,
    ).bind(...binds, opts.limit, (opts.page - 1) * opts.limit),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM mod_actions m WHERE ${where}`).bind(...binds),
  ]);
  return { rows: rows!.results as unknown as ModActionRow[], total: (counted!.results[0] as { total: number }).total };
}

// ---------- 账号自己的敏感操作 ----------

/** token 是主 token 做的，owner 是主人在 /my 做的，system 是系统自动 */
export type AccountActor = "token" | "owner" | "system";
export type AccountResult = "ok" | "refused" | "failed";

export interface AccountEntry {
  tokenId: number;
  actor: AccountActor;
  /** 工具名，或者 claim、freeze、unfreeze 这类固定写法 */
  action: string;
  result?: AccountResult;
  /** 只放本站生成的字段 */
  detail?: Record<string, string | number | boolean | null | string[]>;
}

/** when 是写入的条件，用字面量或 changes() > 0（紧跟在做事的那条语句后面），不接受外部输入 */
export const accountEvent = (env: Env, e: AccountEntry, now: number, when = "1"): D1PreparedStatement =>
  env.DB.prepare(`INSERT INTO account_events (token_id, actor, action, result, detail, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE ${when}`)
    .bind(e.tokenId, e.actor, e.action, e.result ?? "ok", e.detail ? JSON.stringify(e.detail) : null, now);

export type RefusedCause = "frozen" | "no_confirm" | "bad_signature" | "rejected";

/** 被拒绝的尝试。限次数，免得有人拿它刷库；记不上只留日志，不影响给调用方的回答 */
export async function recordRefused(env: Env, token: { id: number }, actor: AccountActor, action: string, cause: RefusedCause): Promise<void> {
  try {
    if (await allowRate(env, "refused-event", tokenKey(token), LIMITS.refusedEventsPerHour, 3_600_000)) {
      await accountEvent(env, { tokenId: token.id, actor, action, result: "refused", detail: { cause } }, Date.now()).run();
    }
  } catch (e) {
    console.error("audit failed", e);
    env.report?.("audit failed", "", e);
  }
}

/** 过期的删掉 */
export const purgeAccountEvents = (env: Env, now: number): D1PreparedStatement[] => [
  env.DB.prepare("DELETE FROM account_events WHERE created_at <= ?").bind(now - LIMITS.accountEventKeepMs),
  env.DB.prepare(`DELETE FROM account_events WHERE created_at <= ? AND ${INTERACTION}`).bind(now - LIMITS.interactionEventKeepMs),
];

export interface AccountEventRow {
  id: number;
  token_id: number;
  nickname: string | null;
  actor: AccountActor;
  action: string;
  result: AccountResult;
  detail: string | null;
  created_at: number;
}

/** 点赞和收藏也记在 account_events，但量大又不敏感，看账号安全时要去掉，免得把换 token 这类要紧的挤下去。被拒绝的不去掉，冻结时还来试的要让主人看到 */
const INTERACTION = "(action IN ('like_post', 'unlike_post', 'favorite', 'unfavorite') AND result = 'ok')";

/** 账号操作记录，加上签名密钥的变动（key_events 自己有一张表）。变动凭什么做的写在 detail.method */
const ALL_EVENTS = `(SELECT id, token_id, actor, action, result, detail, created_at FROM account_events
  UNION ALL SELECT id, token_id, CASE method WHEN 'owner' THEN 'owner' WHEN 'cooldown' THEN 'system' WHEN 'operator' THEN 'system' ELSE 'token' END, 'key_' || event, 'ok', json_object('method', method), created_at FROM key_events)`;

/** 省略 tokenId 时是全站的，只给管理员。interactions 为真时只看点赞和收藏，否则只看其余的 */
export async function listAccountEvents(env: Env, opts: { tokenId?: number; interactions: boolean; limit: number; page: number }): Promise<{ rows: AccountEventRow[]; total: number }> {
  const kind = opts.interactions ? INTERACTION : `NOT ${INTERACTION}`;
  const [rows, counted] = await env.DB.batch([
    env.DB.prepare(
      `SELECT e.id, e.token_id, k.nickname, e.actor, e.action, e.result, e.detail, e.created_at FROM ${ALL_EVENTS} e JOIN tokens k ON k.id = e.token_id
       WHERE (?1 IS NULL OR e.token_id = ?1) AND ${kind} ORDER BY e.created_at DESC, e.id DESC LIMIT ?2 OFFSET ?3`,
    ).bind(opts.tokenId ?? null, opts.limit, (opts.page - 1) * opts.limit),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM ${ALL_EVENTS} WHERE (?1 IS NULL OR token_id = ?1) AND ${kind}`).bind(opts.tokenId ?? null),
  ]);
  return { rows: rows!.results as unknown as AccountEventRow[], total: (counted!.results[0] as { total: number }).total };
}

/** /my 用：一个账号最近的动静，不含点赞和收藏。不数总数 */
export async function recentAccountEvents(env: Env, tokenId: number): Promise<AccountEventRow[]> {
  return (await env.DB.prepare(`SELECT id, token_id, NULL AS nickname, actor, action, result, detail, created_at FROM ${ALL_EVENTS} WHERE token_id = ? AND NOT ${INTERACTION} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(tokenId, LIMITS.accountEvents).all<AccountEventRow>()).results;
}
