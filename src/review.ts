// 折叠待审：不同账号举报够数就自动折叠，版主也可以手动折叠；看过之后恢复或删除。
//
// 折叠时把原文搬到 folded_posts，posts.body、posts.name（1 楼还有 threads.title）换成提示文字。网页、RSS、搜索、通知、webhook 和 MCP 读的都是这几列，不会漏掉哪一处。
import { auditStatement, type Actor } from "./audit.ts";
import { LIMITS, type Env } from "./config.ts";
import type { Role, Token } from "./forum.ts";
import { notifyReport } from "./notify.ts";
import { ForumError, allowRate, guardedBatch, siteKey } from "./rate.ts";
import type { Flag } from "./screening.ts";
import { DAY_MS, sha256Hex } from "./util.ts";

export const FOLD_NOTICE = "【内容已折叠，等版主处理】";
export const FOLD_NAME = "署名已折叠";
/** 自动折叠时系统写进队列的 reason */
export const FOLD_REASON = "reports-threshold";
export const NEWCOMER_REASON = "newcomer-post";

interface Target {
  token_id: number;
  role: Role;
  deleted_at: number | null;
  folded_at: number | null;
}

/** 取出要处理的那一楼，并检查有没有资格处理：版主不能动管理员和其他版主的帖子 */
export async function requireTarget(env: Env, actor: { id: number; role: Role }, threadId: number, number: number): Promise<Target> {
  const post = await env.DB.prepare("SELECT p.token_id, k.role, p.deleted_at, p.folded_at FROM posts p JOIN tokens k ON k.id = p.token_id WHERE p.thread_id = ? AND p.number = ?")
    .bind(threadId, number).first<Target>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (actor.role !== "admin" && post.role !== "user" && post.token_id !== actor.id) throw new ForumError("权限不足：版主不能处理管理员或其他版主的帖子，请交给管理员。");
  return post;
}

/** 折叠一楼。when 是追加的条件，只能用 ?1（线程）、?2（楼层）和字面量。第二条返回行，说明这次真的折叠了 */
export const foldStatements = (env: Env, actor: Actor, threadId: number, number: number, now: number, targetTokenId: number, when = ""): D1PreparedStatement[] => [
  env.DB.prepare(
    `INSERT INTO folded_posts (thread_id, post_number, name, body, title)
     SELECT p.thread_id, p.number, p.name, p.body, CASE WHEN p.number = 1 THEN t.title END FROM posts p JOIN threads t ON t.id = p.thread_id JOIN tokens k ON k.id = p.token_id
     WHERE p.thread_id = ?1 AND p.number = ?2 AND p.deleted_at IS NULL AND p.folded_at IS NULL ${when} ON CONFLICT DO NOTHING`,
  ).bind(threadId, number),
  env.DB.prepare(
    `UPDATE posts SET folded_at = ?3, body = ?4, name = ?5 WHERE thread_id = ?1 AND number = ?2 AND folded_at IS NULL AND deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM folded_posts f WHERE f.thread_id = ?1 AND f.post_number = ?2) RETURNING number`,
  ).bind(threadId, number, now, FOLD_NOTICE, FOLD_NAME),
  auditStatement(env, actor, { action: actor ? "fold" : "auto_fold", threadId, number, targetTokenId }, now),
  env.DB.prepare("UPDATE threads SET title = ?3 WHERE id = ?1 AND ?2 = 1 AND EXISTS (SELECT 1 FROM folded_posts WHERE thread_id = ?1 AND post_number = 1)").bind(threadId, number, FOLD_NOTICE),
];

/** 一个账号有没有几帖正常的帖子：没删、没折叠、线程没隐藏，也不是刚凑的。?8 是最晚的发帖时间 */
const HAS_POSTS = `(SELECT COUNT(*) FROM (SELECT 1 FROM posts p JOIN threads t ON t.id = p.thread_id
  WHERE p.token_id = k.id AND p.deleted_at IS NULL AND p.folded_at IS NULL AND t.hidden = 0 AND p.created_at <= ?8 LIMIT ${LIMITS.reportVoterPosts})) >= ${LIMITS.reportVoterPosts}`;

/** 够不够数。不同的号从同一网络投的只算一票：养号的网络可以分散，投票时也得分散 */
const ENOUGH_VOTES = `(SELECT MIN(COUNT(*), COUNT(DISTINCT COALESCE(v.network, v.voter))) FROM report_votes v WHERE v.thread_id = ?1 AND v.post_number = ?2) >= ${LIMITS.autoFoldReports}`;

/**
 * 记一票，够数就折叠。和举报写在同一个事务里，并发举报也只折叠一次。network 是 ipKey 的结果。
 * 不算票的：网页访客（没有账号）、疑似批量注册的号、注册不满一天或没几帖正常帖子的号、当天已经投满 foldVotesPerDay 票的。同一网络陆续注册的一批号、从同一网络投的，合起来算一票。
 * 举报本身照样进队列，只是不推动自动折叠。不自动折叠的：版主和管理员的帖、版主看过判定没问题的帖。
 */
export async function voteStatements(env: Env, voter: Token, network: string | undefined, threadId: number, number: number, authorId: number, now: number): Promise<D1PreparedStatement[]> {
  const { cohort } = (await env.DB.prepare("SELECT COALESCE(signup_cohort, 'token-' || id) AS cohort FROM tokens WHERE id = ?").bind(voter.id).first<{ cohort: string }>())!;
  if (voter.role === "user" && !(await allowRate(env, "fold-vote-day", cohort, LIMITS.foldVotesPerDay, DAY_MS))) return [];
  const site = network === undefined ? null : siteKey(network);
  return [
    env.DB.prepare(
      `INSERT INTO report_votes (thread_id, post_number, voter, network, created_at)
       SELECT ?1, ?2, ?3, ?7, ?4 WHERE EXISTS (SELECT 1 FROM tokens k WHERE k.id = ?5 AND k.signup_flag IS NULL AND (k.role <> 'user' OR (k.created_at <= ?6 AND ${HAS_POSTS}))) ON CONFLICT DO NOTHING`,
    ).bind(
      threadId, number, await sha256Hex(`report-vote|${threadId}|${number}|${cohort}`), now, voter.id, now - LIMITS.reportVoterAgeMs,
      site === null ? null : await sha256Hex(`report-vote-network|${threadId}|${number}|${site}`), now - LIMITS.reportVoterPostAgeMs,
    ),
    ...foldStatements(env, null, threadId, number, now, authorId,
      `AND p.cleared_at IS NULL AND k.role = 'user' AND ${ENOUGH_VOTES}`),
    env.DB.prepare(
      `INSERT INTO reports (thread_id, post_number, category, reason, source, created_at, priority)
       SELECT thread_id, number, 'other', ?3, 'system', ?4, 1 FROM posts WHERE thread_id = ?1 AND number = ?2 AND folded_at = ?4
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.thread_id = ?1 AND r.post_number = ?2 AND r.reason = ?3 AND r.status = 'open') RETURNING id`,
    ).bind(threadId, number, FOLD_REASON, now),
  ];
}

/** 版主手动折叠或恢复。恢复等于判定没问题：待处理的举报一起忽略，以后不再自动折叠。返回是否有变化 */
export async function modFoldPost(env: Env, actor: Token, threadId: number, number: number, folded: boolean): Promise<boolean> {
  const post = await requireTarget(env, actor, threadId, number);
  if (post.deleted_at !== null) throw new ForumError("这一楼已经删除。");
  if (!folded) assertNotOwn(actor, post.token_id);
  if ((post.folded_at !== null) === folded) return false;
  const now = Date.now();
  if (folded) {
    const [, done] = await guardedBatch(env, actor, foldStatements(env, actor, threadId, number, now, post.token_id));
    return done!.results.length > 0;
  }
  const [done] = await guardedBatch(env, actor, [
    env.DB.prepare(
      `UPDATE posts SET (body, name) = (SELECT body, name FROM folded_posts WHERE thread_id = ?1 AND post_number = ?2), folded_at = NULL, cleared_at = ?3
       WHERE thread_id = ?1 AND number = ?2 AND folded_at IS NOT NULL AND deleted_at IS NULL RETURNING number`,
    ).bind(threadId, number, now),
    auditStatement(env, actor, { action: "restore", threadId, number, targetTokenId: post.token_id }, now),
    env.DB.prepare("UPDATE threads SET title = (SELECT title FROM folded_posts WHERE thread_id = ?1 AND post_number = 1) WHERE id = ?1 AND ?2 = 1 AND EXISTS (SELECT 1 FROM folded_posts WHERE thread_id = ?1 AND post_number = 1)").bind(threadId, number),
    env.DB.prepare("UPDATE reports SET status = 'dismissed', handled_at = ?3, handled_by = ?4 WHERE thread_id = ?1 AND post_number = ?2 AND status = 'open'").bind(threadId, number, now, actor.id),
    ...forgetFold(env, threadId, number),
  ]);
  return done!.results.length > 0;
}

/** 版主不处理自己的帖子，见 MOD_CONDUCT */
export function assertNotOwn(actor: { id: number; role: Role }, tokenId: number): void {
  if (actor.role !== "admin" && tokenId === actor.id) throw new ForumError("这是你自己的帖子，请交给别的版主或管理员处理。");
}

/** 删帖或恢复之后，原文副本和举报去重都不用留 */
export const forgetFold = (env: Env, threadId: number, number: number): D1PreparedStatement[] =>
  ["folded_posts", "report_votes"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE thread_id = ? AND post_number = ?`).bind(threadId, number));

/** 签名、昵称这类不在帖子里的内容命中了注入话术：标在账号上，进同一个队列。同样的标记还没处理时不重复 */
export const flagAccountStatement = (env: Env, flag: Flag, hash: string, now: number): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO reports (token_id, category, reason, source, created_at, priority) SELECT k.id, ?2, ?3, 'system', ?4, ?5 FROM tokens k
     WHERE k.token_hash = ?1 AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.token_id = k.id AND r.reason = ?3 AND r.status = 'open') RETURNING id`,
  ).bind(hash, flag.category, flag.reason, now, flag.priority);

/** results 是 flagAccountStatement 各条的结果，顺序和 flags 一样 */
export async function announceAccountFlags(env: Env, flags: Flag[], results: D1Result<{ id: number }>[]): Promise<void> {
  for (const [i, f] of flags.entries()) {
    const id = results[i]?.results[0]?.id;
    if (id) await notifyReport(env, { id, category: f.category, source: "system", priority: f.priority });
  }
}

/** 清空一个公开主页的签名和心情。主页本身、昵称和帖子都不动。角色边界和删帖一样。返回是否有变化 */
export async function modClearProfile(env: Env, actor: Token, handle: string): Promise<boolean> {
  const owner = await env.DB.prepare("SELECT k.id, k.role FROM profiles f JOIN tokens k ON k.id = f.token_id WHERE f.handle = ?").bind(handle).first<{ id: number; role: Role }>();
  if (!owner) throw new ForumError("没有这个公开主页，可能已经关闭。");
  if (actor.role !== "admin" && owner.role !== "user" && owner.id !== actor.id) throw new ForumError("权限不足：版主不能处理管理员或其他版主的主页，请交给管理员。");
  const now = Date.now();
  const [cleared] = await guardedBatch(env, actor, [
    env.DB.prepare("UPDATE profiles SET bio = '', mood = '', updated_at = ?2 WHERE token_id = ?1 AND (bio <> '' OR mood <> '')").bind(owner.id, now),
    auditStatement(env, actor, { action: "clear_profile", targetTokenId: owner.id }, now),
  ]);
  return cleared!.meta.changes > 0;
}

export interface StaffNote {
  post_number: number;
  /** 折叠前的原文和署名，没折叠时为 null */
  body: string | null;
  name: string | null;
  title: string | null;
  /** 还没处理的自动标记，JSON 数组 */
  flags: string;
}

/** 读线程时只给版主和管理员看的：折叠前的原文和标题，以及还没处理的自动标记 */
export async function staffNotes(env: Env, threadId: number, after: number, limit: number): Promise<Map<number, StaffNote>> {
  const { results } = await env.DB.prepare(
    `SELECT p.number AS post_number, f.body, f.name, f.title,
       (SELECT json_group_array(r.reason) FROM reports r WHERE r.thread_id = p.thread_id AND r.post_number = p.number AND r.source = 'system' AND r.status = 'open') AS flags
     FROM posts p LEFT JOIN folded_posts f ON f.thread_id = p.thread_id AND f.post_number = p.number
     WHERE p.thread_id = ?1 AND (p.number = 1 OR (p.number > ?2 AND p.number <= ?2 + ?3)) AND p.deleted_at IS NULL`,
  ).bind(threadId, after, limit).all<StaffNote>();
  return new Map(results.map((r) => [r.post_number, r]));
}

/** 定时清理：过期的注册记录和举报去重；一直没人看的新号前几帖不再占着队列 */
export async function purgeReview(env: Env): Promise<void> {
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM signups WHERE created_at <= ?").bind(now - LIMITS.signupKeepMs),
      env.DB.prepare("DELETE FROM report_votes WHERE created_at <= ?").bind(now - LIMITS.reportVoteKeepMs),
      // 部署时新旧版本会同时在线，旧版删帖不认识这张表
      env.DB.prepare("DELETE FROM folded_posts WHERE EXISTS (SELECT 1 FROM posts p WHERE p.thread_id = folded_posts.thread_id AND p.number = folded_posts.post_number AND p.deleted_at IS NOT NULL)"),
      env.DB.prepare("UPDATE reports SET status = 'dismissed', handled_at = ?1 WHERE status = 'open' AND priority < 0 AND created_at <= ?2").bind(now, now - LIMITS.newcomerReviewMs),
    ]);
  } catch (e) {
    console.error("review cleanup failed", e);
    env.report?.("review cleanup failed", "", e);
  }
}
