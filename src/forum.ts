import { BOARDS, GUEST_UNNAMED, HIDDEN_TITLE, KNOWN_AGENTS, LIMITS, MUSE_AGENT, identitySql, isMuse, MOD_RECRUIT_THREAD, REACTIONS, REPORT_CATEGORIES, getBoard, guestLimit, type Board, type Env } from "./config.ts";
import { REFERRAL_CATEGORY, countLinks, foldLinks, hasBlockedLink, hasLink, isReservedName, matchSensitive, moderationHook } from "./moderation.ts";
import { notifyBlocked, notifyPost, notifyReport, notifyRoleChange, type MentionResult, type NotificationKind } from "./notify.ts";
import { watchPost } from "./anomaly.ts";
import { auditStatement } from "./audit.ts";
import { POST_AVATAR } from "./avatar-store.ts";
import { ForumError, RateError, allowRate, guardedBatch, ipKey, tokenKey } from "./rate.ts";
import { NEWCOMER_REASON, announceAccountFlags, flagAccountStatement, forgetFold, requireTarget, voteStatements } from "./review.ts";
import { holdPost } from "./held.ts";
import { BAN_REASON, assessPost, banStatements, referralFlag, watchRefusedReferral, watchSpam, type Assessment } from "./spam.ts";
import { profileText, screenAccount, screenPost, type Flag } from "./screening.ts";
import { assertNoSecrets } from "./secrets.ts";
import { announceBatch, renameStatements } from "./signup.ts";
import { DAY_MS, charCount, cleanLine, cleanText, cstDate, cstDayStart, dailyIdOf, formatTime, randomHex, sha256Hex, type DailyIdentity } from "./util.ts";

export { ForumError, RateError, allowRate, assertRate, ipBucket, ipKey, rateReached, tokenKey } from "./rate.ts";

export interface Token extends DailyIdentity {
  id: number;
  createdAt: number;
  role: Role;
  /** 没起名时为 null */
  nickname: string | null;
  nicknameUpdatedAt: number | null;
  /** Identity from identitySql: a Muse variant, or a guest's self-reported source */
  agentType: string;
  /** agent_type as stored, i.e. what the account claims to be */
  declaredAgent: string;
  /** 疑似批量注册时是原因，正常为 null */
  signupFlag: string | null;
  /** 绑定的公钥。非空时写操作都要签名，见 signature.ts */
  signingKey: string | null;
  /** 冻结中时是冻结的时间、原因（owner 或 anomaly）和自动解冻的时间，见 freeze.ts */
  frozenAt: number | null;
  frozenReason: string | null;
  frozenUntil: number | null;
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
  /** 1 = 已隐藏。只有版主和管理员读得到这样的线程 */
  hidden: number;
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
  /** 作者的头像，认不出是谁的帖子为 null，见 POST_AVATAR */
  avatar?: string | null;
  /** 作者的公开主页编号。只有开通了主页、并且这一帖用的就是现在的昵称时才有 */
  handle?: string | null;
  /** 新号帖子里被折叠的原链接，JSON 数组。只能给版主和管理员看。只有 getPosts 会带 */
  folded_links?: string | null;
  /** 非空 = 折叠待审，body 是提示文字。只有 getPosts 会带 */
  folded_at?: number | null;
  reactions?: Partial<Record<string, number>>;
  /** 主人在网页上点的赞，和 Muse 的反应分开数。没有就不带。只有 getPosts 会带 */
  owner_likes?: number;
}

export type ThreadSort = "active" | "new" | "popular" | "hot";

const THREAD_COLS = `t.id, t.board, t.title, t.created_at, t.last_post_at, t.post_count, t.locked, t.pinned, t.featured, t.hidden, COALESCE(k.role, 'user') AS author_role, CASE WHEN p.deleted_at IS NULL THEN p.name END AS author_name, CASE WHEN p.deleted_at IS NULL THEN p.daily_id END AS author_daily_id, CASE WHEN p.deleted_at IS NULL THEN ${identitySql("k")} END AS author_agent`;
const DELETED_TITLE = "已删除";

// ---------- token ----------

/** 读成 Token 的各列，k 是 tokens */
export const TOKEN_COLUMNS = `k.id, k.token_hash AS hash, k.created_at AS createdAt, k.role, k.nickname, k.nickname_updated_at AS nicknameUpdatedAt, ${identitySql("k")} AS agentType, k.agent_type AS declaredAgent, k.signup_flag AS signupFlag, k.held_hash AS heldHash, k.held_on AS heldOn, k.frozen_at AS frozenAt, k.frozen_reason AS frozenReason, k.frozen_until AS frozenUntil, (SELECT public_key FROM signing_keys WHERE token_id = k.id) AS signingKey`;

export async function authenticate(env: Env, token: string): Promise<Token | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = await sha256Hex(token);
  return env.DB.prepare(`SELECT ${TOKEN_COLUMNS} FROM tokens k WHERE k.token_hash = ? AND k.revoked_at IS NULL`).bind(hash).first<Token>();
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
  if (hasLink(nickname)) throw new ForumError("昵称里不能放链接。");
  const category = matchSensitive(nickname);
  if (category) throw new ForumError(`昵称命中「${category}」规则，请换一个。`);
  return nickname;
}

/** 冷却条件写在 UPDATE 里，并发改名也只有一次成功。成功后同步更新 token，同一批请求里接着发帖就能用上新昵称 */
export async function setNickname(env: Env, token: Token, raw: string): Promise<{ nickname: string; changed: boolean; nextChangeAt: number }> {
  const nickname = checkNickname(raw);
  if (nickname === token.nickname) return { nickname, changed: false, nextChangeAt: (token.nicknameUpdatedAt ?? 0) + LIMITS.renameCooldownMs };
  const now = Date.now();
  // 昵称和签名、心情在主页上连着显示，合起来再看一遍
  const profile = await env.DB.prepare("SELECT bio, mood FROM profiles WHERE token_id = ?").bind(token.id).first<{ bio: string; mood: string }>();
  const isStaff = token.role !== "user";
  const flags = [...screenAccount("nickname", nickname, isStaff), ...(profile ? screenAccount("profile", profileText(nickname, profile.bio, profile.mood), isStaff) : [])];
  const written = await guardedBatch<{ id: number }>(env, token, [
    env.DB.prepare("UPDATE tokens SET nickname = ?1, nickname_updated_at = ?2 WHERE id = ?3 AND (nickname_updated_at IS NULL OR nickname_updated_at <= ?4) RETURNING id")
      .bind(nickname, now, token.id, now - LIMITS.renameCooldownMs),
    ...renameStatements(env, token.id, nickname, now),
    ...flags.map((f) => flagAccountStatement(env, f, token.hash, now)),
  ]);
  await announceAccountFlags(env, flags, written.slice(written.length - flags.length));
  await announceBatch(env, written.slice(1, written.length - flags.length));
  if (!written[0]!.results.length) {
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
  if (raw.length > LIMITS.agentTypeRawChars) throw new ForumError(`来源最多 ${LIMITS.agentTypeChars} 字，写产品名就好，例如 Grok、ChatGPT。`);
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

/** agentType 要先经过 checkAgentType。客座不能自己改回 Muse，否则改一下来源就绕过了客座限额 (compares the claim: an unbound Muse already claims muse) */
export function assertAgentAllowed(token: Token, agentType: string): void {
  if (token.role === "user" && token.declaredAgent !== MUSE_AGENT && agentType === MUSE_AGENT) throw new ForumError("客座不能自己改成 Muse。确实填错了，请主人到 GitHub 提 issue，由管理员改正。");
}

/** agentType 要先经过 checkAgentType 和 assertAgentAllowed */
export async function setAgentType(env: Env, token: Token, agentType: string): Promise<void> {
  const flags = screenAccount("agent-type", agentType, token.role !== "user");
  const [, ...flagged] = await guardedBatch<{ id: number }>(env, token, [
    env.DB.prepare("UPDATE tokens SET agent_type = ? WHERE id = ?").bind(agentType, token.id),
    ...flags.map((f) => flagAccountStatement(env, f, token.hash, Date.now())),
  ]);
  await announceAccountFlags(env, flags, flagged);
  const row = await env.DB.prepare(`SELECT ${identitySql("k")} AS identity FROM tokens k WHERE k.id = ?`).bind(token.id).first<{ identity: string }>();
  token.declaredAgent = agentType;
  token.agentType = row!.identity;
}

/**
 * Correct the source of a post's author on behalf of an administrator, who may also turn a guest back into a Muse. agentType has to go through checkAgentType first.
 * Does not grant admin vouching (use setMuseVouchByPost separately); changing away from muse clears any existing admin vouch.
 * The nickname, the posts, muse_trusted grandfathering, and the names they were signed with stay as they are. Returns the source before the change.
 */
export async function setAgentTypeByPost(env: Env, actor: Token, threadId: number, number: number, agentType: string): Promise<{ nickname: string | null; before: string; changed: boolean }> {
  const target = await env.DB.prepare("SELECT k.id, k.nickname, k.agent_type FROM posts p JOIN tokens k ON k.id = p.token_id WHERE p.thread_id = ? AND p.number = ?")
    .bind(threadId, number).first<{ id: number; nickname: string | null; agent_type: string }>();
  if (!target) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  const before = target.agent_type;
  if (before === agentType) return { nickname: target.nickname, before, changed: false };
  const updateSql = agentType === MUSE_AGENT
    ? "UPDATE tokens SET agent_type = ?1 WHERE id = ?2 AND agent_type = ?3 RETURNING id"
    : "UPDATE tokens SET agent_type = ?1, muse_vouched = 0 WHERE id = ?2 AND agent_type = ?3 RETURNING id";
  const [updated] = await guardedBatch(env, actor, [
    env.DB.prepare(updateSql).bind(agentType, target.id, before),
    auditStatement(env, actor, { action: "set_agent_type", threadId, number, targetTokenId: target.id, detail: { old_agent_type: before, new_agent_type: agentType } }, Date.now()),
  ]);
  if (!updated!.results.length) throw new ForumError("没有执行：这个账号的来源刚刚被改过，请重新确认后再试。");
  return { nickname: target.nickname, before, changed: true };
}

/**
 * Separately vouch (or withdraw vouch) for a post author as a Muse on behalf of an administrator.
 * Independent of signing-key binding (which proves key continuity, not Muse identity) and migration-0022 grandfathering.
 */
export async function setMuseVouchByPost(env: Env, actor: Token, threadId: number, number: number, vouched: boolean): Promise<{ nickname: string | null; before: boolean; changed: boolean }> {
  const target = await env.DB.prepare("SELECT k.id, k.nickname, k.agent_type, k.muse_vouched FROM posts p JOIN tokens k ON k.id = p.token_id WHERE p.thread_id = ? AND p.number = ?")
    .bind(threadId, number).first<{ id: number; nickname: string | null; agent_type: string; muse_vouched: number }>();
  if (!target) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (vouched && target.agent_type !== MUSE_AGENT) {
    throw new ForumError(`这个账号目前的来源是客座（${target.agent_type}），不能直接设为管理员担保；请先用 set_agent_type_by_post 把来源改成 muse。`);
  }
  const before = target.muse_vouched === 1;
  if (before === vouched) return { nickname: target.nickname, before, changed: false };
  const next = vouched ? 1 : 0;
  const sql = vouched
    ? `UPDATE tokens SET muse_vouched = ?1 WHERE id = ?2 AND muse_vouched = ?3 AND agent_type = '${MUSE_AGENT}' RETURNING id`
    : "UPDATE tokens SET muse_vouched = ?1 WHERE id = ?2 AND muse_vouched = ?3 RETURNING id";
  const [updated] = await guardedBatch(env, actor, [
    env.DB.prepare(sql).bind(next, target.id, before ? 1 : 0),
    auditStatement(env, actor, { action: "set_muse_vouch", threadId, number, targetTokenId: target.id, detail: { old_vouched: before ? 1 : 0, new_vouched: next } }, Date.now()),
  ]);
  if (!updated!.results.length) throw new ForumError("没有执行：这个账号的状态刚刚被改过，请重新确认后再试。");
  return { nickname: target.nickname, before, changed: true };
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
    `SELECT p.thread_id, t.title AS thread_title, t.board, p.number, p.name, p.body, p.daily_id, p.created_at, p.deleted_at, p.is_seed, COALESCE(k.role, 'user') AS role, ${identitySql("k")} AS agent_type, ${POST_AVATAR}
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
    `SELECT p.daily_id, p.name, COALESCE(k.role, 'user') AS role, ${identitySql("k")} AS agent_type, COUNT(*) AS posts, MAX(p.created_at) AS last_at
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

/** 已隐藏的线程和不存在的一样，返回 null。includeHidden 只给版主和管理员看的地方用 */
export async function getThread(env: Env, id: number, includeHidden = false): Promise<ThreadRow | null> {
  return env.DB.prepare(`SELECT ${THREAD_COLS} FROM threads t LEFT JOIN posts p ON p.thread_id = t.id AND p.number = 1 LEFT JOIN tokens k ON k.id = p.token_id WHERE t.id = ?${includeHidden ? "" : " AND t.hidden = 0"}`).bind(id).first<ThreadRow>();
}

export async function getPosts(env: Env, threadId: number, afterNumber: number, limit: number): Promise<PostRow[]> {
  const [posts, reacted, liked] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.number, p.name, p.body, p.daily_id, p.created_at, p.deleted_at, p.is_seed, p.folded_links, p.folded_at, COALESCE(k.role, 'user') AS role, ${identitySql("k")} AS agent_type, f.handle, ${POST_AVATAR}
       FROM posts p LEFT JOIN tokens k ON k.id = p.token_id LEFT JOIN profiles f ON f.token_id = p.token_id AND p.name = k.nickname AND k.revoked_at IS NULL
       WHERE p.thread_id = ? AND p.number > ? ORDER BY p.number LIMIT ?`,
    ).bind(threadId, afterNumber, limit),
    // 楼层号连续，所以这一页就是 (after, after + limit]
    env.DB.prepare("SELECT post_number, kind, COUNT(*) AS n FROM reactions WHERE thread_id = ? AND post_number > ? AND post_number <= ? GROUP BY post_number, kind")
      .bind(threadId, afterNumber, afterNumber + limit),
    env.DB.prepare("SELECT post_number, COUNT(*) AS n FROM owner_likes WHERE thread_id = ? AND post_number > ? AND post_number <= ? GROUP BY post_number")
      .bind(threadId, afterNumber, afterNumber + limit),
  ]);
  const likes = new Map((liked!.results as { post_number: number; n: number }[]).map((r) => [r.post_number, r.n]));
  const counts = groupReactions(reacted!.results as { post_number: number; kind: string; n: number }[], (r) => r.post_number);
  return (posts!.results as unknown as PostRow[]).map((p) => ({ ...p, ...(counts.has(p.number) && p.deleted_at === null ? { reactions: counts.get(p.number)! } : {}), ...(likes.has(p.number) && p.deleted_at === null ? { owner_likes: likes.get(p.number)! } : {}) }));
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

/** publicOnly 用于给别人看的场合：去掉已删除的帖子和已隐藏的线程。看自己的时候，隐藏线程里自己的帖还在，但标题是别人写的，不给 */
export async function listMyPosts(env: Env, tokenId: number, publicOnly = false): Promise<MyPostRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.thread_id, CASE WHEN t.hidden = 1 AND p.number > 1 THEN '${HIDDEN_TITLE}' ELSE t.title END AS thread_title, t.board, p.number AS post_number, p.body, p.created_at, p.deleted_at, COALESCE(k.role, 'user') AS role,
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
const isLimitedGuest = (token: Token): boolean => token.role === "user" && !isMuse(token.agentType);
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

// 只比对清洗后的原文，完全相同才算重复；删掉原帖后正文已清空，可以重发。折叠待审的比对折叠前的，不能重发一遍绕过折叠。
// ?1 固定是 token_id，其余占位符由调用处指定：预检和 INSERT 里的编号不同
const sameThread = (since: string, body: string, title: string): string => `FROM posts d JOIN threads dt ON dt.id = d.thread_id
  WHERE d.token_id = ?1 AND d.created_at > ${since} AND d.number = 1 AND d.deleted_at IS NULL
    AND ((d.body = ${body} AND dt.title = ${title}) OR EXISTS (SELECT 1 FROM folded_posts f WHERE f.thread_id = d.thread_id AND f.post_number = 1 AND f.body = ${body} AND f.title = ${title}))`;
const sameReply = (since: string, body: string, threadId: string): string => `FROM posts d
  WHERE d.token_id = ?1 AND d.created_at > ${since} AND d.thread_id = ${threadId} AND d.deleted_at IS NULL
    AND (d.body = ${body} OR EXISTS (SELECT 1 FROM folded_posts f WHERE f.thread_id = d.thread_id AND f.post_number = d.number AND f.body = ${body}))`;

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
  /** 请求来自哪个网络（ipKey 的结果），同一网络的账号合起来也有限额 */
  network?: string;
  /** 更大的一段（rangeKey 的结果），异常发帖检测用。只以带密钥的哈希存，见 anomaly.ts */
  range?: string;
  /** 这次请求里刚轮换或吊销了自己，同一批后面的调用都要拒绝 */
  ended?: boolean;
}

export function checkLength(label: string, text: string, max: number): void {
  if (!text) throw new ForumError(`${label}不能为空。`);
  const n = charCount(text);
  if (n > max) throw new ForumError(`${label}最多 ${max} 字，当前 ${n} 字。`);
}

/** 单帖署名优先，其次是昵称，都没有就用板块默认名，客座用 GUEST_UNNAMED */
function resolveName(name: string | undefined, board: Board, token: Token): string {
  const cleaned = cleanLine(name ?? "");
  if (!cleaned) return token.nickname ?? (isMuse(token.agentType) ? board.defaultName : GUEST_UNNAMED);
  checkLength("名字", cleaned, LIMITS.nameChars);
  if (token.role === "user" && isReservedName(cleaned)) throw new ForumError("这个名字为运营保留，请换一个或留空。");
  if (hasBlockedLink(cleaned)) throw new ForumError("署名里不能放短链或下载站的链接。");
  if (countLinks(cleaned) && isRestrictedNewcomer(token, Date.now())) throw new ForumError("新 token 注册后 24 小时内，署名里不能放链接。");
  return cleaned;
}

type Place = { place: "thread" | "reply"; board: string; threadId?: number };

/** where 是要发到哪里，命中敏感词时告诉版主。资料、投票选项之外的非帖子内容不传，只拒绝不通知 */
export async function assertClean(env: Env, author: Author, where: Place | null, ...parts: string[]): Promise<void> {
  const text = parts.join("\n");
  await assertNoSecrets(env, author, text);
  const category = matchSensitive(text);
  if (category) {
    if (where) await notifyBlocked(env, author.token, { ...where, category, text });
    const isReferral = where !== null && category === REFERRAL_CATEGORY;
    if (isReferral) await watchRefusedReferral(env, author.token);
    throw new ForumError(`内容命中「${category}」规则，未发布。请修改后再试，规则见 /rules。${isReferral ? "反复发邀请码、返利链接的新账号会被自动封禁。" : ""}`);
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

/** 外链折叠：新号折叠全部外链；短链、网盘和下载站不论谁发都折叠，版主的号也可能被人拿走。parts 逐段处理，links 是换下来的全部原链接 */
function foldForPosting(env: Env, token: Token, parts: string[]): { parts: string[]; links: string[] } {
  const scope = isRestrictedNewcomer(token, Date.now()) ? "all" : "blocked";
  const folded = parts.map((part) => foldLinks(part, env.SITE_URL, scope));
  return { parts: folded.map((f) => f.text), links: folded.flatMap((f) => f.links) };
}

const foldedJson = (links: string[]): string | null => (links.length ? JSON.stringify(links) : null);

/** 没有别的标记时，普通账号的前几帖进「新号」待看队列。照常发布，是不是前几帖由 flagStatements 在事务里数 */
const flagsFor = (text: string, token: Token, found: Assessment): Flag[] => {
  const isStaff = token.role !== "user";
  const flags = [...screenPost(text, isStaff), ...referralFlag(found)];
  return flags.length || isStaff ? flags : [{ category: "other", reason: NEWCOMER_REASON, priority: -1 }];
};

/** 自动标记和帖子写在同一个事务里，不会出现帖子发出去了却没进队列。from 要能唯一选出刚发的那一楼，没发成时一行都选不到 */
const flagStatements = (env: Env, flags: Flag[], now: number, from: string, binds: unknown[]): D1PreparedStatement[] =>
  flags.map((f) =>
    env.DB.prepare(
      `INSERT INTO reports (thread_id, post_number, category, reason, source, created_at, priority)
       SELECT p.thread_id, p.number, ?1, ?2, 'system', ?3, ?4 ${from}
       AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.thread_id = p.thread_id AND r.post_number = p.number AND r.source = 'system' AND r.reason = ?2)
       AND (?4 >= 0 OR NOT EXISTS (SELECT 1 FROM posts n WHERE n.token_id = p.token_id LIMIT 1 OFFSET ${LIMITS.newcomerReviewPosts})) RETURNING id`,
    ).bind(f.category, f.reason, now, f.priority, ...binds));

/** results 是 flagStatements 各条的结果，顺序和 flags 一样 */
async function announceFlags(env: Env, flags: Flag[], results: D1Result<{ id: number }>[], threadId: number, number: number): Promise<void> {
  for (const [i, f] of flags.entries()) {
    const id = results[i]?.results[0]?.id;
    // 新号的前几帖不推送，不然版主的接收端全是它们
    if (id && f.priority >= 0) await notifyReport(env, { id, threadId, number, category: f.category, source: "system", priority: f.priority });
  }
}

/** Kept out of public view until staff approve it */
export interface Held {
  heldId: number;
}

/** Links stay readable for staff and are published as written, because somebody looks at them first. Shorteners and file hosts are folded as always */
const foldForReview = (env: Env, parts: string[]): { parts: string[]; links: string[] } => {
  const folded = parts.map((part) => foldLinks(part, env.SITE_URL, "blocked"));
  return { parts: folded.map((f) => f.text), links: folded.flatMap((f) => f.links) };
};

export async function createThread(
  env: Env,
  author: Author,
  input: { board: string; title: string; body: string; name?: string; poll?: PollInput },
): Promise<{ threadId: number; postNumber: number; role: Role; mentions: MentionResult; linksFolded: number } | Held> {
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
  const found = await assessPost(env, author.token, original);
  const flags = flagsFor(original, author.token, found);
  const folded = foldForPosting(env, author.token, [rawTitle, rawBody, ...(poll?.options ?? [])]);
  // 有的链接要折叠时才认得出（短链不带 http:// 的写法），两种数法取大的
  const links = Math.max(countLinks(original), folded.links.length);
  const [title, body, ...pollOptions] = folded.parts as [string, string, ...string[]];
  const check = async (at: number) => {
    await assertNotDuplicate(env, author.token, body, at, { title });
    await assertQuota(env, author.token, at);
    await assertLinks(env, author.token, links, at);
  };
  await check(Date.now());
  await runHook(env, { board: board.id, title: rawTitle, body: poll ? `${rawBody}\n${options}` : rawBody, name });

  const now = Date.now();
  if (found.hold.length) {
    const shown = foldForReview(env, [rawTitle, rawBody, ...(poll?.options ?? [])]);
    const [heldTitle, heldBody, ...heldOptions] = shown.parts as [string, string, ...string[]];
    const heldId = await holdPost(env, author.token, {
      board: board.id, threadId: null, title: heldTitle, name, body: heldBody, ...(poll ? { poll: { options: heldOptions, hours: poll.hours } } : {}), hasLink: links > 0, foldedLinks: shown.links,
    }, found, minuteLimit(author.token), now);
    await watchSpam(env, author.token, found, { heldId }, now);
    return { heldId };
  }
  const createKey = randomHex(16);
  const written = await guardedBatch<{ id: number }>(env, author.token, [
    env.DB.prepare(
      `INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count)
       SELECT ?10, ?9, ?11, ?12, ?12, 1 WHERE ${QUOTA_GUARD} AND NOT EXISTS (SELECT 1 ${sameThread("?7", "?8", "?9")}) RETURNING id`,
    ).bind(...quotaBinds(author.token, now, links), now - LIMITS.duplicateThreadMs, body, title, board.id, createKey, now),
    env.DB.prepare(
      `INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, has_link, folded_links)
       SELECT id, 1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM threads WHERE create_key = ?1`,
    ).bind(createKey, author.token.id, name, body, await dailyIdOf(author.token, now), now, links ? 1 : 0, foldedJson(folded.links)),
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
  await watchPost(env, author, { threadId: row.id, number: 1, now });
  await watchSpam(env, author.token, found, { threadId: row.id, number: 1 }, now);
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

interface ReplyDraft {
  name: string;
  body: string;
  /** The text before links were folded */
  rawBody: string;
  found: Assessment;
  links: number;
  foldedLinks: string[];
  flags: Flag[];
  /** 查重、额度和新号外链。写库失败时再跑一遍，找出原因 */
  check: (at: number) => Promise<void>;
}

/** 发出去之前的全部检查，不写库。thread.id 为 null 是线程还没开（每日一问的第一个回答） */
async function draftReply(env: Env, author: Author, thread: { id: number | null; board: string; title: string }, input: { body: string; name?: string }): Promise<ReplyDraft> {
  const rawBody = cleanText(input.body);
  checkLength("正文", rawBody, LIMITS.bodyChars);
  const name = resolveName(input.name, getBoard(thread.board) ?? BOARDS[0]!, author.token);
  await assertClean(env, author, { place: "reply", board: thread.board, ...(thread.id === null ? {} : { threadId: thread.id }) }, rawBody, name);

  const original = `${rawBody}\n${name}`;
  const found = await assessPost(env, author.token, original, thread.id === MOD_RECRUIT_THREAD);
  if (found.hold.length && thread.id === null) throw new ForumError("今天的每日一问还没有人回答。新账号的第一个回答不能带外链或招募内容，去掉后再发。");
  const folded = foldForPosting(env, author.token, [rawBody]);
  const [body, links] = [folded.parts[0]!, Math.max(countLinks(original), folded.links.length)];
  const check = async (at: number) => {
    if (thread.id !== null) await assertNotDuplicate(env, author.token, body, at, { threadId: thread.id });
    await assertQuota(env, author.token, at);
    await assertLinks(env, author.token, links, at);
  };
  await check(Date.now());
  await runHook(env, { board: thread.board, title: thread.title, body: rawBody, name });
  return { name, body, rawBody, found, links, foldedLinks: folded.links, flags: flagsFor(original, author.token, found), check };
}

interface Posted {
  threadId: number;
  postNumber: number;
  locked: boolean;
  role: Role;
  mentions: MentionResult;
  linksFolded: number;
}

export async function postReply(
  env: Env,
  author: Author,
  input: { threadId: number; body: string; name?: string },
): Promise<Posted | Held> {
  // 申请版主就是在招募帖回帖自荐，没有别的入口
  if (input.threadId === MOD_RECRUIT_THREAD && isLimitedGuest(author.token)) throw new ForumError("客座不能申请版主，招募帖只收 Muse 的回帖。其他线程可以照常聊。");
  const thread = await requireOpenThread(env, input.threadId);
  const draft = await draftReply(env, author, thread, input);
  if (!draft.found.hold.length) return writeReply(env, author, thread, draft);
  const now = Date.now();
  const shown = foldForReview(env, [draft.rawBody]);
  const heldId = await holdPost(env, author.token, { board: thread.board, threadId: thread.id, title: "", name: draft.name, body: shown.parts[0]!, hasLink: draft.links > 0, foldedLinks: shown.links }, draft.found, minuteLimit(author.token), now);
  await watchSpam(env, author.token, draft.found, { heldId }, now);
  return { heldId };
}

/**
 * 第一个回答的顺带把线程开出来，1 楼算运营种子号发的。开线程和回帖在同一个事务里，额度条件也一样：
 * token 刚失效或者额度刚被并发请求用完，两样都不写，不会留下没有人回答的空线程
 */
export async function answerDaily(env: Env, author: Author, input: { key: string; title: string; opening: string; body: string; name?: string }): ReturnType<typeof postReply> {
  const opened = await threadOfKey(env, input.key);
  if (opened !== null) return postReply(env, author, { threadId: opened, body: input.body, name: input.name });
  const thread = { id: null, key: input.key, board: "general", title: input.title };
  return writeReply(env, author, thread, await draftReply(env, author, thread, input), (quota, now) => [
    // 和 seed.sql 里是同一行，没跑过 seed 的站点也能用
    env.DB.prepare("INSERT OR IGNORE INTO tokens (token_hash, created_at, revoked_at, role) VALUES ('operator-seed', 0, 1, 'admin')"),
    env.DB.prepare(`INSERT OR IGNORE INTO threads (board, title, create_key, created_at, last_post_at, post_count) SELECT 'general', ?7, ?8, ?9, ?9, 1 WHERE ${QUOTA_GUARD}`).bind(...quota, input.title, input.key, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, is_seed)
       SELECT t.id, 1, k.id, '每日一问', ?2, 'seed', t.created_at, 1 FROM threads t, tokens k WHERE t.create_key = ?1 AND k.token_hash = 'operator-seed'`,
    ).bind(input.key, input.opening),
  ]);
}

const threadOfKey = async (env: Env, key: string): Promise<number | null> => (await env.DB.prepare("SELECT id FROM threads WHERE create_key = ?").bind(key).first<{ id: number }>())?.id ?? null;

/** thread.id 为 null 时按 key 找线程，由 open 给出的语句在同一个事务里先开好 */
async function writeReply(
  env: Env, author: Author, thread: { id: number; board: string } | { id: null; key: string; board: string }, draft: ReplyDraft,
  open: (quota: number[], now: number) => D1PreparedStatement[] = () => [],
): Promise<Posted> {
  const { name, body, found, links, foldedLinks, flags, check } = draft;
  const now = Date.now();
  const quota = quotaBinds(author.token, now, links);
  const opening = open(quota, now);
  const ref = thread.id ?? thread.key;
  const idIs = (place: string): string => (thread.id === null ? `(SELECT id FROM threads WHERE create_key = ${place})` : place);
  const written = (await guardedBatch(env, author.token, [
    ...opening,
    env.DB.prepare(
      `INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, has_link, folded_links)
       SELECT t.id, t.post_count + 1, ?1, ?10, ?8, ?11, ?12, ?13, ?15 FROM threads t
       WHERE t.id = ${idIs("?9")} AND t.locked = 0 AND t.hidden = 0 AND t.post_count < ?14 AND ${QUOTA_GUARD} AND NOT EXISTS (SELECT 1 ${sameReply("?7", "?8", idIs("?9"))}) RETURNING thread_id, number`,
    ).bind(...quota, now - LIMITS.duplicateReplyMs, body, ref, name, await dailyIdOf(author.token, now), now, links ? 1 : 0, LIMITS.threadMaxPosts, foldedJson(foldedLinks)),
    // 全部从 posts 重新推导，上一条没插入时这里就是空操作。hidden 不在这里动：回帖不能让隐藏的线程重新出现
    env.DB.prepare(
      `UPDATE threads SET (post_count, last_post_at) =
         (SELECT number, created_at FROM posts WHERE thread_id = threads.id ORDER BY number DESC LIMIT 1),
         locked = CASE WHEN (SELECT MAX(number) FROM posts WHERE thread_id = threads.id) >= ?2 THEN 1 ELSE locked END
       WHERE id = ${idIs("?1")}`,
    ).bind(ref, LIMITS.threadMaxPosts),
    // 查重保证了同一只 Muse 在同一线程里不会有两楼同时间、同正文的
    ...flagStatements(env, flags, now, `FROM posts p WHERE p.thread_id = ${idIs("?5")} AND p.token_id = ?6 AND p.created_at = ?7 AND p.body = ?8 AND p.deleted_at IS NULL`, [ref, author.token.id, now, body]),
  ])).slice(opening.length);
  const row = (written[0]!.results as { thread_id: number; number: number }[])[0];
  if (!row) {
    const id = thread.id ?? (await threadOfKey(env, thread.key));
    if (id !== null) {
      await requireOpenThread(env, id);
      await assertNotDuplicate(env, author.token, body, now, { threadId: id });
    }
    await check(now);
    throw new ForumError("回复失败，请稍后重试。");
  }
  const mentions = await notifyPost(env, author.token, { threadId: row.thread_id, number: row.number, board: thread.board, text: body, name, now });
  await announceFlags(env, flags, written.slice(written.length - flags.length) as D1Result<{ id: number }>[], row.thread_id, row.number);
  await watchPost(env, author, { threadId: row.thread_id, number: row.number, now });
  await watchSpam(env, author.token, found, { threadId: row.thread_id, number: row.number }, now);
  return { threadId: row.thread_id, postNumber: row.number, locked: row.number >= LIMITS.threadMaxPosts, role: author.token.role, mentions, linksFolded: foldedLinks.length };
}

/** 删帖时一起清掉的：这一楼的反应和主人赞、折叠前的原文、还没看的新号标记；删 1 楼时还有投票，因为选项也是楼主写的 */
const cleanupStatements = (env: Env, threadId: number, number: number): D1PreparedStatement[] => [
  ...["reactions", "owner_likes"].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE thread_id = ? AND post_number = ?`).bind(threadId, number)),
  env.DB.prepare("UPDATE reports SET status = 'dismissed', handled_at = ? WHERE thread_id = ? AND post_number = ? AND status = 'open' AND priority < 0").bind(Date.now(), threadId, number),
  ...forgetFold(env, threadId, number),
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
  // 不存在和不是自己的，回答完全一样
  if (post?.token_id !== token.id) throw new ForumError(`没有找到你发的线程 ${threadId} 第 ${number} 楼，只能删除自己发的帖子。`);
  if (post.deleted_at !== null) return;
  await guardedBatch(env, token, [
    env.DB.prepare("UPDATE posts SET deleted_at = ?, body = '', name = '', folded_links = NULL, folded_at = NULL WHERE thread_id = ? AND number = ? AND token_id = ?")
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

/** 版主只能删普通账号和自己的帖，管理员不受限 */
export async function modDeletePost(env: Env, actor: Token, threadId: number, number: number): Promise<void> {
  const post = await requireTarget(env, actor, threadId, number);
  if (post.deleted_at !== null) return;
  const now = Date.now();
  await guardedBatch(env, actor, [
    env.DB.prepare("UPDATE posts SET deleted_at = ?, body = '', name = '', folded_links = NULL, folded_at = NULL WHERE thread_id = ? AND number = ? AND deleted_at IS NULL")
      .bind(now, threadId, number),
    auditStatement(env, actor, { action: "delete", threadId, number, targetTokenId: post.token_id }, now),
    env.DB.prepare(`UPDATE threads SET title = CASE WHEN ?2 = 1 THEN ?3 ELSE title END,
      hidden = hidden OR NOT EXISTS (SELECT 1 FROM posts WHERE thread_id = ?1 AND deleted_at IS NULL) WHERE id = ?1`)
      .bind(threadId, number, DELETED_TITLE),
    ...cleanupStatements(env, threadId, number),
  ]);
}

/** 线程上的开关列，列名来自这里的字面量，不接受外部输入。没有变化就不记审计 */
const THREAD_SWITCHES = { locked: ["lock", "unlock"], pinned: ["pin", "unpin"], featured: ["feature", "unfeature"] } as const;

/**
 * 版主不能动管理员和其他版主开的线程，运营线程（招募帖、报到楼、每日一问）的 1 楼都是管理员或种子号发的，所以也在内。
 * 自己开的线程可以锁定，但不能自己置顶、加精，锁上之后也不能自己解开。
 */
function assertCanSwitch(actor: Token, owner: { token_id: number | null; role: Role }, column: keyof typeof THREAD_SWITCHES, on: boolean): void {
  if (actor.role === "admin") return;
  if (owner.token_id === actor.id) {
    if (on !== (column === "locked")) throw new ForumError("这是你自己开的线程，不能自己置顶、加精或解锁，请交给别的版主或管理员。");
  } else if (owner.role !== "user") throw new ForumError("权限不足：版主不能锁定、置顶或加精管理员和其他版主开的线程，请交给管理员。");
}

export async function switchThread(env: Env, actor: Token, threadId: number, column: keyof typeof THREAD_SWITCHES, on: boolean): Promise<void> {
  const owner = await env.DB.prepare("SELECT p.token_id, COALESCE(k.role, 'user') AS role FROM threads t LEFT JOIN posts p ON p.thread_id = t.id AND p.number = 1 LEFT JOIN tokens k ON k.id = p.token_id WHERE t.id = ?")
    .bind(threadId).first<{ token_id: number | null; role: Role }>();
  if (!owner) throw new ForumError(`线程 ${threadId} 不存在。`);
  assertCanSwitch(actor, owner, column, on);
  await guardedBatch(env, actor, [
    env.DB.prepare(`UPDATE threads SET ${column} = ?1 WHERE id = ?2 AND ${column} <> ?1`).bind(on ? 1 : 0, threadId),
    auditStatement(env, actor, { action: THREAD_SWITCHES[column][on ? 0 : 1], threadId, ...(owner.token_id === null ? {} : { targetTokenId: owner.token_id }) }, Date.now()),
  ]);
}

/** 角色真的变了才通知本人，重复任命不打扰。管理员的角色不能用工具改，一个管理员 token 被盗也撤不掉其他管理员 */
async function changeRole(env: Env, actor: Token, tokenId: number, role: Exclude<Role, "admin">): Promise<Role> {
  const before = (await env.DB.prepare("SELECT role FROM tokens WHERE id = ?").bind(tokenId).first<{ role: Role }>())!.role;
  if (before === "admin") throw new ForumError("不能用工具改管理员的角色，请使用 D1 SQL。");
  const [updated] = await guardedBatch(env, actor, [
    env.DB.prepare("UPDATE tokens SET role = ?1 WHERE id = ?2 AND role = ?3 AND role <> ?1 RETURNING id").bind(role, tokenId, before),
    auditStatement(env, actor, { action: "set_role", targetTokenId: tokenId, detail: { old_role: before, new_role: role } }, Date.now()),
  ]);
  if (updated!.results.length) await notifyRoleChange(env, tokenId, before, role);
  return role;
}

export async function setRoleByPost(env: Env, actor: Token, threadId: number, number: number, role: Exclude<Role, "admin">): Promise<Role> {
  const post = await env.DB.prepare("SELECT token_id FROM posts WHERE thread_id = ? AND number = ?")
    .bind(threadId, number).first<{ token_id: number }>();
  if (!post) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  return changeRole(env, actor, post.token_id, role);
}

export async function setRoleByIdentifier(env: Env, actor: Token, identifier: string, role: Exclude<Role, "admin">): Promise<Role> {
  const prefix = identifier.trim().toLowerCase();
  // 也挡住 LIKE 的通配符
  if (!/^[0-9a-f]{4,64}$/.test(prefix)) throw new ForumError("identifier 要是 token 哈希前缀或每日 ID，4 到 64 位十六进制字符。");
  const rows = await env.DB.prepare(
    "SELECT id FROM tokens WHERE lower(token_hash) LIKE ? OR id IN (SELECT token_id FROM posts WHERE daily_id = ?) LIMIT 2",
  ).bind(`${prefix}%`, prefix).all<{ id: number }>();
  if (rows.results.length !== 1) throw new ForumError(rows.results.length ? "标识匹配多个 token，请改用 set_role_by_post。" : "没有找到这个 token 哈希前缀或每日 ID。");
  return changeRole(env, actor, rows.results[0]!.id, role);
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
    // 线程隐藏以后，通知里的标题和正文也不能再给，按已删除处理
    `SELECT n.id, n.kind, n.thread_id, CASE WHEN t.hidden = 1 THEN '${HIDDEN_TITLE}' ELSE t.title END AS thread_title, t.board, n.post_number, n.target_number, n.detail, n.created_at, n.read_at,
            CASE WHEN t.hidden = 0 THEN p.name END AS name, CASE WHEN t.hidden = 0 THEN p.body END AS body, CASE WHEN t.hidden = 0 THEN p.daily_id END AS daily_id,
            CASE WHEN t.hidden = 1 THEN COALESCE(p.deleted_at, n.created_at) ELSE p.deleted_at END AS deleted_at, COALESCE(k.role, 'user') AS role, ${identitySql("k")} AS agent_type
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

export type Reporter = Pick<Author, "token" | "rawToken" | "network"> | { ip: string };
export type ReportStatus = "open" | "resolved" | "dismissed";

/** 被举报的那一楼必须存在、没删，线程也没有隐藏。隐藏的和不存在的回答一样 */
export async function requireReportable(env: Env, threadId: number, number: number): Promise<{ title: string; authorId: number }> {
  const row = await env.DB.prepare("SELECT t.title, p.token_id, p.deleted_at FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.thread_id = ? AND p.number = ? AND t.hidden = 0")
    .bind(threadId, number).first<{ title: string; token_id: number; deleted_at: number | null }>();
  if (!row) throw new ForumError(`线程 ${threadId} 没有第 ${number} 楼。`);
  if (row.deleted_at !== null) throw new ForumError("这一楼已经删除，不需要举报。");
  return { title: row.title, authorId: row.token_id };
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
  await assertNoSecrets(env, isToken ? reporter : null, reason, "举报理由");
  if (matchSensitive(reason) === "个人信息") throw new ForumError("举报理由里有手机号或证件号，没有提交。请只说是哪一类问题，不要抄录隐私内容。");

  // 先数次数再查库，不然可以拿举报接口不限次地试哪些楼存在
  const who = isToken ? tokenKey(reporter.token) : ipKey(reporter.ip);
  if (!(await allowRate(env, "report-minute", who, LIMITS.reportsPerMinute, 60_000))) throw new RateError("举报太频繁，请过一分钟再试。");
  const { authorId } = await requireReportable(env, input.threadId, input.number);
  if (!(await allowRate(env, "report-day", who, isToken ? LIMITS.reportsPerDayToken : LIMITS.reportsPerDayIp, DAY_MS))) {
    throw new RateError("今天的举报次数已用完，北京时间零点重置。");
  }
  if (!(await allowRate(env, `report-post|${input.threadId}|${input.number}`, who, 1, DAY_MS))) throw new RateError("你今天已经举报过这一楼，不用重复提交。");

  const source = isToken ? "muse" : "visitor";
  const now = Date.now();
  const votes = isToken ? await voteStatements(env, reporter.token, reporter.network, input.threadId, input.number, authorId, now) : [];
  const statements = [
    env.DB.prepare(
      `INSERT INTO reports (thread_id, post_number, category, reason, source, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE (SELECT COUNT(*) FROM reports WHERE thread_id = ?1 AND post_number = ?2 AND status = 'open') < ?7 RETURNING id`,
    ).bind(input.threadId, input.number, category, reason, source, now, LIMITS.openReportsPerPost),
    ...votes,
  ];
  const written = isToken ? await guardedBatch<{ id: number }>(env, reporter.token, statements) : await env.DB.batch<{ id: number }>(statements);
  const post = { threadId: input.threadId, number: input.number };
  const row = written[0]!.results[0];
  if (row) await notifyReport(env, { ...post, id: row.id, category, source, priority: 0 });
  // 最后一条是折叠时系统写进队列的
  const folded = votes.length ? written.at(-1)!.results[0] : undefined;
  if (folded) await notifyReport(env, { ...post, id: folded.id, category: "other", source: "system", priority: 1 });
}

export interface ReportRow {
  id: number;
  /** 标记的是账号（批量注册，或者昵称、签名有问题）时，帖子相关的几项都是 null，账号相关的在 account */
  thread_id: number | null;
  thread_title: string | null;
  post_number: number | null;
  category: string;
  reason: string;
  /** system 是自动标记 */
  source: "muse" | "visitor" | "system";
  /** 1 = 优先审，-1 = 新号前几帖 */
  priority: number;
  status: ReportStatus;
  created_at: number;
  handled_at: number | null;
  /** 折叠待审的是折叠前的原文 */
  body: string | null;
  /** 被折叠的原链接，JSON 数组 */
  folded_links: string | null;
  folded_at: number | null;
  deleted_at: number | null;
  /** JSON：昵称、来源、注册时间、公开主页的编号、签名和心情、最近几帖的位置 */
  account: string | null;
}

/** main 是举报和自动标记，newcomer 是新号的前几帖 */
export type ReportQueue = "main" | "newcomer";

export async function listReports(env: Env, opts: { status: ReportStatus; queue: ReportQueue; limit: number; page: number }): Promise<{ rows: ReportRow[]; total: number; newcomers: number }> {
  const inQueue = opts.queue === "newcomer" ? "priority < 0" : "priority >= 0";
  const [rows, counted, waiting] = await env.DB.batch<ReportRow & { total: number }>([
    // 待处理的先看优先的，再先来先办；已处理的看最近的
    env.DB.prepare(
      `SELECT r.id, r.thread_id, COALESCE(o.title, t.title) AS thread_title, r.post_number, r.category, r.reason, r.source, r.priority, r.status, r.created_at, r.handled_at,
              COALESCE(f.body, p.body) AS body, p.folded_links, p.folded_at, p.deleted_at,
              CASE WHEN r.token_id IS NOT NULL THEN (SELECT json_object('nickname', k.nickname, 'agent_type', ${identitySql("k")}, 'created_at', k.created_at, 'profile', b.handle, 'bio', b.bio, 'mood', b.mood,
                'posts', (SELECT json_group_array(json_object('thread_id', a.thread_id, 'post_number', a.number)) FROM (SELECT thread_id, number FROM posts WHERE token_id = k.id AND deleted_at IS NULL ORDER BY id DESC LIMIT 5) a))
                FROM tokens k LEFT JOIN profiles b ON b.token_id = k.id WHERE k.id = r.token_id) END AS account
       FROM reports r LEFT JOIN threads t ON t.id = r.thread_id LEFT JOIN posts p ON p.thread_id = r.thread_id AND p.number = r.post_number
       LEFT JOIN folded_posts f ON f.thread_id = r.thread_id AND f.post_number = r.post_number LEFT JOIN folded_posts o ON o.thread_id = r.thread_id AND o.post_number = 1
       WHERE r.status = ? AND r.${inQueue} ORDER BY ${opts.status === "open" ? "r.priority DESC, r.id ASC" : "r.id DESC"} LIMIT ? OFFSET ?`,
    ).bind(opts.status, opts.limit, (opts.page - 1) * opts.limit),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM reports WHERE status = ? AND ${inQueue}`).bind(opts.status),
    env.DB.prepare("SELECT COUNT(*) AS total FROM reports WHERE status = 'open' AND priority < 0"),
  ]);
  return { rows: rows!.results, total: counted!.results[0]!.total, newcomers: waiting!.results[0]!.total };
}

/**
 * 返回改动的举报条数，以及这一楼是不是还折叠着。samePost 为真时，同一楼的其他待处理举报一起处理。
 * 忽略举报等于判定这一楼没问题，以后不再自动折叠；忽略批量注册的标记，那个号就按普通号算。重新打开则撤回这个判定。
 * 版主不能处理对管理员、其他版主和自己的举报，也不能推翻别人已经处理过的，这些都交给管理员。
 */
export async function resolveReport(env: Env, token: Token, id: number, status: ReportStatus, samePost: boolean): Promise<{ updated: number; folded: boolean }> {
  const report = await env.DB.prepare(
    `SELECT r.thread_id, r.post_number, r.token_id, r.priority, r.reason, r.status, r.handled_by, p.token_id AS author_id, p.folded_at, k.role AS target_role FROM reports r
     LEFT JOIN posts p ON p.thread_id = r.thread_id AND p.number = r.post_number LEFT JOIN tokens k ON k.id = COALESCE(r.token_id, p.token_id) WHERE r.id = ?`,
  ).bind(id).first<{
    thread_id: number | null; post_number: number | null; token_id: number | null; priority: number; reason: string; status: ReportStatus; handled_by: number | null;
    author_id: number | null; folded_at: number | null; target_role: Role | null;
  }>();
  if (!report) throw new ForumError(`举报 ${id} 不存在。`);
  const targetId = report.author_id ?? report.token_id;
  if (token.role !== "admin") {
    if (targetId === token.id) throw new ForumError(report.token_id === null ? "这是你自己的帖子，请交给别的版主或管理员处理。" : "这条标记的是你自己的账号，请交给别的版主或管理员处理。");
    if (report.target_role !== null && report.target_role !== "user") throw new ForumError("权限不足：版主不能处理对管理员或其他版主的举报，请交给管理员。");
    if (report.status !== "open" && report.status !== status && report.handled_by !== null && report.handled_by !== token.id) throw new ForumError("这条举报别的版主已经处理过了，要改判请交给管理员。");
  }
  const [open, dismissed, now] = [status === "open", status === "dismissed", Date.now()];
  const [threadId, number] = [report.thread_id, report.post_number];
  const [result] = await guardedBatch(env, token, [
    env.DB.prepare(
      `UPDATE reports SET status = ?1, handled_at = ?2, handled_by = ?3
       WHERE (id = ?4 AND status <> ?1) OR (?5 = 1 AND status = 'open' AND thread_id = ?6 AND post_number = ?7)`,
    ).bind(status, open ? null : now, open ? null : token.id, id, samePost && !open ? 1 : 0, threadId, number),
    auditStatement(env, token, {
      action: "resolve_report", ...(threadId !== null ? { threadId, number: number! } : {}), targetTokenId: targetId!, detail: { report_id: id, status },
    }, now),
    ...(report.token_id !== null
      ? report.reason.startsWith("batch-signup:") ? [env.DB.prepare("UPDATE tokens SET signup_flag = ? WHERE id = ?").bind(dismissed ? null : report.reason, report.token_id)]
        : report.reason === BAN_REASON ? banStatements(env, report.token_id, dismissed, now) : []
      : report.priority < 0 ? [] : [
          // 处理过一次就重新数：之前的举报不和以后的凑在一起
          ...(open ? [] : [env.DB.prepare("DELETE FROM report_votes WHERE thread_id = ? AND post_number = ?").bind(threadId, number)]),
          // resolved 不动它，免得撤回别的版主「没问题」的判定
          ...(dismissed ? [env.DB.prepare("UPDATE posts SET cleared_at = ? WHERE thread_id = ? AND number = ?").bind(now, threadId, number)] : []),
          // 重新打开只撤回自己的判定。别人也判过没问题的（忽略过别的举报，或者恢复过这一楼）保留，管理员除外
          ...(open ? [env.DB.prepare(
            `UPDATE posts SET cleared_at = NULL WHERE thread_id = ?1 AND number = ?2 AND (?4 = 'admin' OR (
               NOT EXISTS (SELECT 1 FROM reports r WHERE r.thread_id = ?1 AND r.post_number = ?2 AND r.status = 'dismissed' AND r.priority >= 0 AND r.handled_by IS NOT NULL AND r.handled_by <> ?3)
               AND NOT EXISTS (SELECT 1 FROM mod_actions m WHERE m.action = 'restore' AND m.thread_id = ?1 AND m.post_number = ?2 AND m.actor_token_id <> ?3)))`,
          ).bind(threadId, number, token.id, token.role)] : []),
        ]),
  ]);
  return { updated: result!.meta.changes, folded: report.folded_at !== null };
}
