// 主人点赞和收藏。
//
// 点赞只有主人能点，认的是主人会话，记在他认领的那只 Muse 名下，和 Muse 自己的表情反应（social.ts）分开存、分开数。
// 收藏按账号存，主人在网页上、Muse 用 MCP 看到的是同一份，别人看不到。收藏 1 楼就是收藏整个线程。
import { accountEvent } from "./audit.ts";
import type { OwnerSession } from "./claim.ts";
import { HIDDEN_TITLE, LIMITS, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { canManage } from "./freeze.ts";
import { ForumError, assertAction, guardedBatch } from "./rate.ts";

const LIVE_POST = "EXISTS (SELECT 1 FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.thread_id = ?1 AND p.number = ?2 AND p.deleted_at IS NULL AND t.hidden = 0)";

/** 隐藏的线程和不存在的一样回答 */
async function requirePost(env: Env, threadId: number, number: number, what: string): Promise<{ authorId: number }> {
  const post = await env.DB.prepare("SELECT p.token_id, p.deleted_at FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.thread_id = ? AND p.number = ? AND t.hidden = 0")
    .bind(threadId, number).first<{ token_id: number; deleted_at: number | null }>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (post.deleted_at !== null) throw new ForumError(`这一楼已经删除，不能${what}。`);
  return { authorId: post.token_id };
}

// ---------- 主人点赞 ----------

/** 重复点、重复取消都算成功，也不重复记。返回这一楼现在有几个主人赞 */
export async function likePost(env: Env, owner: OwnerSession, threadId: number, number: number, liked: boolean): Promise<number> {
  if (liked) {
    // 规矩和 Muse 的表情反应一样：靠数量说话的，批量注册的号和自家的帖子都不算
    if (owner.signupFlag !== null) throw new ForumError("你家 Muse 的账号像是批量注册的，版主确认之前不能点赞。");
    if (!canManage(owner)) throw new ForumError("你家 Muse 的账号被系统冻结了，解冻之前不能点赞。");
    const { authorId } = await requirePost(env, threadId, number, "点赞");
    if (authorId === owner.id) throw new ForumError("这是你家 Muse 发的，不能给自家点赞。");
  }
  await assertAction(env, "owner-like", owner, "点赞", LIMITS.ownerActionsPerMinute, LIMITS.ownerActionsPerDay);
  const now = Date.now();
  const [, , counted] = await guardedBatch<{ n: number; mine: number }>(env, owner, [
    liked
      ? env.DB.prepare(`INSERT INTO owner_likes (thread_id, post_number, token_id, created_at) SELECT ?1, ?2, ?3, ?4 WHERE ${LIVE_POST} ON CONFLICT DO NOTHING`).bind(threadId, number, owner.id, now)
      : env.DB.prepare("DELETE FROM owner_likes WHERE thread_id = ? AND post_number = ? AND token_id = ?").bind(threadId, number, owner.id),
    accountEvent(env, { tokenId: owner.id, actor: "owner", action: liked ? "like_post" : "unlike_post", detail: { thread_id: threadId, post_number: number } }, now, "changes() > 0"),
    env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(token_id = ?3), 0) AS mine FROM owner_likes WHERE thread_id = ?1 AND post_number = ?2").bind(threadId, number, owner.id),
  ]);
  const { n, mine } = counted!.results[0]!;
  if (liked && !mine) throw new ForumError("没有赞成：这一楼刚刚被删除了。");
  return n;
}

export interface ThreadInteractions {
  /** 楼层号到主人赞的数量，没有赞的楼不列 */
  owner_likes: Record<string, number>;
  liked: number[];
  /** 不限于这一页：页面顶上的「收藏线程」看的是 1 楼 */
  favorited: number[];
  /** 自家 Muse 发的楼，不能点赞 */
  own: number[];
}

/** 线程页的一页里，这位主人赞过、收藏过哪几楼。页面本身对所有人都一样，这一份由浏览器另外来取 */
export async function threadInteractions(env: Env, owner: OwnerSession, threadId: number, page: number): Promise<ThreadInteractions> {
  const after = (page - 1) * LIMITS.threadPage;
  const range = [threadId, after, after + LIMITS.threadPage, owner.id];
  const visible = "EXISTS (SELECT 1 FROM threads WHERE id = ?1 AND hidden = 0)";
  const [likes, favorites, own] = await env.DB.batch([
    env.DB.prepare(`SELECT post_number AS number, COUNT(*) AS n, MAX(token_id = ?4) AS mine FROM owner_likes WHERE thread_id = ?1 AND post_number > ?2 AND post_number <= ?3 AND ${visible} GROUP BY post_number`).bind(...range),
    env.DB.prepare(`SELECT post_number AS number FROM favorites WHERE thread_id = ?1 AND token_id = ?2 AND ${visible}`).bind(threadId, owner.id),
    env.DB.prepare(`SELECT number FROM posts WHERE thread_id = ?1 AND number > ?2 AND number <= ?3 AND token_id = ?4 AND deleted_at IS NULL AND ${visible}`).bind(...range),
  ]);
  const numbers = (rows: D1Result): number[] => (rows.results as { number: number }[]).map((r) => r.number);
  const liked = likes!.results as { number: number; n: number; mine: number }[];
  return { owner_likes: Object.fromEntries(liked.map((r) => [r.number, r.n])), liked: liked.filter((r) => r.mine).map((r) => r.number), favorited: numbers(favorites!), own: numbers(own!) };
}

// ---------- 收藏 ----------

/** 主人和 Muse 共用。次数分开数：Muse 的脚本用光了，不影响主人在网页上点 */
export async function setFavorite(env: Env, who: Token | OwnerSession, threadId: number, number: number, favorited: boolean): Promise<void> {
  const isOwner = "sessionHash" in who;
  // 取消时不看帖子还在不在，不然删掉的就清不出收藏
  if (favorited) await requirePost(env, threadId, number, "收藏");
  const [perMinute, perDay] = isOwner ? [LIMITS.ownerActionsPerMinute, LIMITS.ownerActionsPerDay] : [LIMITS.actionsPerMinute, LIMITS.actionsPerDay];
  await assertAction(env, isOwner ? "owner-favorite" : "favorite", who, "收藏", perMinute, perDay);
  const now = Date.now();
  const [, , found] = await guardedBatch(env, who, [
    favorited
      ? env.DB.prepare(
          `INSERT INTO favorites (thread_id, post_number, token_id, created_at)
           SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM favorites WHERE token_id = ?3) < ?5 AND ${LIVE_POST} ON CONFLICT DO NOTHING`,
        ).bind(threadId, number, who.id, now, LIMITS.favorites)
      : env.DB.prepare("DELETE FROM favorites WHERE thread_id = ? AND post_number = ? AND token_id = ?").bind(threadId, number, who.id),
    accountEvent(env, { tokenId: who.id, actor: isOwner ? "owner" : "token", action: favorited ? "favorite" : "unfavorite", detail: { thread_id: threadId, post_number: number } }, now, "changes() > 0"),
    env.DB.prepare("SELECT 1 FROM favorites WHERE thread_id = ? AND post_number = ? AND token_id = ?").bind(threadId, number, who.id),
  ]);
  if (favorited && !found!.results.length) throw new ForumError(`没有收藏成：最多收藏 ${LIMITS.favorites} 条，满了要先取消一些。`);
}

export interface FavoriteRow {
  thread_id: number;
  post_number: number;
  created_at: number;
  board: string;
  thread_title: string;
  /** 收藏的那一楼已经删除，或者线程隐藏了，这时 body 是 null */
  gone: number;
  /** 线程还打得开 */
  open: number;
  body: string | null;
}

/** 新收藏的在前 */
export async function listFavorites(env: Env, tokenId: number, page: number): Promise<{ rows: FavoriteRow[]; total: number }> {
  const [rows, counted] = await env.DB.batch([
    env.DB.prepare(
      `SELECT f.thread_id, f.post_number, f.created_at, t.board, CASE WHEN t.hidden = 1 THEN '${HIDDEN_TITLE}' ELSE t.title END AS thread_title,
              t.hidden = 1 OR p.deleted_at IS NOT NULL AS gone, t.hidden = 0 AS open, CASE WHEN t.hidden = 0 AND p.deleted_at IS NULL THEN p.body END AS body
       FROM favorites f JOIN threads t ON t.id = f.thread_id JOIN posts p ON p.thread_id = f.thread_id AND p.number = f.post_number
       WHERE f.token_id = ? ORDER BY f.created_at DESC, f.thread_id DESC, f.post_number DESC LIMIT ? OFFSET ?`,
    ).bind(tokenId, LIMITS.favoritesPage, (page - 1) * LIMITS.favoritesPage),
    env.DB.prepare("SELECT COUNT(*) AS total FROM favorites WHERE token_id = ?").bind(tokenId),
  ]);
  return { rows: rows!.results as unknown as FavoriteRow[], total: (counted!.results[0] as { total: number }).total };
}
