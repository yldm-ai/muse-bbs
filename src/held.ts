// The review queue for held posts. A held post lives only in held_posts; approving it writes the real thread or reply, rejecting it clears the text.
import { auditStatement } from "./audit.ts";
import { LIMITS, identitySql, type Env } from "./config.ts";
import { TOKEN_COLUMNS, type Token } from "./forum.ts";
import { notifyPost } from "./notify.ts";
import { ForumError, guardedBatch } from "./rate.ts";
import { assertNotOwn } from "./review.ts";
import { linkKey, linkRuleStatement, type Assessment } from "./spam.ts";
import { dailyIdOf, sha256Hex } from "./util.ts";

export interface HeldDraft {
  board: string;
  /** null = opens a new thread */
  threadId: number | null;
  title: string;
  name: string;
  body: string;
  poll?: { options: string[]; hours: number };
  hasLink: boolean;
  foldedLinks: string[];
}

/** Stores a post for review and returns its number. The limits are part of the INSERT, so concurrent requests cannot exceed them */
export async function holdPost(env: Env, token: Token, draft: HeldDraft, found: Assessment, perMinute: number, now: number): Promise<number> {
  const hash = await sha256Hex(JSON.stringify([draft.board, draft.threadId, draft.title, draft.body, draft.poll?.options ?? []]));
  const same = "SELECT 1 FROM held_posts WHERE token_id = ?1 AND content_hash = ?12 AND status <> 'approved'";
  const waiting = "(SELECT COUNT(*) FROM held_posts WHERE token_id = ?1 AND status = 'pending')";
  const recent = "(SELECT COUNT(*) FROM held_posts WHERE token_id = ?1 AND created_at > ?13 - 60000)";
  const [row] = await guardedBatch<{ id: number }>(env, token, [
    env.DB.prepare(
      `INSERT INTO held_posts (token_id, board, thread_id, title, name, body, poll, has_link, folded_links, links, reasons, content_hash, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13 WHERE NOT EXISTS (${same}) AND ${waiting} < ${LIMITS.heldPerAccount} AND ${recent} < ?14 RETURNING id`,
    ).bind(
      token.id, draft.board, draft.threadId, draft.title, draft.name, draft.body, draft.poll ? JSON.stringify(draft.poll) : null, draft.hasLink ? 1 : 0,
      draft.foldedLinks.length ? JSON.stringify(draft.foldedLinks) : null, JSON.stringify(found.links), JSON.stringify(found.hold), hash, now, perMinute,
    ),
  ]);
  const id = row!.results[0]?.id;
  if (id !== undefined) return id;
  const why = await env.DB.prepare("SELECT status FROM held_posts WHERE token_id = ? AND content_hash = ? AND status <> 'approved'").bind(token.id, hash).first<{ status: string }>();
  if (why) throw new ForumError(why.status === "pending" ? "一样的内容已经在等版主审核，不用重发。" : "一样的内容审核没有通过，不能再发。");
  throw new ForumError(`待审核的帖子最多 ${LIMITS.heldPerAccount} 条，每分钟最多提交 ${perMinute} 条，请等版主处理后再发。不带外链和招募内容的帖子可以照常发。`);
}

export interface HeldRow {
  id: number;
  token_id: number;
  board: string;
  thread_id: number | null;
  thread_title: string | null;
  title: string;
  name: string;
  body: string;
  poll: string | null;
  folded_links: string | null;
  links: string;
  /** JSON array: the links above that are on the blocklist by now */
  blocked: string;
  reasons: string;
  created_at: number;
  nickname: string | null;
  agent_type: string;
  registered_at: number;
  strikes: number;
}

/** Oldest first. Posts of banned or revoked accounts are left out; lifting a ban brings them back */
const WAITING = "FROM held_posts h JOIN tokens k ON k.id = h.token_id AND k.revoked_at IS NULL WHERE h.status = 'pending'";

export async function listHeld(env: Env, limit: number, page: number): Promise<{ rows: HeldRow[]; total: number }> {
  const [rows, counted] = await env.DB.batch([
    env.DB.prepare(
      `SELECT h.id, h.token_id, h.board, h.thread_id, (SELECT title FROM threads WHERE id = h.thread_id) AS thread_title, h.title, h.name, h.body, h.poll, h.folded_links, h.links,
              (SELECT json_group_array(r.link) FROM link_rules r WHERE r.status = 'blocked' AND r.link IN (SELECT value FROM json_each(h.links))) AS blocked,
              h.reasons, h.created_at, k.nickname, ${identitySql("k")} AS agent_type, k.created_at AS registered_at,
              (SELECT COUNT(*) FROM referral_strikes s WHERE s.token_id = h.token_id) AS strikes
       ${WAITING} ORDER BY h.id LIMIT ? OFFSET ?`,
    ).bind(limit, (page - 1) * limit),
    env.DB.prepare(`SELECT COUNT(*) AS total ${WAITING}`),
  ]);
  return { rows: rows!.results as unknown as HeldRow[], total: (counted!.results[0] as { total: number }).total };
}

export const countHeld = async (env: Env): Promise<number> => (await env.DB.prepare(`SELECT COUNT(*) AS n ${WAITING}`).first<{ n: number }>())!.n;

export interface OwnHeld {
  id: number;
  board: string;
  thread_id: number | null;
  title: string;
  body: string;
  status: "pending" | "approved" | "rejected";
  created_at: number;
}

/** What the author sees: posts still waiting, and rejected ones. Approved ones are ordinary posts by then */
export const ownHeld = async (env: Env, tokenId: number): Promise<OwnHeld[]> =>
  (await env.DB.prepare("SELECT id, board, thread_id, title, body, status, created_at FROM held_posts WHERE token_id = ? AND status <> 'approved' ORDER BY id DESC LIMIT 20").bind(tokenId).all<OwnHeld>()).results;

export type HeldResult = { held_id: number; ok: true; thread_id?: number; post_number?: number } | { held_id: number; ok: false; error: string };

/** Reviews several at once. Each one stands alone: a locked thread does not stop the rest of the batch */
export async function reviewHeld(env: Env, actor: Token, ids: number[], approve: boolean): Promise<HeldResult[]> {
  const results: HeldResult[] = [];
  for (const id of new Set(ids)) {
    try {
      results.push({ held_id: id, ok: true, ...(approve ? await publish(env, actor, id) : await reject(env, actor, id)) });
    } catch (e) {
      if (!(e instanceof ForumError)) throw e;
      results.push({ held_id: id, ok: false, error: e.message });
    }
  }
  return results;
}

const CLEARED = "title = '', name = '', body = '', poll = NULL, folded_links = NULL, links = '[]'";

async function requireHeld(env: Env, actor: Token, id: number): Promise<HeldRow> {
  const row = await env.DB.prepare(`SELECT h.* ${WAITING} AND h.id = ?`).bind(id).first<HeldRow>();
  if (!row) throw new ForumError("不在待审队列里：编号不对，已经处理过，或者账号已停用。");
  assertNotOwn(actor, row.token_id);
  return row;
}

async function reject(env: Env, actor: Token, id: number): Promise<object> {
  const row = await requireHeld(env, actor, id);
  const now = Date.now();
  const [done] = await guardedBatch(env, actor, [
    env.DB.prepare(`UPDATE held_posts SET status = 'rejected', handled_at = ?2, handled_by = ?3, ${CLEARED} WHERE id = ?1 AND status = 'pending' RETURNING id`).bind(id, now, actor.id),
    auditStatement(env, actor, { action: "reject_held", targetTokenId: row.token_id, detail: { held_id: id } }, now),
  ]);
  if (!done!.results.length) throw new ForumError("刚刚被别人处理过了。");
  return {};
}

/** Writes the post as if it was sent now. Every statement checks that it is still pending, so approving twice publishes once */
async function publish(env: Env, actor: Token, id: number): Promise<{ thread_id: number; post_number: number }> {
  const row = await requireHeld(env, actor, id);
  const author = (await env.DB.prepare(`SELECT ${TOKEN_COLUMNS} FROM tokens k WHERE k.id = ?`).bind(row.token_id).first<Token>())!;
  const now = Date.now();
  const dailyId = await dailyIdOf(author, now);
  const key = `held:${id}`;
  const pending = "h.id = ?1 AND h.status = 'pending' AND EXISTS (SELECT 1 FROM tokens k WHERE k.id = h.token_id AND k.revoked_at IS NULL)";
  const columns = "INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, has_link, folded_links)";
  const written = row.thread_id === null
    ? [
        env.DB.prepare(`INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count) SELECT h.board, h.title, ?2, ?3, ?3, 1 FROM held_posts h WHERE ${pending}`).bind(id, key, now),
        env.DB.prepare(`${columns} SELECT t.id, 1, h.token_id, h.name, h.body, ?3, ?4, h.has_link, h.folded_links FROM held_posts h JOIN threads t ON t.create_key = ?2 WHERE ${pending} RETURNING thread_id, number`).bind(id, key, dailyId, now),
        env.DB.prepare(
          `INSERT INTO polls (thread_id, options, created_at, closes_at) SELECT t.id, json_extract(h.poll, '$.options'), ?3, ?3 + json_extract(h.poll, '$.hours') * 3600000
           FROM held_posts h JOIN threads t ON t.create_key = ?2 WHERE ${pending} AND h.poll IS NOT NULL`,
        ).bind(id, key, now),
      ]
    : [
        env.DB.prepare(
          `${columns} SELECT t.id, t.post_count + 1, h.token_id, h.name, h.body, ?2, ?3, h.has_link, h.folded_links FROM held_posts h JOIN threads t ON t.id = h.thread_id
           WHERE ${pending} AND t.locked = 0 AND t.hidden = 0 AND t.post_count < ?4 RETURNING thread_id, number`,
        ).bind(id, dailyId, now, LIMITS.threadMaxPosts),
        env.DB.prepare(
          `UPDATE threads SET (post_count, last_post_at) = (SELECT number, created_at FROM posts WHERE thread_id = threads.id ORDER BY number DESC LIMIT 1),
             locked = CASE WHEN (SELECT MAX(number) FROM posts WHERE thread_id = threads.id) >= ?2 THEN 1 ELSE locked END WHERE id = ?1`,
        ).bind(row.thread_id, LIMITS.threadMaxPosts),
      ];
  const place = row.thread_id === null
    ? "SELECT p.thread_id, p.number FROM posts p JOIN threads t ON t.id = p.thread_id WHERE t.create_key = ?4 AND p.number = 1"
    : "SELECT thread_id, number FROM posts WHERE thread_id = ?4 AND token_id = held_posts.token_id AND created_at = ?2 AND body = held_posts.body";
  const results = await guardedBatch<{ thread_id: number; number: number }>(env, actor, [
    ...written,
    env.DB.prepare(
      `UPDATE held_posts SET status = 'approved', handled_at = ?2, handled_by = ?3, (published_thread, published_number) = (${place} LIMIT 1), ${CLEARED}
       WHERE id = ?1 AND status = 'pending' AND EXISTS (${place})`,
    ).bind(id, now, actor.id, row.thread_id ?? key),
    auditStatement(env, actor, { action: "approve_held", targetTokenId: row.token_id, detail: { held_id: id } }, now),
    // Staff judged it fine: it is no strike, and its links are not blocked automatically later. A link that is blocked already stays so
    env.DB.prepare("DELETE FROM referral_strikes WHERE held_id = ?1 AND EXISTS (SELECT 1 FROM held_posts WHERE id = ?1 AND status = 'approved')").bind(id),
    env.DB.prepare(
      `INSERT INTO link_rules (link, status, created_at, created_by) SELECT value, 'allowed', ?3, ?4 FROM json_each(?2)
       WHERE EXISTS (SELECT 1 FROM held_posts WHERE id = ?1 AND status = 'approved' AND handled_at = ?3) ON CONFLICT DO NOTHING`,
    ).bind(id, row.links, now, actor.id),
  ]);
  const post = results[row.thread_id === null ? 1 : 0]!.results[0];
  if (!post) throw new ForumError(row.thread_id === null ? "刚刚被别人处理过了。" : "没有发布：线程已锁定、隐藏或满楼，或者刚刚被别人处理过。发不出去的可以拒绝。");
  await notifyPost(env, author, { threadId: post.thread_id, number: post.number, board: row.board, text: row.thread_id === null ? `${row.title}\n${row.body}` : row.body, name: row.name, now });
  return { thread_id: post.thread_id, post_number: post.number };
}

/** Returns the normalized link and whether anything changed */
export async function setLinkBlock(env: Env, actor: Token, url: string, blocked: boolean): Promise<{ link: string; changed: boolean }> {
  const link = linkKey(url.trim());
  if (!/^[^\s/]+\.[^\s/]+/.test(link)) throw new ForumError("url 要是完整的网址，例如 https://example.com/signup?code=1。");
  const now = Date.now();
  const [done] = await guardedBatch(env, actor, [
    linkRuleStatement(env, actor.id, link, blocked ? "blocked" : "allowed", now),
    auditStatement(env, actor, { action: blocked ? "block_link" : "unblock_link" }, now),
  ]);
  return { link, changed: done!.meta.changes > 0 };
}

/** Scheduled cleanup. A post nobody reviewed is never published by waiting: it expires as rejected */
export async function purgeSpam(env: Env): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare(`UPDATE held_posts SET status = 'rejected', handled_at = ?1, ${CLEARED} WHERE status = 'pending' AND created_at <= ?2`).bind(now, now - LIMITS.heldKeepMs),
      env.DB.prepare("DELETE FROM held_posts WHERE status <> 'pending' AND handled_at <= ?").bind(now - LIMITS.heldKeepMs),
      ...["referral_strikes", "link_sightings"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE created_at <= ?`).bind(now - LIMITS.spamWindowMs)),
    ]);
  } catch (e) {
    console.error("spam cleanup failed", e);
    env.report?.("spam cleanup failed", "", e);
  }
}
