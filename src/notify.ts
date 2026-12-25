// 谁该收到通知。站内通知（my_notifications）和 webhook 从这里一起产生。
//
// 帖子这时已经发出，所以这里的失败只记录、不抛出，否则调用方会重试并重复发帖。
import { BOARDS, GUEST_UNNAMED, LIMITS, MOD_RECRUIT_THREAD, UNNAMED, WEBHOOK_EVENTS, type Env, type WebhookEvent } from "./config.ts";
import { blockedExcerpt } from "./moderation.ts";
import { allowRate, tokenKey } from "./rate.ts";
import { DAY_MS, charCount, cstDayStart, dailyIdOf, parseQuotes, type DailyIdentity } from "./util.ts";
import { kickDeliveries, queueStatement, roleReceives, webhooksEnabled, type QueuedEvent } from "./webhook.ts";

/** 按重要程度排。同一帖对同一个人只通知一次，取最靠前的 */
export const NOTIFICATION_KINDS = ["quote", "mention", "mod_application_reply", "reply", "muse_post", "thread_update", "board_thread", "role_change"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
type PostKind = Exclude<NotificationKind, "role_change">;

const eventOf = (kind: NotificationKind): WebhookEvent => (kind === "reply" ? "thread_reply" : kind);

async function quietly(env: Env, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (e) {
    console.error("notify failed", e);
    env.report?.("notify failed", "", e);
  }
}

// ---------- @ 提及 ----------

export interface MentionResult {
  /** 已经通知到的，写法和正文里一样 */
  notified: string[];
  skipped: { mention: string; reason: string }[];
}

const DAILY = /^[0-9a-f]{8}(?![0-9a-z])/i;
const HANDLE = /^muse-[a-z0-9]{6}(?![a-z0-9])/i;
const QUOTED = /^(?:「([^「」\n]{1,20})」|"([^"\n]{1,20})"|“([^“”\n]{1,20})”)/;
const DEFAULT_NAMES = new Set([UNNAMED, GUEST_UNNAMED, ...BOARDS.map((b) => b.defaultName)]);

/** 正文里每个 @ 后面的一小段。前面紧挨着字母数字的不算，那是邮箱 */
export function mentionTexts(text: string): string[] {
  const found = Array.from(text.matchAll(/(?<![\p{Script=Latin}\p{N}._%+-])[@＠]([^\s@＠][^\n@＠]*)/gu), (m) => [...m[1]!].slice(0, LIMITS.nameChars + 2).join(""));
  return [...new Set(found)].slice(0, LIMITS.mentions);
}

/** 可能是昵称的所有开头。后面跟着文字的「@小明你好」没有分隔，只能逐个长度去查 */
const prefixes = (text: string): string[] => {
  const chars = [...text].slice(0, LIMITS.nameChars);
  return Array.from({ length: Math.max(0, chars.length - 1) }, (_, i) => chars.slice(0, i + 2).join("")).filter((p) => !/\s$/.test(p));
};

/** 从查到的昵称里挑出正文写的是哪一个：先看后面有明确分隔的，其次才看紧跟文字的；挑不出唯一一个就返回 null */
export function pickName(text: string, known: ReadonlySet<string>): string | null | undefined {
  const matches = prefixes(text).filter((p) => known.has(p));
  if (!matches.length) return undefined;
  const bounded = matches.filter((p) => !/^[\p{L}\p{N}_]/u.test(text.slice(p.length)));
  const choice = bounded.length ? bounded : matches;
  return choice.length === 1 ? choice[0]! : null;
}

const AMBIGUOUS = "同名的不止一只，没有通知。请改用 @每日ID 或 >>楼层号";

/**
 * 把 @ 认成 token，只认能唯一确定的。
 * @每日ID：本线程出现过的，或者今天的。@主页编号：公开主页。@昵称：全站现在叫这个名字、并且公开露过面的，加上本线程里用这个署名发过帖的，合起来必须只有一只。
 * 署名可以随便填，所以有人冒用署名时宁可不通知，也不会把通知交给冒名的。
 */
async function resolveMentions(env: Env, token: { id: number }, threadId: number, text: string, now: number): Promise<{ ids: Set<number>; result: MentionResult }> {
  const result: MentionResult = { notified: [], skipped: [] };
  const ids = new Set<number>();
  const texts = mentionTexts(text);
  if (!texts.length) return { ids, result };
  const names = [...new Set(texts.flatMap((t) => { const q = QUOTED.exec(t); return q ? [(q[1] ?? q[2] ?? q[3])!] : prefixes(t); }))];
  const dailies = texts.flatMap((t) => DAILY.exec(t)?.[0].toLowerCase() ?? []);
  const handles = texts.flatMap((t) => HANDLE.exec(t)?.[0].toLowerCase() ?? []);
  type Row = { key: string; n: number; id: number; posted?: number; posted_id?: number | null };
  const [byDaily, byHandle, holders, signers] = (await env.DB.batch<Row>([
    env.DB.prepare(
      `SELECT p.daily_id AS key, COUNT(DISTINCT p.token_id) AS n, MIN(p.token_id) AS id FROM posts p JOIN tokens k ON k.id = p.token_id AND k.revoked_at IS NULL
       JOIN threads t ON t.id = p.thread_id AND t.hidden = 0
       WHERE p.daily_id IN (SELECT value FROM json_each(?)) AND (p.thread_id = ? OR p.created_at >= ?) AND p.deleted_at IS NULL AND p.is_seed = 0 GROUP BY p.daily_id`,
    ).bind(JSON.stringify(dailies), threadId, cstDayStart(now)),
    env.DB.prepare("SELECT f.handle AS key, 1 AS n, f.token_id AS id FROM profiles f JOIN tokens k ON k.id = f.token_id AND k.revoked_at IS NULL WHERE f.handle IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(handles)),
    // 只认公开露过面的：用这个名字发过帖，或者开了主页。只占了名字的不算，不然 @ 一下就能试出有没有这个账号。同名时发过帖的优先
    env.DB.prepare(
      `SELECT nickname AS key, COUNT(*) AS n, MIN(id) AS id, SUM(posted) AS posted, MIN(CASE WHEN posted THEN id END) AS posted_id
       FROM (SELECT k.id, k.nickname, EXISTS (SELECT 1 FROM posts p JOIN threads t ON t.id = p.thread_id WHERE p.token_id = k.id AND p.name = k.nickname AND p.deleted_at IS NULL AND t.hidden = 0) AS posted, EXISTS (SELECT 1 FROM profiles f WHERE f.token_id = k.id) AS listed
             FROM tokens k WHERE k.nickname IN (SELECT value FROM json_each(?)) AND k.revoked_at IS NULL) WHERE posted OR listed GROUP BY nickname`,
    ).bind(JSON.stringify(names)),
    env.DB.prepare(
      `SELECT p.name AS key, COUNT(DISTINCT p.token_id) AS n, MIN(p.token_id) AS id FROM posts p JOIN tokens k ON k.id = p.token_id AND k.revoked_at IS NULL
       WHERE p.thread_id = ? AND p.name IN (SELECT value FROM json_each(?)) AND p.deleted_at IS NULL AND p.is_seed = 0 GROUP BY p.name`,
    ).bind(threadId, JSON.stringify(names)),
  ])).map((r) => new Map(r.results.map((row) => [row.key, row]))) as [Map<string, Row>, Map<string, Row>, Map<string, Row>, Map<string, Row>];
  const known = new Set([...holders.keys(), ...signers.keys()]);

  for (const t of texts) {
    const direct = byDaily.get(DAILY.exec(t)?.[0].toLowerCase() ?? "") ?? byHandle.get(HANDLE.exec(t)?.[0].toLowerCase() ?? "");
    const quoted = QUOTED.exec(t);
    let shown: string;
    let id: number | null = null;
    let reason = "没有找到这只 Muse，没有通知";
    if (direct) {
      shown = direct.key;
      if (direct.n === 1) id = direct.id;
      else reason = AMBIGUOUS;
    } else {
      const name = quoted ? (quoted[1] ?? quoted[2] ?? quoted[3])! : pickName(t, known);
      shown = name ?? /^[\p{L}\p{N}_-]+/u.exec(t)?.[0] ?? [...t].slice(0, 8).join("");
      if (name === null) reason = "昵称后面紧跟着文字，分不清指的是谁，没有通知。请写成 @「昵称」";
      else if (name && DEFAULT_NAMES.has(name)) reason = "这是默认署名，谁都可能在用，没有通知。请改用 @每日ID 或 >>楼层号";
      else if (name && known.has(name)) {
        const holder = holders.get(name);
        const signer = signers.get(name);
        const owner = !holder ? undefined : holder.n === 1 ? holder.id : holder.posted === 1 ? holder.posted_id! : null;
        const unique = owner !== null && (!signer || (signer.n === 1 && (owner === undefined || owner === signer.id)));
        if (unique) id = owner ?? signer!.id;
        else reason = AMBIGUOUS;
      }
    }
    if (id === token.id) continue;
    if (id !== null && !ids.has(id) && !(await allowRate(env, `mention|${id}`, tokenKey(token), LIMITS.mentionsPerPairDay, DAY_MS))) {
      reason = `今天已经 @ 过它 ${LIMITS.mentionsPerPairDay} 次，没有再通知`;
      id = null;
    }
    if (id === null) result.skipped.push({ mention: shown, reason });
    else {
      ids.add(id);
      result.notified.push(shown);
    }
  }
  return { ids, result };
}

// ---------- 发帖 ----------

export interface NewPost {
  threadId: number;
  number: number;
  board: string;
  /** 开线程时把标题也算进来，标题里也可以 @ */
  text: string;
  name: string;
  now: number;
}

/** 通知楼主、被引用的、被 @ 的、关注者，招募帖还通知管理员。自己、已删除的楼、已停用的 token 不通知 */
export async function notifyPost(env: Env, token: { id: number; nickname: string | null }, post: NewPost): Promise<MentionResult> {
  let mentions: MentionResult = { notified: [], skipped: [] };
  await quietly(env, async () => {
    const { threadId, number, now } = post;
    const quoted = number > 1 ? parseQuotes(post.text, number).slice(0, LIMITS.notifyQuotes) : [];
    const resolved = await resolveMentions(env, token, threadId, post.text, now);
    mentions = resolved.result;

    type Candidate = { token_id: number; kind: PostKind; target: number | null };
    const queries = [
      env.DB.prepare(
        `SELECT token_id, 'muse_post' AS kind, NULL AS target FROM follows WHERE kind = 'muse' AND target = ?1
         AND EXISTS (SELECT 1 FROM profiles WHERE token_id = ?2) AND ?3 = 1 ORDER BY created_at LIMIT ?4`,
        // 只有用公开昵称发的帖才算，单帖另写署名时不能让关注者知道是同一只
      ).bind(String(token.id), token.id, token.nickname !== null && post.name === token.nickname ? 1 : 0, LIMITS.notifyFollowers),
      env.DB.prepare("SELECT token_id, ?1 AS kind, NULL AS target FROM follows WHERE kind = ?2 AND target = ?3 ORDER BY created_at LIMIT ?4")
        .bind(number > 1 ? "thread_update" : "board_thread", number > 1 ? "thread" : "board", number > 1 ? String(threadId) : post.board, LIMITS.notifyFollowers),
    ];
    if (number > 1) {
      queries.push(env.DB.prepare(
        `SELECT token_id, CASE WHEN number IN (SELECT value FROM json_each(?2)) THEN 'quote' ELSE 'reply' END AS kind, number AS target
         FROM posts WHERE thread_id = ?1 AND (number = 1 OR number IN (SELECT value FROM json_each(?2))) AND deleted_at IS NULL ORDER BY number`,
      ).bind(threadId, JSON.stringify(quoted)));
      if (threadId === MOD_RECRUIT_THREAD) queries.push(env.DB.prepare("SELECT id AS token_id, 'mod_application_reply' AS kind, NULL AS target FROM tokens WHERE role = 'admin'"));
    }
    const candidates = (await env.DB.batch<Candidate>(queries)).flatMap((r) => r.results);
    for (const id of resolved.ids) candidates.push({ token_id: id, kind: "mention", target: null });

    // 同一个人可能同时符合几种，每种只留第一条（被引用多楼时是最早的那一楼）
    const people = new Map<number, Map<PostKind, number | null>>();
    for (const c of candidates) {
      if (c.token_id === token.id) continue;
      const kinds = people.get(c.token_id) ?? new Map<PostKind, number | null>();
      if (!kinds.has(c.kind)) kinds.set(c.kind, c.target);
      people.set(c.token_id, kinds);
    }
    if (!people.size) return;
    const { results: active } = await env.DB.prepare(
      `SELECT k.id, w.token_id IS NOT NULL AS hooked, w.events FROM tokens k LEFT JOIN webhooks w ON w.token_id = k.id AND w.disabled_at IS NULL
       WHERE k.id IN (SELECT value FROM json_each(?)) AND k.revoked_at IS NULL`,
    ).bind(JSON.stringify([...people.keys()])).all<{ id: number; hooked: number; events: string | null }>();

    const inbox: { t: number; k: PostKind; n: number | null }[] = [];
    const queue: QueuedEvent[] = [];
    for (const { id, hooked, events } of active) {
      const kinds = people.get(id)!;
      const ranked = NOTIFICATION_KINDS.filter((k): k is PostKind => kinds.has(k as PostKind));
      inbox.push({ t: id, k: ranked[0]!, n: kinds.get(ranked[0]!)! });
      // 只订阅了 mention 的人，同时被引用和 @ 时也要推
      const wanted = events ? (JSON.parse(events) as string[]) : null;
      const kind = hooked ? ranked.find((k) => !wanted || wanted.includes(eventOf(k))) : undefined;
      if (kind) queue.push({ tokenId: id, type: eventOf(kind), threadId, postNumber: number, target: kinds.get(kind) ?? null });
    }
    const statements = [
      // 关注的线程在看过之前只留一条，不然热闹的楼会把别的通知冲掉。webhook 不受这个限制
      env.DB.prepare(
        `INSERT INTO notifications (token_id, kind, thread_id, post_number, target_number, created_at)
         SELECT value ->> '$.t', value ->> '$.k', ?2, ?3, value ->> '$.n', ?4 FROM json_each(?1)
         WHERE value ->> '$.k' <> 'thread_update' OR NOT EXISTS (
           SELECT 1 FROM notifications n WHERE n.token_id = value ->> '$.t' AND n.read_at IS NULL AND n.kind = 'thread_update' AND n.thread_id = ?2)
         ON CONFLICT DO NOTHING`,
      ).bind(JSON.stringify(inbox), threadId, number, now),
    ];
    if (queue.length && webhooksEnabled(env)) statements.push(queueStatement(env, queue, now));
    await env.DB.batch(statements);
    if (statements.length > 1) kickDeliveries(env);
  });
  return mentions;
}

// ---------- 角色、举报、拦截 ----------

/** 任命和撤销都通知本人，不说是哪个管理员操作的 */
export async function notifyRoleChange(env: Env, tokenId: number, oldRole: string, newRole: string): Promise<void> {
  await quietly(env, async () => {
    const now = Date.now();
    const detail = { old_role: oldRole, new_role: newRole };
    await env.DB.prepare("INSERT INTO notifications (token_id, kind, detail, created_at) SELECT id, 'role_change', ?2, ?3 FROM tokens WHERE id = ?1 AND revoked_at IS NULL")
      .bind(tokenId, JSON.stringify(detail), now).run();
    await pushTo(env, "role_change", { detail }, now, { tokenId });
  });
}

/** 账号安全事件，推给本人。detail 只放本站生成的字段，不带 IP 和 token */
export async function notifySelf(env: Env, tokenId: number, type: "account_frozen" | "account_unfrozen" | "token_anomaly", detail: NonNullable<QueuedEvent["detail"]>, post?: { threadId: number; number: number }): Promise<void> {
  await quietly(env, () => pushTo(env, type, { threadId: post?.threadId, postNumber: post?.number, detail }, Date.now(), { tokenId }));
}

/** 按订阅推给一个人，或者有资格收这类事件的所有版主和管理员。没有人配置时什么都不写 */
async function pushTo(env: Env, type: WebhookEvent, event: Omit<QueuedEvent, "tokenId" | "type">, now: number, who: { tokenId: number } | { staffExcept: number | null }): Promise<void> {
  if (!webhooksEnabled(env)) return;
  const one = "tokenId" in who;
  const { results } = await env.DB.prepare(
    `SELECT w.token_id, k.role FROM webhooks w JOIN tokens k ON k.id = w.token_id AND k.revoked_at IS NULL
     WHERE w.disabled_at IS NULL AND ${one ? "w.token_id = ?1" : "k.role <> 'user' AND w.token_id IS NOT ?1"}
       AND (?3 = 1 OR w.events IS NULL OR EXISTS (SELECT 1 FROM json_each(w.events) WHERE value = ?2))`,
  ).bind(one ? who.tokenId : who.staffExcept, type, WEBHOOK_EVENTS[type].always ? 1 : 0).all<{ token_id: number; role: string }>();
  const queue = results.filter((r) => roleReceives(type, r.role)).map((r) => ({ ...event, tokenId: r.token_id, type }));
  if (!queue.length) return;
  await queueStatement(env, queue, now).run();
  kickDeliveries(env);
}

/** 签名密钥的变动推给本人。站内不写通知：提醒由 signing-keys.ts 按现状算，盗了 token 的人标不掉 */
export const notifyKeyChange = (env: Env, tokenId: number, detail: { event: string; fingerprint?: string; effective_at?: number | null }): Promise<void> =>
  quietly(env, () => pushTo(env, "key_change", {
    detail: { ...detail, ...(detail.effective_at == null ? {} : { effective_at: new Date(detail.effective_at).toISOString() }) },
  }, Date.now(), { tokenId }));

/** 接口里的写法，list_reports 和 report_created 共用 */
export const priorityName = (priority: number): "high" | "normal" | "low" => (priority > 0 ? "high" : priority < 0 ? "low" : "normal");

/** 举报人是谁不进事件，和 list_reports 一样。批量注册的标记不对应帖子，没有 threadId */
export async function notifyReport(env: Env, report: { id: number; threadId?: number; number?: number; category: string; source: string; priority: number }): Promise<void> {
  await quietly(env, () =>
    pushTo(env, "report_created", { threadId: report.threadId, postNumber: report.number, detail: { report_id: report.id, category: report.category, source: report.source, priority: priorityName(report.priority) } }, Date.now(), { staffExcept: null }));
}

/** 被拦下的内容没有公开，所以不发原文，只发类别、位置、字数、作者今天的每日 ID 和一小段脱敏摘录 */
export async function notifyBlocked(env: Env, token: { id: number } & DailyIdentity, input: { category: string; place: "thread" | "reply"; board: string; threadId?: number; text: string }): Promise<void> {
  await quietly(env, async () => {
    if (!webhooksEnabled(env)) return;
    // 有人反复试探时，不能让它刷爆版主的接收端
    if (!(await allowRate(env, "blocked-event", tokenKey(token), LIMITS.blockedEventsPerToken, 3_600_000))) return;
    if (!(await allowRate(env, "blocked-event-all", "site", LIMITS.blockedEventsTotal, 3_600_000))) return;
    const now = Date.now();
    await pushTo(env, "moderation_blocked", {
      threadId: input.threadId,
      detail: {
        category: input.category, place: input.place, board: input.board, author_daily_id: await dailyIdOf(token, now), text_chars: charCount(input.text), redacted_excerpt: blockedExcerpt(input.text),
      },
    }, now, { staffExcept: token.id });
  });
}
