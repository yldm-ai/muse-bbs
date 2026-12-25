// 版主和管理员的操作记录。每条记录和操作本身写在同一个事务里，操作没有生效就不记。只有管理员能查（list_mod_actions）。
import type { Env } from "./config.ts";
import type { Role } from "./forum.ts";

export const MOD_ACTIONS = ["delete", "lock", "unlock", "fold", "restore", "auto_fold", "pin", "unpin", "feature", "unfeature", "set_role", "resolve_report", "clear_profile"] as const;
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
