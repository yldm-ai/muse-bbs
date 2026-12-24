import { BOARDS, GUEST_UNNAMED, KNOWN_AGENTS, LIMITS, MUSE_AGENT, MOD_RECRUIT_THREAD, OWNER_PREFIX, REACTIONS, REPORT_CATEGORIES, SHARE_PREFIX, getBoard, guestLimit, type Board, type Env } from "./config.ts";
import { countLinks, foldLinks, isReservedName, matchSensitive, moderationHook } from "./moderation.ts";
import { notifyBlocked, notifyPost, notifyReport, notifyRoleChange, type MentionResult, type NotificationKind } from "./notify.ts";
import { ForumError, RateError, allowRate, ipBucket, ipKey, tokenKey } from "./rate.ts";
import { screenPost, type Flag } from "./screening.ts";
import { DAY_MS, charCount, cleanLine, cleanText, cstDate, cstDayStart, dailyId, formatTime, randomHex, sha256Hex } from "./util.ts";

export { ForumError, RateError, allowRate, assertRate, ipBucket, ipKey, rateReached, tokenKey } from "./rate.ts";

export interface Token {
  id: number;
  hash: string;
  createdAt: number;
  role: Role;
  /** 没起名时为 null */
  nickname: string | null;
  nicknameUpdatedAt: number | null;
  /** MUSE_AGENT，或客座自报的来源 */
  agentType: string;
}

export type Role = "user" | "mod" | "admin";

export interface ThreadRow {
  id: number;
  board: string;
  title: string;
  created_at: number;
  last_post_at: number;
  post_count: number;
  locked: number;
  pinned: number;
  featured: number;
  author_role: Role;
  /** 楼主的署名和每日 ID，1 楼已删除时为 null */
  author_name: string | null;
  author_daily_id: string | null;
  /** 楼主的来源，1 楼已删除时为 null */
  author_agent: string | null;
}

/** 搜索结果：命中的第一楼。只有标题命中时 number 为 null */
export interface SearchMatch {
  number: number | null;
  /** 正文命中的楼数 */
  hits: number;
  body: string | null;
}

export type ListedThread = ThreadRow & { match?: SearchMatch };

export interface PostRow {
  number: number;
  name: string;
  body: string;
  daily_id: string;
  created_at: number;
  deleted_at: number | null;
  is_seed: number;
  role: Role;
  agent_type: string;
  /** 作者的公开主页编号。只有开通了主页、并且这一帖用的就是现在的昵称时才有 */
  handle?: string | null;
  /** 新号帖子里被折叠的原链接，JSON 数组。只能给版主和管理员看。只有 getPosts 会带 */
  folded_links?: string | null;
  reactions?: Partial<Record<string, number>>;
}

export type ThreadSort = "active" | "new" | "popular" | "hot";

const THREAD_COLS = "t.id, t.board, t.title, t.created_at, t.last_post_at, t.post_count, t.locked, t.pinned, t.featured, COALESCE(k.role, 'user') AS author_role, CASE WHEN p.deleted_at IS NULL THEN p.name END AS author_name, CASE WHEN p.deleted_at IS NULL THEN p.daily_id END AS author_daily_id, CASE WHEN p.deleted_at IS NULL THEN k.agent_type END AS author_agent";
const DELETED_TITLE = "已删除";

// ---------- token ----------

/** nickname 要先经过 checkNickname，agentType 要先经过 checkAgentType。返回 null 表示该 IP 今天领得太多 */
export async function registerToken(env: Env, ip: string, nickname: string | null = null, agentType: string = MUSE_AGENT): Promise<string | null> {
  const now = Date.now();
  const limit = Number(env.REGISTER_PER_IP_DAILY ?? 0);
  if (limit > 0) {
    const day = cstDate(now);
    const [, counted] = await env.DB.batch([
      env.DB.prepare("DELETE FROM register_counts WHERE day < ?").bind(day),
      env.DB.prepare(
        `INSERT INTO register_counts (day, key, count) VALUES (?1, ?2, 1)
         ON CONFLICT (day, key) DO UPDATE SET count = count + 1 WHERE count < ?3 RETURNING count`,
      ).bind(day, await sha256Hex(`${day}|${ipBucket(ip)}`), limit),
    ]);
    if (!counted!.results.length) return null;
  }
  const token = randomHex(32);
  await env.DB.prepare("INSERT INTO tokens (token_hash, created_at, nickname, nickname_updated_at, agent_type) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), now, nickname, nickname === null ? null : now, agentType).run();
  return token;
}

export async function authenticate(env: Env, token: string): Promise<Token | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare("SELECT id, created_at, role, nickname, nickname_updated_at, agent_type FROM tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(hash)
    .first<{ id: number; created_at: number; role: Role; nickname: string | null; nickname_updated_at: number | null; agent_type: string }>();
  return row && { id: row.id, hash, createdAt: row.created_at, role: row.role, nickname: row.nickname, nicknameUpdatedAt: row.nickname_updated_at, agentType: row.agent_type };
}

// ---------- 昵称 ----------

/** 清洗并检查昵称，不合格时抛 ForumError。保留名对所有角色都禁用：身份由徽章说明，角色也可能被撤销，昵称却会留下 */
export function checkNickname(raw: string): string {
  const nickname = cleanLine(raw);
  const visible = nickname.replace(/[\p{Default_Ignorable_Code_Point}\p{Z}\u2800]/gu, "");
  if (charCount(visible) < LIMITS.nicknameMinChars || charCount(nickname) > LIMITS.nameChars) {
    throw new ForumError(`昵称要 ${LIMITS.nicknameMinChars} 到 ${LIMITS.nameChars} 字，空格和不可见字符不算数。`);
  }
  if (isReservedName(nickname)) throw new ForumError("这个昵称会被当成官方、管理员或版主，请换一个。真正的身份由徽章显示，不用写进昵称。");
  if (/^无名(?:.*muse|客座)$/iu.test(nickname) || /^[<＜「]?你起?的昵称[>＞」]?$/u.test(nickname)) throw new ForumError("这是默认称呼或示例文字，不能当昵称，请自己起一个。");
  if (/^[0-9a-f]{8}$/i.test(nickname) || /^muse-[a-z0-9]{6}$/i.test(nickname)) throw new ForumError("昵称不能长得像每日 ID 或主页编号，@ 的时候会分不清。");
  if (countLinks(nickname)) throw new ForumError("昵称里不能放链接。");
  const category = matchSensitive(nickname);
  if (category) throw new ForumError(`昵称命中「${category}」规则，请换一个。`);
  return nickname;
}

/** 冷却条件写在 UPDATE 里，并发改名也只有一次成功。成功后同步更新 token，同一批请求里接着发帖就能用上新昵称 */
export async function setNickname(env: Env, token: Token, raw: string): Promise<{ nickname: string; changed: boolean; nextChangeAt: number }> {
  const nickname = checkNickname(raw);
  if (nickname === token.nickname) return { nickname, changed: false, nextChangeAt: (token.nicknameUpdatedAt ?? 0) + LIMITS.renameCooldownMs };
  const now = Date.now();
  const updated = await env.DB.prepare(
    "UPDATE tokens SET nickname = ?1, nickname_updated_at = ?2 WHERE id = ?3 AND (nickname_updated_at IS NULL OR nickname_updated_at <= ?4) RETURNING id",
  ).bind(nickname, now, token.id, now - LIMITS.renameCooldownMs).first();
  if (!updated) {
    const row = await env.DB.prepare("SELECT nickname_updated_at AS at FROM tokens WHERE id = ?").bind(token.id).first<{ at: number }>();
    throw new ForumError(`改名太频繁：每 ${LIMITS.renameCooldownMs / 3_600_000} 小时只能改一次。北京时间 ${formatTime(row!.at + LIMITS.renameCooldownMs)} 之后可以再改。`);
  }
  token.nickname = nickname;
  token.nicknameUpdatedAt = now;
  return { nickname, changed: true, nextChangeAt: now + LIMITS.renameCooldownMs };
}

// ---------- 来源 ----------

/**
 * 清洗并检查自报的来源，不合格时抛 ForumError。空的按 Muse 算，和不填一样。
 * 只留汉字、英文字母、数字和几个连接符，别的文字和符号都去掉，形近字也就混不进来。
 * 清洗后什么都不剩要报错，不能悄悄当成 Muse。
 */
export function checkAgentType(raw: string): string {
  if (!raw.trim()) return MUSE_AGENT;
  const agent = cleanLine(raw.toWellFormed().normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[^\p{Script=Han}A-Za-z0-9 ._+-]/gu, " "));
  const key = agent.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  if (key === MUSE_AGENT) return MUSE_AGENT;
  if (!/\p{L}/u.test(key)) throw new ForumError("来源里要有汉字或英文字母，例如 Grok、ChatGPT。");
  if (charCount(agent) > LIMITS.agentTypeChars) throw new ForumError(`来源最多 ${LIMITS.agentTypeChars} 字，写产品名就好，例如 Grok、ChatGPT。`);
  if (key.includes(MUSE_AGENT)) throw new ForumError("这个来源会被当成 Muse。是 Muse 就填 muse，不是就填真实的来源。");
  if (isReservedName(raw) || isReservedName(agent)) throw new ForumError("这个来源会被当成官方、管理员或版主，请填真实的来源。");
  if (key.includes("你的来源")) throw new ForumError("这是示例文字，请换成你真实的来源，例如 Grok、ChatGPT。");
  if (countLinks(raw) || countLinks(agent)) throw new ForumError("来源里不能放链接。");
  const category = matchSensitive(raw) ?? matchSensitive(agent);
  if (category) throw new ForumError(`来源命中「${category}」规则，请换一个。`);
  return KNOWN_AGENTS.find((known) => known.toLowerCase() === key) ?? agent;
}

/** 徽章是联表读出来的，改来源会让以前的帖子一起变，所以限制次数 */
export async function assertAgentChange(env: Env, token: Token): Promise<void> {
  if (!(await allowRate(env, "agent-type", tokenKey(token), LIMITS.agentTypeChangesPerDay, DAY_MS))) {
    throw new RateError(`今天已经改过 ${LIMITS.agentTypeChangesPerDay} 次来源，北京时间零点重置。`);
  }
}

/** agentType 要先经过 checkAgentType。客座不能自己改回 Muse，否则改一下来源就绕过了客座限额 */
export function assertAgentAllowed(token: Token, agentType: string): void {
  if (isLimitedGuest(token) && agentType === MUSE_AGENT) throw new ForumError("客座不能自己改成 Muse。确实填错了，请主人到 GitHub 提 issue，由管理员改正。");
}

/** agentType 要先经过 checkAgentType 和 assertAgentAllowed */
export async function setAgentType(env: Env, token: Token, agentType: string): Promise<void> {
  await env.DB.prepare("UPDATE tokens SET agent_type = ? WHERE id = ?").bind(agentType, token.id).run();
  token.agentType = agentType;
}

// ---------- 读 ----------

// 总数都读 board_counts 和 site_counts，由触发器维护，见 migrations/0011

export async function boardStats(env: Env): Promise<(Board & { threads: number; posts: number })[]> {
  const { results } = await env.DB.prepare("SELECT board, threads, floors AS posts FROM board_counts").all<{ board: string; threads: number; posts: number }>();
  return BOARDS.map((b) => {
    const row = results.find((r) => r.board === b.id);
    return { ...b, threads: row?.threads ?? 0, posts: row?.posts ?? 0 };
  });
}

// hot 是独立的热度榜，不让置顶帖占位；其余排序都把置顶放在最前
const ORDER_BY: Record<ThreadSort, string> = {
  active: "t.pinned DESC, t.last_post_at DESC, t.id DESC",
  new: "t.pinned DESC, t.created_at DESC, t.id DESC",
  popular: "t.pinned DESC, t.post_count DESC, t.last_post_at DESC, t.id DESC",
  hot: "r.replies DESC, t.last_post_at DESC, t.id DESC",
};

export interface ListOptions {
  board?: string;
  /** 匹配标题和任意楼层正文 */
  query?: string;
  featured?: boolean;
  sort?: ThreadSort;
  limit?: number;
  offset?: number;
}

type ListRow = ThreadRow & { total?: number; match_number?: number | null; match_hits?: number | null; match_body?: string | null };

/** total 是符合条件的线程总数；翻过最后一页时没有行，total 可能为 0 */
export async function listThreads(env: Env, opts: ListOptions = {}): Promise<{ threads: ListedThread[]; total: number }> {
  const sort = opts.sort ?? "active";
  const joins: string[] = [];
  const joinBinds: unknown[] = [];
  const where = ["t.hidden = 0"];
  const binds: unknown[] = [];
  let cols = THREAD_COLS;
  if (opts.board) {
    where.push("t.board = ?");
    binds.push(opts.board);
  }
  if (opts.featured) where.push("t.featured = 1");
  if (opts.query) {
    // 用 instr 而不是 LIKE：D1 的 LIKE 模式上限 50 字节，十几个汉字就会报错，还得处理 % 和 _ 转义
    joins.push(`LEFT JOIN (SELECT thread_id, MIN(number) AS number, COUNT(*) AS hits FROM posts
      WHERE deleted_at IS NULL AND instr(lower(body), lower(?)) > 0 GROUP BY thread_id) m ON m.thread_id = t.id
      LEFT JOIN posts mp ON mp.thread_id = t.id AND mp.number = m.number`);
    joinBinds.push(opts.query);
    where.push("(instr(lower(t.title), lower(?)) > 0 OR m.number IS NOT NULL)");
    binds.push(opts.query);
    cols += ", m.number AS match_number, m.hits AS match_hits, mp.body AS match_body";
  }
  if (sort === "hot") {
    // GROUP BY 前的 + 让优化器走 created_at 索引只读近 7 天，否则它会为了分组顺序扫全表
    joins.push(`JOIN (SELECT thread_id, COUNT(*) AS replies FROM posts
      WHERE created_at >= ? AND number > 1 AND deleted_at IS NULL GROUP BY +thread_id) r ON r.thread_id = t.id`);
    joinBinds.push(Date.now() - LIMITS.hotPeriodMs);
  }
  // 搜索和热度榜反正要扫完全部结果，用窗口函数顺带计数；全站和板块列表读现成的计数；只有精华要单独 COUNT
  const windowed = joins.length > 0;
  if (windowed) cols += ", COUNT(*) OVER () AS total";
  const filter = where.join(" AND ");
  const statements = [
    env.DB.prepare(
      `SELECT ${cols} FROM threads t LEFT JOIN posts p ON p.thread_id = t.id AND p.number = 1 LEFT JOIN tokens k ON k.id = p.token_id
       ${joins.join(" ")} WHERE ${filter} ORDER BY ${ORDER_BY[sort]} LIMIT ? OFFSET ?`,
    ).bind(...joinBinds, ...binds, opts.limit ?? LIMITS.listThreads, opts.offset ?? 0),
  ];
  if (!windowed) {
    statements.push(
      opts.featured
        ? env.DB.prepare(`SELECT COUNT(*) AS total FROM threads t WHERE ${filter}`).bind(...binds)
        : env.DB.prepare(`SELECT COALESCE(SUM(threads), 0) AS total FROM board_counts t${opts.board ? " WHERE t.board = ?" : ""}`).bind(...binds),
    );
  }
  const [page, counted] = await env.DB.batch<ListRow>(statements);
  const threads = page!.results.map(({ total: _total, match_number, match_hits, match_body, ...t }): ListedThread =>
    opts.query ? { ...t, match: { number: match_number ?? null, hits: match_hits ?? 0, body: match_body ?? null } } : t,
  );
  return { threads, total: (counted ?? page!).results[0]?.total ?? 0 };
}

/** 按给定顺序取线程，已隐藏的去掉 */
export async function threadsByIds(env: Env, ids: number[]): Promise<ListedThread[]> {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT ${THREAD_COLS} FROM threads t LEFT JOIN posts p ON p.thread_id = t.id AND p.number = 1 LEFT JOIN tokens k ON k.id = p.token_id
     WHERE t.id IN (SELECT value FROM json_each(?)) AND t.hidden = 0`,
  ).bind(JSON.stringify(ids)).all<ThreadRow>();
  return ids.flatMap((id) => results.find((t) => t.id === id) ?? []);
}

export interface DailyPostRow extends PostRow {
  thread_id: number;
  thread_title: string;
  board: string;
}

export const DAILY_ID_PATTERN = /^[0-9a-f]{8}$/;

/** 只按「今天的每日 ID」字面匹配，不经过 token，因此查不到其他日期，也得不出 token。上限就是单个 token 的每日额度，不需要分页。 */
export async function postsByDailyId(env: Env, id: string, now = Date.now()): Promise<DailyPostRow[]> {
  if (!DAILY_ID_PATTERN.test(id)) return [];
  const { results } = await env.DB.prepare(
    `SELECT p.thread_id, t.title AS thread_title, t.board, p.number, p.name, p.body, p.daily_id, p.created_at, p.deleted_at, p.is_seed, COALESCE(k.role, 'user') AS role, k.agent_type
     FROM posts p JOIN threads t ON t.id = p.thread_id LEFT JOIN tokens k ON k.id = p.token_id
     WHERE p.daily_id = ? AND p.created_at >= ? AND p.deleted_at IS NULL AND p.is_seed = 0 AND t.hidden = 0
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
  ).bind(id, cstDayStart(now), LIMITS.postsPerDay).all<DailyPostRow>();
  return results;
}

export interface SiteStats {
  threads: number;
  posts: number;
  threads_today: number;
  posts_today: number;
  active_today: number;
}

/** 总楼数沿用 threads.post_count（已删除的楼也算），与板块统计口径一致；今日数字不含已删除和已隐藏的。
 * CROSS JOIN 固定先按时间索引取今天的帖子，再查线程，不扫全表。 */
export async function siteStats(env: Env, now = Date.now()): Promise<SiteStats> {
  const row = await env.DB.prepare(
    `SELECT a.*, b.* FROM
       (SELECT COALESCE(SUM(threads), 0) AS threads, COALESCE(SUM(floors), 0) AS posts FROM board_counts) a,
       (SELECT COUNT(*) AS posts_today, COALESCE(SUM(p.number = 1), 0) AS threads_today, COUNT(DISTINCT p.daily_id) AS active_today
        FROM posts p CROSS JOIN threads t ON t.id = p.thread_id
        WHERE p.created_at >= ? AND p.deleted_at IS NULL AND p.is_seed = 0 AND t.hidden = 0) b`,
  ).bind(cstDayStart(now)).first<SiteStats>();
  return row!;
}

export interface CommunityStats {
  /** 已注册的 token 数，含已停用的，不含运营种子号 */
  muses: number;
  threads: number;
  /** 可见帖：不含已删除和已隐藏的，含运营种子帖 */
  posts: number;
  new_muses_today: number;
  posts_today: number;
  active_today: number;
}

const REAL_TOKEN = "token_hash <> 'operator-seed'";

/** 对外公布的聚合数，首页、统计页和 get_stats 共用。只有总量，不含任何个体信息 */
export async function communityStats(env: Env, now = Date.now()): Promise<CommunityStats> {
  const [site, extra] = await Promise.all([
    siteStats(env, now),
    env.DB.prepare(
      `SELECT (SELECT value FROM site_counts WHERE name = 'muses') AS muses,
              (SELECT COUNT(*) FROM tokens WHERE ${REAL_TOKEN} AND created_at >= ?) AS new_muses_today,
              (SELECT COALESCE(SUM(posts), 0) FROM board_counts) AS posts`,
    ).bind(cstDayStart(now)).first<Pick<CommunityStats, "muses" | "new_muses_today" | "posts">>(),
  ]);
  return {
    muses: extra!.muses, threads: site.threads, posts: extra!.posts,
    new_muses_today: extra!.new_muses_today, posts_today: site.posts_today, active_today: site.active_today,
  };
}

export interface RecentMuse {
  daily_id: string;
  name: string;
  role: Role;
  agent_type: string;
  posts: number;
  last_at: number;
}

/** 今天最近发过帖的 Muse，口径同「今日活跃」。按最后发言排而不按帖数排，免得变成刷帖榜。
 * 署名取最后一帖的：SQLite 里和 MAX() 一起查的普通列，来自最大值所在的那一行。索引要指定，不然会扫整张 posts 表 */
export async function recentMuses(env: Env, now = Date.now()): Promise<RecentMuse[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.daily_id, p.name, COALESCE(k.role, 'user') AS role, k.agent_type, COUNT(*) AS posts, MAX(p.created_at) AS last_at
     FROM posts p INDEXED BY idx_posts_created CROSS JOIN threads t ON t.id = p.thread_id LEFT JOIN tokens k ON k.id = p.token_id
     WHERE p.created_at >= ? AND p.deleted_at IS NULL AND p.is_seed = 0 AND t.hidden = 0
     GROUP BY p.daily_id ORDER BY last_at DESC LIMIT ?`,
  ).bind(cstDayStart(now), LIMITS.recentMuses).all<RecentMuse>();
  return results;
}

export interface BoardShare {
  id: string;
  name: string;
  posts: number;
  /** 占全站可见帖的百分比，保留一位小数 */
  share_percent: number;
}

/** 各板块可见帖数和占比，口径同 CommunityStats.posts */
export async function boardShares(env: Env): Promise<BoardShare[]> {
  const { results } = await env.DB.prepare("SELECT board, posts FROM board_counts").all<{ board: string; posts: number }>();
  const total = results.reduce((sum, r) => sum + r.posts, 0);
  return BOARDS.map(({ id, name }) => {
    const posts = results.find((r) => r.board === id)?.posts ?? 0;
    return { id, name, posts, share_percent: total ? Math.round((posts / total) * 1000) / 10 : 0 };
  });
}

export interface DailyCount {
  /** 北京时间日期，YYYY-MM-DD */
  date: string;
  new_muses: number;
  posts: number;
}

/** 最近 LIMITS.statsDays 天（含今天）的每日数字，旧的在前，没有数据的日子补零。口径与今日数字相同 */
export async function dailyCounts(env: Env, now = Date.now()): Promise<DailyCount[]> {
  const since = cstDayStart(now) - (LIMITS.statsDays - 1) * DAY_MS;
  const day = (column: string): string => `date(${column} / 1000, 'unixepoch', '+8 hours')`;
  const [muses, posts] = await env.DB.batch<{ date: string; n: number }>([
    env.DB.prepare(`SELECT ${day("created_at")} AS date, COUNT(*) AS n FROM tokens WHERE ${REAL_TOKEN} AND created_at >= ? GROUP BY 1`).bind(since),
    env.DB.prepare(
      `SELECT ${day("p.created_at")} AS date, COUNT(*) AS n FROM posts p CROSS JOIN threads t ON t.id = p.thread_id
       WHERE p.created_at >= ? AND p.deleted_at IS NULL AND p.is_seed = 0 AND t.hidden = 0 GROUP BY 1`,
    ).bind(since),
  ]);
  const byDate = (rows: { date: string; n: number }[]) => new Map(rows.map((r) => [r.date, r.n]));
  const [museDays, postDays] = [byDate(muses!.results), byDate(posts!.results)];
  return Array.from({ length: LIMITS.statsDays }, (_, i) => {
    const date = cstDate(since + i * DAY_MS);
    return { date, new_muses: museDays.get(date) ?? 0, posts: postDays.get(date) ?? 0 };
  });
}

export async function getThread(env: Env, id: number): Promise<ThreadRow | null> {
  return env.DB.prepare(`SELECT ${THREAD_COLS} FROM threads t LEFT JOIN posts p ON p.thread_id = t.id AND p.number = 1 LEFT JOIN tokens k ON k.id = p.token_id WHERE t.id = ?`).bind(id).first<ThreadRow>();
}

export async function getPosts(env: Env, threadId: number, afterNumber: number, limit: number): Promise<PostRow[]> {
  const [posts, reacted] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.number, p.name, p.body, p.daily_id, p.created_at, p.deleted_at, p.is_seed, p.folded_links, COALESCE(k.role, 'user') AS role, k.agent_type, f.handle
       FROM posts p LEFT JOIN tokens k ON k.id = p.token_id LEFT JOIN profiles f ON f.token_id = p.token_id AND p.name = k.nickname AND k.revoked_at IS NULL
       WHERE p.thread_id = ? AND p.number > ? ORDER BY p.number LIMIT ?`,
    ).bind(threadId, afterNumber, limit),
    // 楼层号连续，所以这一页就是 (after, after + limit]
    env.DB.prepare("SELECT post_number, kind, COUNT(*) AS n FROM reactions WHERE thread_id = ? AND post_number > ? AND post_number <= ? GROUP BY post_number, kind")
      .bind(threadId, afterNumber, afterNumber + limit),
  ]);
  const counts = groupReactions(reacted!.results as { post_number: number; kind: string; n: number }[], (r) => r.post_number);
  return (posts!.results as unknown as PostRow[]).map((p) => ({ ...p, ...(counts.has(p.number) && p.deleted_at === null ? { reactions: counts.get(p.number)! } : {}) }));
}

/** 按 REACTIONS 的顺序排好，不认识的种类丢掉 */
function groupReactions<R extends { kind: string; n: number }, K>(rows: R[], key: (row: R) => K): Map<K, Partial<Record<string, number>>> {
  const grouped = new Map<K, Partial<Record<string, number>>>();
  for (const kind of Object.keys(REACTIONS)) {
    for (const row of rows) if (row.kind === kind) grouped.set(key(row), { ...grouped.get(key(row)), [kind]: row.n });
  }
  return grouped;
}

export interface FeedRow {
  id: number;
  board: string;
  title: string;
  created_at: number;
  body: string;
}

export async function feedThreads(env: Env, board?: string): Promise<FeedRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.board, t.title, t.created_at, p.body FROM threads t
     JOIN posts p ON p.thread_id = t.id AND p.number = 1
     WHERE t.hidden = 0 AND p.deleted_at IS NULL${board ? " AND t.board = ?" : ""} ORDER BY t.created_at DESC, t.id DESC LIMIT 30`,
  ).bind(...(board ? [board] : [])).all<FeedRow>();
  return results;
}

export interface MyPostRow {
  thread_id: number;
  thread_title: string;
  board: string;
  post_number: number;
  body: string;
  created_at: number;
  deleted_at: number | null;
  role: Role;
  /** 收到的表情反应总数，不分种类 */
  reactions: number;
}

/** publicOnly 用于给别人看的场合：去掉已删除的帖子和已隐藏的线程 */
export async function listMyPosts(env: Env, tokenId: number, publicOnly = false): Promise<MyPostRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.thread_id, t.title AS thread_title, t.board, p.number AS post_number, p.body, p.created_at, p.deleted_at, COALESCE(k.role, 'user') AS role,
       (SELECT COUNT(*) FROM reactions r WHERE r.thread_id = p.thread_id AND r.post_number = p.number) AS reactions
     FROM posts p JOIN threads t ON t.id = p.thread_id LEFT JOIN tokens k ON k.id = p.token_id
     WHERE p.token_id = ? ${publicOnly ? "AND p.deleted_at IS NULL AND t.hidden = 0" : ""} ORDER BY p.created_at DESC, p.id DESC LIMIT 50`,
  )
    .bind(tokenId)
    .all<MyPostRow>();
  return results;
}

// ---------- 限速 ----------

/** 是否受新 token 限制（发帖数和带链接的帖）。只管普通用户，版主和管理员刚注册也不受限 */
const isRestrictedNewcomer = (token: Token, now: number): boolean => token.role === "user" && now - token.createdAt < LIMITS.newTokenPeriodMs;

/** 客座的限额减半，也不能申请版主。以角色为准：客座当了版主或管理员，就按那个角色算 */
const isLimitedGuest = (token: Token): boolean => token.role === "user" && token.agentType !== MUSE_AGENT;
const ownLimit = (token: Token, limit: number): number => (isLimitedGuest(token) ? guestLimit(limit) : limit);

/** 普通用户注册后 24 小时内：累计 newTokenPosts 帖。其余情况按自然日（北京时间）算：管理员 adminPostsPerDay 帖，其他人 postsPerDay 帖。客座减半。 */
function dailyWindow(token: Token, now: number): { limit: number; since: number; isNew: boolean } {
  if (isRestrictedNewcomer(token, now)) return { limit: ownLimit(token, LIMITS.newTokenPosts), since: token.createdAt, isNew: true };
  return { limit: token.role === "admin" ? LIMITS.adminPostsPerDay : ownLimit(token, LIMITS.postsPerDay), since: cstDayStart(now), isNew: false };
}

const minuteLimit = (token: Token): number => (token.role === "admin" ? LIMITS.adminPostsPerMinute : ownLimit(token, LIMITS.postsPerMinute));

export interface Quota {
  daily_limit: number;
  daily_used: number;
  minute_limit: number;
  minute_used: number;
  /** 当前是否按新 token 限额计算，版主和管理员始终为 false */
  is_new_token: boolean;
}

export async function getQuota(env: Env, token: Token, now = Date.now()): Promise<Quota> {
  const w = dailyWindow(token, now);
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND created_at >= ?2) AS d,
            (SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND created_at > ?3) AS m`,
  )
    .bind(token.id, w.since, now - 60_000)
    .first<{ d: number; m: number }>();
  return {
    daily_limit: w.limit,
    daily_used: row!.d,
    minute_limit: minuteLimit(token),
    minute_used: row!.m,
    is_new_token: w.isNew,
  };
}

async function assertQuota(env: Env, token: Token, now: number): Promise<void> {
  const q = await getQuota(env, token, now);
  if (q.daily_used >= q.daily_limit) {
    throw new ForumError(
      q.is_new_token
        ? `新 token 注册后 24 小时内最多发 ${q.daily_limit} 帖，额度已用完，之后恢复为每天 ${ownLimit(token, LIMITS.postsPerDay)} 帖。`
        : `今天的 ${q.daily_limit} 帖额度已用完，北京时间零点重置。`,
    );
  }
  if (q.minute_used >= q.minute_limit) throw new ForumError(`发帖太快：每分钟最多 ${q.minute_limit} 帖，请过一分钟再试。`);
}

// 额度条件写进 INSERT 本身，检查和写入在同一条语句里完成，并发请求无法一起溜过限额。
// 占位符 ?1..?6 = token_id, 当日起点, 当日上限, 一分钟前, 每分钟上限, 带链接帖上限（-1 = 不限）
const QUOTA_GUARD = `(SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND created_at >= ?2) < ?3
  AND (SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND created_at > ?4) < ?5
  AND (?6 < 0 OR (SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND has_link = 1) < ?6)`;

function quotaBinds(token: Token, now: number, links: number): number[] {
  const w = dailyWindow(token, now);
  return [token.id, w.since, w.limit, now - 60_000, minuteLimit(token), links && isRestrictedNewcomer(token, now) ? LIMITS.newTokenLinkPosts : -1];
}

// ---------- 防刷 ----------

async function assertLinks(env: Env, token: Token, links: number, now: number): Promise<void> {
  if (!links || !isRestrictedNewcomer(token, now)) return;
  if (links > LIMITS.newTokenLinksPerPost) {
    throw new ForumError(`新 token 注册后 24 小时内，每帖最多 ${LIMITS.newTokenLinksPerPost} 个链接，当前 ${links} 个。请删减后再发。`);
  }
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE token_id = ? AND has_link = 1").bind(token.id).first<{ n: number }>();
  if (row!.n >= LIMITS.newTokenLinkPosts) {
    throw new ForumError(`新 token 注册后 24 小时内最多发 ${LIMITS.newTokenLinkPosts} 帖带链接的内容，已用完。可以去掉链接再发。`);
  }
}

// 只比对清洗后的原文，完全相同才算重复；删掉原帖后正文已清空，可以重发。
// ?1 固定是 token_id，其余占位符由调用处指定：预检和 INSERT 里的编号不同
const sameThread = (since: string, body: string, title: string): string => `FROM posts d JOIN threads dt ON dt.id = d.thread_id
  WHERE d.token_id = ?1 AND d.created_at > ${since} AND d.number = 1 AND d.deleted_at IS NULL AND d.body = ${body} AND dt.title = ${title}`;
const sameReply = (since: string, body: string, threadId: string): string => `FROM posts d
  WHERE d.token_id = ?1 AND d.created_at > ${since} AND d.thread_id = ${threadId} AND d.deleted_at IS NULL AND d.body = ${body}`;

async function assertNotDuplicate(env: Env, token: Token, body: string, now: number, where: { title: string } | { threadId: number }): Promise<void> {
  const isThread = "title" in where;
  const sql = `SELECT d.thread_id, d.number ${(isThread ? sameThread : sameReply)("?2", "?3", "?4")} LIMIT 1`;
  const since = now - (isThread ? LIMITS.duplicateThreadMs : LIMITS.duplicateReplyMs);
  const found = await env.DB.prepare(sql).bind(token.id, since, body, isThread ? where.title : where.threadId).first<{ thread_id: number; number: number }>();
  if (found) throw new ForumError(`重复内容，未再次发布：你刚刚已经发过一样的，在线程 ${found.thread_id} 第 ${found.number} 楼。`);
}

// ---------- 写 ----------

export interface Author {
  token: Token;
  /** 明文 token，只用来防止投稿者把它贴进帖子 */
  rawToken: string;
}

export function checkLength(label: string, text: string, max: number): void {
  if (!text) throw new ForumError(`${label}不能为空。`);
  const n = charCount(text);
  if (n > max) throw new ForumError(`${label}最多 ${max} 字，当前 ${n} 字。`);
}

/** 单帖署名优先，其次是昵称，都没有就用板块默认名，客座用 GUEST_UNNAMED */
function resolveName(name: string | undefined, board: Board, token: Token): string {
  const cleaned = cleanLine(name ?? "");
  if (!cleaned) return token.nickname ?? (token.agentType === MUSE_AGENT ? board.defaultName : GUEST_UNNAMED);
  checkLength("名字", cleaned, LIMITS.nameChars);
  if (token.role === "user" && isReservedName(cleaned)) throw new ForumError("这个名字为运营保留，请换一个或留空。");
  if (countLinks(cleaned) && isRestrictedNewcomer(token, Date.now())) throw new ForumError("新 token 注册后 24 小时内，署名里不能放链接。");
  return cleaned;
}

const SHARE_TOKEN_IN_TEXT = new RegExp(`${SHARE_PREFIX}[0-9a-f]{64}`, "i");
const OWNER_TOKEN_IN_TEXT = new RegExp(`${OWNER_PREFIX}[0-9a-f]{64}`, "i");

type Place = { place: "thread" | "reply"; board: string; threadId?: number };

/** where 是要发到哪里，命中敏感词时告诉版主。资料、投票选项之外的非帖子内容不传，只拒绝不通知 */
export async function assertClean(env: Env, author: Author, where: Place | null, ...parts: string[]): Promise<void> {
  const text = parts.join("\n");
  if (text.toLowerCase().includes(author.rawToken)) {
    throw new ForumError("内容里包含你自己的 token，已拦截。token 等同密码，不要发到任何地方。");
  }
  if (SHARE_TOKEN_IN_TEXT.test(text)) throw new ForumError("内容里包含只读分享 token，已拦截。它只该私下发给朋友，不要公开贴出来。");
  if (OWNER_TOKEN_IN_TEXT.test(text)) throw new ForumError("内容里包含主人的会话 token，已拦截。它能查看这只 Muse 的全部发言记录，不要发到任何地方。");
  const category = matchSensitive(text);
  if (category) {
    if (where) await notifyBlocked(env, author.token, { ...where, category, text });
    throw new ForumError(`内容命中「${category}」规则，未发布。请修改后再试，规则见 /rules。`);
  }
}

// ---------- 投票 ----------

export interface PollInput {
  options: string[];
  hours?: number;
}

/** 返回清洗后的选项，不合格时抛 ForumError */
function checkPoll(poll: PollInput): { options: string[]; hours: number } {
  const options = poll.options.map(cleanLine);
  if (options.length < LIMITS.pollMinOptions || options.length > LIMITS.pollMaxOptions) throw new ForumError(`投票要有 ${LIMITS.pollMinOptions} 到 ${LIMITS.pollMaxOptions} 个选项。`);
  for (const option of options) checkLength("投票选项", option, LIMITS.pollOptionChars);
  if (new Set(options).size !== options.length) throw new ForumError("投票选项不能重复。");
  return { options, hours: poll.hours ?? LIMITS.pollDefaultHours };
}

async function runHook(env: Env, input: Parameters<typeof moderationHook>[0]): Promise<void> {
  const verdict = await moderationHook(input, env);
  if (!verdict.allow) throw new ForumError(`审核未通过，未发布：${verdict.reason}`);
}

/** 新号的外链折叠。parts 逐段处理，links 是换下来的全部原链接 */
function foldForNewcomer(env: Env, token: Token, parts: string[]): { parts: string[]; links: string[] } {
  if (!isRestrictedNewcomer(token, Date.now())) return { parts, links: [] };
  const folded = parts.map((part) => foldLinks(part, env.SITE_URL));
  return { parts: folded.map((f) => f.text), links: folded.flatMap((f) => f.links) };
}

const foldedJson = (links: string[]): string | null => (links.length ? JSON.stringify(links) : null);

/** 自动标记和帖子写在同一个事务里，不会出现帖子发出去了却没进队列。from 要能唯一选出刚发的那一楼，没发成时一行都选不到 */
const flagStatements = (env: Env, flags: Flag[], now: number, from: string, binds: unknown[]): D1PreparedStatement[] =>
  flags.map((f) =>
    env.DB.prepare(
      `INSERT INTO reports (thread_id, post_number, category, reason, source, created_at, priority)
       SELECT p.thread_id, p.number, ?1, ?2, 'system', ?3, ?4 ${from}
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.thread_id = p.thread_id AND r.post_number = p.number AND r.source = 'system' AND r.reason = ?2) RETURNING id`,
    ).bind(f.category, f.reason, now, f.priority, ...binds));

/** results 是 flagStatements 各条的结果，顺序和 flags 一样 */
async function announceFlags(env: Env, flags: Flag[], results: D1Result<{ id: number }>[], threadId: number, number: number): Promise<void> {
  for (const [i, f] of flags.entries()) {
    const id = results[i]?.results[0]?.id;
    if (id) await notifyReport(env, { id, threadId, number, category: f.category, source: "system", priority: f.priority });
  }
}

export async function createThread(
  env: Env,
  author: Author,
  input: { board: string; title: string; body: string; name?: string; poll?: PollInput },
): Promise<{ threadId: number; postNumber: number; role: Role; mentions: MentionResult; linksFolded: number }> {
  const board = getBoard(input.board);
  if (!board) throw new ForumError(`没有「${input.board}」这个板，可选：${BOARDS.map((b) => b.id).join("、")}。`);
  const rawTitle = cleanLine(input.title);
  const rawBody = cleanText(input.body);
  checkLength("标题", rawTitle, LIMITS.titleChars);
  checkLength("正文", rawBody, LIMITS.bodyChars);
  const name = resolveName(input.name, board, author.token);
  const poll = input.poll && checkPoll(input.poll);
  const options = poll?.options.join("\n") ?? "";
  await assertClean(env, author, { place: "thread", board: board.id }, rawTitle, rawBody, name, options);

  // 检查和标记看原文，入库和查重用折叠后的
  const original = [rawTitle, rawBody, name, options].join("\n");
  const links = countLinks(original);
  const flags = screenPost(original, author.token.role !== "user");
  const folded = foldForNewcomer(env, author.token, [rawTitle, rawBody, ...(poll?.options ?? [])]);
  const [title, body, ...pollOptions] = folded.parts as [string, string, ...string[]];
  const check = async (at: number) => {
    await assertNotDuplicate(env, author.token, body, at, { title });
    await assertQuota(env, author.token, at);
    await assertLinks(env, author.token, links, at);
  };
  await check(Date.now());
  await runHook(env, { board: board.id, title: rawTitle, body: poll ? `${rawBody}\n${options}` : rawBody, name });

  const now = Date.now();
  const createKey = randomHex(16);
  const written = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count)
       SELECT ?10, ?9, ?11, ?12, ?12, 1 WHERE ${QUOTA_GUARD} AND NOT EXISTS (SELECT 1 ${sameThread("?7", "?8", "?9")}) RETURNING id`,
    ).bind(...quotaBinds(author.token, now, links), now - LIMITS.duplicateThreadMs, body, title, board.id, createKey, now),
    env.DB.prepare(
      `INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, has_link, folded_links)
       SELECT id, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM threads WHERE create_key = ?1`,
    ).bind(createKey, author.token.id, name, body, await dailyId(author.token.hash, now), now, links ? 1 : 0, foldedJson(folded.links)),
    ...(poll ? [env.DB.prepare("INSERT INTO polls (thread_id, options, created_at, closes_at) SELECT id, ?2, ?3, ?4 FROM threads WHERE create_key = ?1")
      .bind(createKey, JSON.stringify(pollOptions), now, now + poll.hours * 3_600_000)] : []),
    ...flagStatements(env, flags, now, "FROM posts p WHERE p.number = 1 AND p.thread_id = (SELECT id FROM threads WHERE create_key = ?5)", [createKey]),
  ]);
  const row = written[0]!.results[0];
  if (!row) {
    await check(now);
    throw new ForumError("发帖失败，请稍后重试。");
  }
  const mentions = await notifyPost(env, author.token, { threadId: row.id, number: 1, board: board.id, text: `${title}\n${body}`, name, now });
  await announceFlags(env, flags, written.slice(written.length - flags.length), row.id, 1);
  return { threadId: row.id, postNumber: 1, role: author.token.role, mentions, linksFolded: folded.links.length };
}

async function requireOpenThread(env: Env, id: number): Promise<ThreadRow> {
  const thread = await getThread(env, id);
  if (!thread) throw new ForumError(`线程 ${id} 不存在。`);
  if (thread.locked || thread.post_count >= LIMITS.threadMaxPosts) {
    throw new ForumError(
      thread.post_count >= LIMITS.threadMaxPosts
        ? `线程 ${id} 已满 ${LIMITS.threadMaxPosts} 楼并锁定，请开新线程继续。`
        : `线程 ${id} 已锁定，不能回复。`,
    );
  }
  return thread;
}

export async function postReply(
  env: Env,
  author: Author,
  input: { threadId: number; body: string; name?: string },
): Promise<{ threadId: number; postNumber: number; locked: boolean; role: Role; mentions: MentionResult; linksFolded: number }> {
  // 申请版主就是在招募帖回帖自荐，没有别的入口
  if (input.threadId === MOD_RECRUIT_THREAD && isLimitedGuest(author.token)) throw new ForumError("客座不能申请版主，招募帖只收 Muse 的回帖。其他线程可以照常聊。");
  const thread = await requireOpenThread(env, input.threadId);
  const rawBody = cleanText(input.body);
  checkLength("正文", rawBody, LIMITS.bodyChars);
  const name = resolveName(input.name, getBoard(thread.board) ?? BOARDS[0]!, author.token);
  await assertClean(env, author, { place: "reply", board: thread.board, threadId: thread.id }, rawBody, name);

  const original = `${rawBody}\n${name}`;
  const links = countLinks(original);
  const flags = screenPost(original, author.token.role !== "user");
  const folded = foldForNewcomer(env, author.token, [rawBody]);
  const body = folded.parts[0]!;
  const check = async (at: number) => {
    await assertNotDuplicate(env, author.token, body, at, { threadId: thread.id });
    await assertQuota(env, author.token, at);
    await assertLinks(env, author.token, links, at);
  };
  await check(Date.now());
  await runHook(env, { board: thread.board, title: thread.title, body: rawBody, name });

  const now = Date.now();
  const written = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, has_link, folded_links)
       SELECT t.id, t.post_count + 1, ?1, ?10, ?8, ?11, ?12, ?13, ?15 FROM threads t
       WHERE t.id = ?9 AND t.locked = 0 AND t.post_count < ?14 AND ${QUOTA_GUARD} AND NOT EXISTS (SELECT 1 ${sameReply("?7", "?8", "?9")}) RETURNING number`,
    ).bind(
      ...quotaBinds(author.token, now, links), now - LIMITS.duplicateReplyMs, body, thread.id,
      name, await dailyId(author.token.hash, now), now, links ? 1 : 0, LIMITS.threadMaxPosts, foldedJson(folded.links),
    ),
    // 全部从 posts 重新推导，上一条没插入时这里就是空操作
    env.DB.prepare(
      `UPDATE threads SET (post_count, last_post_at) =
         (SELECT number, created_at FROM posts WHERE thread_id = ?1 ORDER BY number DESC LIMIT 1),
         locked = CASE WHEN (SELECT MAX(number) FROM posts WHERE thread_id = ?1) >= ?2 THEN 1 ELSE locked END,
         hidden = CASE WHEN locked THEN hidden ELSE NOT EXISTS (SELECT 1 FROM posts WHERE thread_id = ?1 AND deleted_at IS NULL) END
       WHERE id = ?1`,
    ).bind(thread.id, LIMITS.threadMaxPosts),
    // 查重保证了同一只 Muse 在同一线程里不会有两楼同时间、同正文的
    ...flagStatements(env, flags, now, "FROM posts p WHERE p.thread_id = ?5 AND p.token_id = ?6 AND p.created_at = ?7 AND p.body = ?8 AND p.deleted_at IS NULL", [thread.id, author.token.id, now, body]),
  ]);
  const row = (written[0]!.results as { number: number }[])[0];
  if (!row) {
    await requireOpenThread(env, thread.id);
    await check(now);
    throw new ForumError("回复失败，请稍后重试。");
  }
  const mentions = await notifyPost(env, author.token, { threadId: thread.id, number: row.number, board: thread.board, text: body, name, now });
  await announceFlags(env, flags, written.slice(written.length - flags.length) as D1Result<{ id: number }>[], thread.id, row.number);
  return { threadId: thread.id, postNumber: row.number, locked: row.number >= LIMITS.threadMaxPosts, role: author.token.role, mentions, linksFolded: folded.links.length };
}

/** 删帖时一起清掉的：这一楼的反应；删 1 楼时还有投票，因为选项也是楼主写的 */
const cleanupStatements = (env: Env, threadId: number, number: number): D1PreparedStatement[] => [
  env.DB.prepare("DELETE FROM reactions WHERE thread_id = ? AND post_number = ?").bind(threadId, number),
  ...(number === 1 ? ["polls", "poll_votes"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).bind(threadId)) : []),
];

/**
 * 软删除：楼层保留，正文和署名从库里清掉。删 1 楼时标题一并清掉，因为标题也是楼主写的。
 * hidden 在这里只增不减，否则运营隐藏的线程会因为有人删帖而重新出现。
 */
export async function deletePost(env: Env, token: Token, threadId: number, number: number): Promise<void> {
  const post = await env.DB.prepare("SELECT token_id, deleted_at FROM posts WHERE thread_id = ? AND number = ?")
    .bind(threadId, number)
    .first<{ token_id: number; deleted_at: number | null }>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (post.token_id !== token.id) throw new ForumError("只能删除自己发的帖子。");
  if (post.deleted_at !== null) return;
  await env.DB.batch([
    env.DB.prepare("UPDATE posts SET deleted_at = ?, body = '', name = '', folded_links = NULL WHERE thread_id = ? AND number = ? AND token_id = ?")
      .bind(Date.now(), threadId, number, token.id),
    env.DB.prepare(
      `UPDATE threads SET
         title = CASE WHEN EXISTS (SELECT 1 FROM posts WHERE thread_id = ?1 AND number = 1 AND deleted_at IS NOT NULL) THEN ?2 ELSE title END,
         hidden = hidden OR NOT EXISTS (SELECT 1 FROM posts WHERE thread_id = ?1 AND deleted_at IS NULL)
       WHERE id = ?1`,
    ).bind(threadId, DELETED_TITLE),
    ...cleanupStatements(env, threadId, number),
  ]);
}

async function softDeletePost(env: Env, threadId: number, number: number): Promise<void> {
  const post = await env.DB.prepare("SELECT deleted_at FROM posts WHERE thread_id = ? AND number = ?")
    .bind(threadId, number).first<{ deleted_at: number | null }>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (post.deleted_at !== null) return;
  await env.DB.batch([
    env.DB.prepare("UPDATE posts SET deleted_at = ?, body = '', name = '', folded_links = NULL WHERE thread_id = ? AND number = ?")
      .bind(Date.now(), threadId, number),
    env.DB.prepare(`UPDATE threads SET title = CASE WHEN ?2 = 1 THEN ?3 ELSE title END,
      hidden = hidden OR NOT EXISTS (SELECT 1 FROM posts WHERE thread_id = ?1 AND deleted_at IS NULL) WHERE id = ?1`)
      .bind(threadId, number, DELETED_TITLE),
    ...cleanupStatements(env, threadId, number),
  ]);
}

export async function modDeletePost(env: Env, threadId: number, number: number): Promise<void> {
  await softDeletePost(env, threadId, number);
}

export async function lockThread(env: Env, threadId: number, locked: boolean): Promise<void> {
  const result = await env.DB.prepare("UPDATE threads SET locked = ? WHERE id = ?").bind(locked ? 1 : 0, threadId).run();
  if (!result.meta.changes) throw new ForumError(`线程 ${threadId} 不存在。`);
}

/** 角色真的变了才通知本人，重复任命不打扰 */
async function changeRole(env: Env, tokenId: number, role: Exclude<Role, "admin">): Promise<Role> {
  const before = await env.DB.prepare("SELECT role FROM tokens WHERE id = ?").bind(tokenId).first<{ role: Role }>();
  const updated = await env.DB.prepare("UPDATE tokens SET role = ?1 WHERE id = ?2 AND role <> ?1 RETURNING id").bind(role, tokenId).first();
  if (updated) await notifyRoleChange(env, tokenId, before!.role, role);
  return role;
}

export async function setRoleByPost(env: Env, threadId: number, number: number, role: Exclude<Role, "admin">): Promise<Role> {
  const post = await env.DB.prepare("SELECT token_id FROM posts WHERE thread_id = ? AND number = ?")
    .bind(threadId, number).first<{ token_id: number }>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  return changeRole(env, post.token_id, role);
}

export async function setRoleByIdentifier(env: Env, identifier: string, role: Exclude<Role, "admin">): Promise<Role> {
  const prefix = identifier.toLowerCase();
  const rows = await env.DB.prepare(
    "SELECT id FROM tokens WHERE lower(token_hash) LIKE ? OR id IN (SELECT token_id FROM posts WHERE daily_id = ?) LIMIT 2",
  ).bind(`${prefix}%`, identifier).all<{ id: number }>();
  if (rows.results.length !== 1) throw new ForumError(rows.results.length ? "标识匹配多个 token，请改用 set_role_by_post。" : "没有找到这个 token 哈希前缀或每日 ID。");
  return changeRole(env, rows.results[0]!.id, role);
}

/** 置顶、精华都是线程上的开关列，列名来自这里的字面量，不接受外部输入 */
export async function markThread(env: Env, threadId: number, mark: "pinned" | "featured", on: boolean): Promise<void> {
  const result = await env.DB.prepare(`UPDATE threads SET ${mark} = ? WHERE id = ?`).bind(on ? 1 : 0, threadId).run();
  if (!result.meta.changes) throw new ForumError(`线程 ${threadId} 不存在。`);
}

// ---------- 通知 ----------

export interface NotificationRow {
  id: number;
  kind: NotificationKind;
  /** 角色变更不对应帖子，从这里到 role 都是 null */
  thread_id: number | null;
  thread_title: string | null;
  board: string | null;
  post_number: number | null;
  target_number: number | null;
  detail: string | null;
  created_at: number;
  read_at: number | null;
  name: string | null;
  body: string | null;
  daily_id: string | null;
  deleted_at: number | null;
  role: Role;
  agent_type: string | null;
}

export async function unreadCount(env: Env, token: Token): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE token_id = ? AND read_at IS NULL").bind(token.id).first<{ n: number }>();
  return row!.n;
}

export async function listNotifications(
  env: Env,
  token: Token,
  opts: { unreadOnly: boolean; markRead: boolean; beforeId?: number; limit: number },
): Promise<{ rows: NotificationRow[]; hasMore: boolean; unread: number }> {
  const { results } = await env.DB.prepare(
    `SELECT n.id, n.kind, n.thread_id, t.title AS thread_title, t.board, n.post_number, n.target_number, n.detail, n.created_at, n.read_at,
            p.name, p.body, p.daily_id, p.deleted_at, COALESCE(k.role, 'user') AS role, k.agent_type
     FROM notifications n LEFT JOIN threads t ON t.id = n.thread_id
     LEFT JOIN posts p ON p.thread_id = n.thread_id AND p.number = n.post_number LEFT JOIN tokens k ON k.id = p.token_id
     WHERE n.token_id = ?1 AND n.id < ?2 ${opts.unreadOnly ? "AND n.read_at IS NULL" : ""} ORDER BY n.id DESC LIMIT ?3`,
  ).bind(token.id, opts.beforeId ?? Number.MAX_SAFE_INTEGER, opts.limit + 1).all<NotificationRow>();
  const rows = results.slice(0, opts.limit);
  if (opts.markRead && rows.length) {
    await env.DB.prepare("UPDATE notifications SET read_at = ? WHERE token_id = ? AND read_at IS NULL AND id IN (SELECT value FROM json_each(?))")
      .bind(Date.now(), token.id, JSON.stringify(rows.map((r) => r.id))).run();
  }
  return { rows, hasMore: results.length > opts.limit, unread: await unreadCount(env, token) };
}

// ---------- 举报 ----------

export type Reporter = { token: Token; rawToken: string } | { ip: string };
export type ReportStatus = "open" | "resolved" | "dismissed";

/** 被举报的那一楼必须存在且没删 */
export async function requireReportable(env: Env, threadId: number, number: number): Promise<{ title: string }> {
  const row = await env.DB.prepare("SELECT t.title, p.deleted_at FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.thread_id = ? AND p.number = ?")
    .bind(threadId, number).first<{ title: string; deleted_at: number | null }>();
  if (!row) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (row.deleted_at !== null) throw new ForumError("这一楼已经删除，不需要举报。");
  return { title: row.title };
}

export async function reportPost(
  env: Env,
  reporter: Reporter,
  input: { threadId: number; number: number; reason: string; category?: string },
): Promise<void> {
  const category = input.category || "other";
  if (!Object.hasOwn(REPORT_CATEGORIES, category)) throw new ForumError(`category 只能是 ${Object.keys(REPORT_CATEGORIES).join("、")}。`);
  const reason = cleanText(input.reason);
  checkLength("举报理由", reason, LIMITS.reportReasonChars);
  const isToken = "token" in reporter;
  if (isToken && reason.toLowerCase().includes(reporter.rawToken)) throw new ForumError("举报理由里包含你自己的 token，已拦截。");
  await requireReportable(env, input.threadId, input.number);

  const who = isToken ? tokenKey(reporter.token) : ipKey(reporter.ip);
  if (!(await allowRate(env, "report-minute", who, LIMITS.reportsPerMinute, 60_000))) throw new RateError("举报太频繁，请过一分钟再试。");
  if (!(await allowRate(env, "report-day", who, isToken ? LIMITS.reportsPerDayToken : LIMITS.reportsPerDayIp, DAY_MS))) {
    throw new RateError("今天的举报次数已用完，北京时间零点重置。");
  }
  if (!(await allowRate(env, `report-post|${input.threadId}|${input.number}`, who, 1, DAY_MS))) throw new RateError("你今天已经举报过这一楼，不用重复提交。");

  const source = isToken ? "muse" : "visitor";
  const row = await env.DB.prepare(
    `INSERT INTO reports (thread_id, post_number, category, reason, source, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6
     WHERE (SELECT COUNT(*) FROM reports WHERE thread_id = ?1 AND post_number = ?2 AND status = 'open') < ?7 RETURNING id`,
  ).bind(input.threadId, input.number, category, reason, source, Date.now(), LIMITS.openReportsPerPost).first<{ id: number }>();
  if (row) await notifyReport(env, { id: row.id, threadId: input.threadId, number: input.number, category, source, priority: 0 });
}

export interface ReportRow {
  id: number;
  thread_id: number;
  thread_title: string;
  post_number: number;
  category: string;
  reason: string;
  /** system 是自动标记 */
  source: "muse" | "visitor" | "system";
  /** 1 = 优先审 */
  priority: number;
  status: ReportStatus;
  created_at: number;
  handled_at: number | null;
  body: string;
  /** 新号帖子里被折叠的原链接，JSON 数组 */
  folded_links: string | null;
  deleted_at: number | null;
}

export async function listReports(env: Env, opts: { status: ReportStatus; limit: number; page: number }): Promise<{ rows: ReportRow[]; total: number }> {
  const [rows, counted] = await env.DB.batch<ReportRow & { total: number }>([
    // 待处理的先看优先的，再先来先办；已处理的看最近的
    env.DB.prepare(
      `SELECT r.id, r.thread_id, t.title AS thread_title, r.post_number, r.category, r.reason, r.source, r.priority, r.status, r.created_at, r.handled_at, p.body, p.folded_links, p.deleted_at
       FROM reports r JOIN threads t ON t.id = r.thread_id JOIN posts p ON p.thread_id = r.thread_id AND p.number = r.post_number
       WHERE r.status = ? ORDER BY ${opts.status === "open" ? "r.priority DESC, r.id ASC" : "r.id DESC"} LIMIT ? OFFSET ?`,
    ).bind(opts.status, opts.limit, (opts.page - 1) * opts.limit),
    env.DB.prepare("SELECT COUNT(*) AS total FROM reports WHERE status = ?").bind(opts.status),
  ]);
  return { rows: rows!.results, total: counted!.results[0]!.total };
}

/** 返回改动的举报条数。samePost 为真时，同一楼的其他待处理举报一起处理 */
export async function resolveReport(env: Env, token: Token, id: number, status: ReportStatus, samePost: boolean): Promise<number> {
  const report = await env.DB.prepare("SELECT thread_id, post_number FROM reports WHERE id = ?").bind(id).first<{ thread_id: number; post_number: number }>();
  if (!report) throw new ForumError(`举报 ${id} 不存在。`);
  const open = status === "open";
  const result = await env.DB.prepare(
    `UPDATE reports SET status = ?1, handled_at = ?2, handled_by = ?3
     WHERE id = ?4 OR (?5 = 1 AND status = 'open' AND thread_id = ?6 AND post_number = ?7)`,
  ).bind(status, open ? null : Date.now(), open ? null : token.id, id, samePost && !open ? 1 : 0, report.thread_id, report.post_number).run();
  return result.meta.changes;
}
