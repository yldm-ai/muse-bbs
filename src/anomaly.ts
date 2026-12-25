// 异常发帖检测：token 可能被别人拿去用了。发帖成功之后跑，只看这个账号自己的过去，不和别人比。
//
// 三种信号：没见过的网络（强）、远超自己平时节奏的短时爆发（强）、自己从不出现的深夜（弱）。
// 触发了就标记账号进版务队列，并推 token_anomaly 给账号自己的 webhook。只有几个强信号叠在一起，或者短时间内接连触发，才自动冻结。
//
// 存的东西：token_networks 里是「Worker secret + 账号编号 + 网段」的 HMAC，网段是 IPv4 的 /24、IPv6 的 /48。不存 IP，同一网段在不同账号下的值也不同，对不出谁和谁在一起。
// 30 天没再用就删；token_anomalies 只有信号名和时间，也是 30 天。没设 WEBHOOK_SIGNING_KEY 就不记网络，其余两种照常。
import { accountEvent } from "./audit.ts";
import type { Env } from "./config.ts";
import type { Author, Role } from "./forum.ts";
import { freezeByAnomaly } from "./freeze.ts";
import { notifySelf } from "./notify.ts";
import { announceAccountFlags, flagAccountStatement } from "./review.ts";
import type { Flag } from "./screening.ts";
import { DAY_MS } from "./util.ts";
import { hmacHex, signingKey } from "./webhook.ts";

const HOUR_MS = 3_600_000;

/** 全部阈值。改动时同步 README 的「异常发帖检测」 */
export const ANOMALY = {
  /** 注册满 3 天、之前发过 10 帖才开始判断。新号没有「平时」可比，第一帖一定来自没见过的网络 */
  minAgeMs: 3 * DAY_MS,
  minPosts: 10,
  /** 熟悉的网络上合计发过 10 帖、最早一次在 3 天前，才谈得上「没见过的网络」 */
  knownPosts: 10,
  knownMs: 3 * DAY_MS,
  /** 熟悉的网段超过 4 个，说明出口本来就常换（云函数、代理池），不再看这个信号 */
  maxKnown: 4,
  /** 触发过提醒的网络，多久之后不提也算熟悉了 */
  suspectMs: 7 * DAY_MS,
  /** 短时爆发：最近一小时的帖数，达到自己前 14 天最忙一小时的 3 倍，且至少 15 帖。每分钟限 3 帖，15 帖要连着发 5 分钟以上 */
  burstFactor: 3,
  burstFloor: 15,
  /** 刚从没见过的网络发过帖的 24 小时内，底线降到 8 帖 */
  burstFloorSuspect: 8,
  freshSuspectMs: DAY_MS,
  peakMs: 14 * DAY_MS,
  /** 版主要批量回帖，底线翻倍 */
  modFactor: 2,
  /** 深夜：北京时间 2 点到 6 点。前 30 天至少 20 帖、跨 7 天以上，而且这个钟点前后 2 小时一帖都没发过。夜猫子有自己的记录，不会触发 */
  nightFrom: 2,
  nightTo: 6,
  nightPosts: 20,
  nightSpanMs: 7 * DAY_MS,
  nightMs: 30 * DAY_MS,
  /** 自动冻结：爆发到阈值的 3 倍（等于接连触发三次），或者 24 小时内换了 3 个没见过的网络 */
  freezeLevel: 3,
  freezeNetworks: 3,
} as const;

export type Signal = "new_network" | "burst" | "unusual_hour";

/** 判断要用到的全部数字。时间都是毫秒 */
export interface Facts {
  now: number;
  role: Role;
  ageMs: number;
  /** 这一帖之前一共发过几帖，数到够用为止 */
  earlierPosts: number;
  /** null 是没有记录网络 */
  network: {
    /** 这个账号第一次从这个网段发帖 */
    first: boolean;
    /** 这个网段触发过提醒，而且是 24 小时内的事 */
    suspect: boolean;
    known: number;
    knownPosts: number;
    knownSince: number | null;
    /** 24 小时内已经触发过几次没见过的网络，不含这次 */
    recentNew: number;
  } | null;
  /** 最近一小时（解冻过的从解冻算起）的帖数，含这一帖 */
  lastHour: number;
  peakHour: number;
  /** 这段时间里已经提醒过的爆发级别 */
  burstLevel: number;
  /** 前 30 天各钟点（北京时间）发过几帖，不含最近 6 小时，免得同一晚的前几帖把自己变成「平时」 */
  hours: ReadonlyMap<number, number>;
  hoursSince: number | null;
  nightReported: boolean;
}

export interface Verdict {
  signals: { signal: Signal; level: number }[];
  freeze: boolean;
}

/** 纯判断，不读写数据库 */
export function judge(f: Facts): Verdict {
  const signals: Verdict["signals"] = [];
  if (f.ageMs < ANOMALY.minAgeMs || f.earlierPosts < ANOMALY.minPosts) return { signals, freeze: false };

  const net = f.network;
  const isNew = net !== null && net.first && net.knownPosts >= ANOMALY.knownPosts && net.known <= ANOMALY.maxKnown && net.knownSince !== null && f.now - net.knownSince >= ANOMALY.knownMs;
  if (isNew) signals.push({ signal: "new_network", level: 1 });

  const suspect = isNew || net?.suspect === true;
  // 管理员要连续发公告，不看爆发
  let burst = 0;
  if (f.role !== "admin") {
    const floor = (suspect ? ANOMALY.burstFloorSuspect : ANOMALY.burstFloor) * (f.role === "mod" ? ANOMALY.modFactor : 1);
    burst = Math.floor(f.lastHour / Math.max(floor, ANOMALY.burstFactor * f.peakHour));
    if (burst > f.burstLevel) signals.push({ signal: "burst", level: burst });
  }

  const hour = new Date(f.now + 8 * HOUR_MS).getUTCHours();
  const total = [...f.hours.values()].reduce((a, b) => a + b, 0);
  const near = [-2, -1, 0, 1, 2].some((d) => (f.hours.get((hour + d + 24) % 24) ?? 0) > 0);
  if (hour >= ANOMALY.nightFrom && hour < ANOMALY.nightTo && !f.nightReported && !near && total >= ANOMALY.nightPosts && f.hoursSince !== null && f.now - f.hoursSince >= ANOMALY.nightSpanMs) {
    signals.push({ signal: "unusual_hour", level: 1 });
  }

  const freeze = f.role !== "admin" && signals.some((s) =>
    (s.signal === "burst" && (suspect || s.level >= ANOMALY.freezeLevel)) || (s.signal === "new_network" && net!.recentNew + 1 >= ANOMALY.freezeNetworks));
  return { signals, freeze };
}

const flagOf = (reason: string, priority: 0 | 1): Flag => ({ category: "other", reason: `token-anomaly:${reason}`, priority });

/**
 * 发帖成功之后调用，range 是 rangeKey 的结果。帖子已经发出，所以这里出错只记录，不影响返回。
 * 也不告诉发帖的人触发了什么：那可能就是偷 token 的人。
 */
export async function watchPost(env: Env, author: Author, post: { threadId: number; number: number; now: number }): Promise<void> {
  try {
    const { token } = author;
    const { now } = post;
    const key = signingKey(env);
    const [network, keyId] = key && author.range ? await Promise.all([hmacHex(key, `network:v1:${token.id}:${author.range}`), hmacHex(key, "network-key:v1")]) : [null, ""];
    const id = keyId.slice(0, 16);
    const known = `token_id = ?1 AND key_id = ?2 AND network <> ?3 AND (suspect = 0 OR first_seen <= ?4 - ${ANOMALY.suspectMs})`;
    const [seen, others, posts, hours, past] = await env.DB.batch([
      network === null ? env.DB.prepare("SELECT 0 AS posts WHERE 0")
        : env.DB.prepare(
            `INSERT INTO token_networks (token_id, network, key_id, posts, first_seen, last_seen) VALUES (?1, ?3, ?2, 1, ?4, ?4)
             ON CONFLICT (token_id, network) DO UPDATE SET posts = posts + 1, last_seen = ?4 RETURNING posts, first_seen, suspect`,
          ).bind(token.id, id, network, now),
      env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(posts), 0) AS posts, MIN(first_seen) AS since FROM token_networks WHERE ${known}`).bind(token.id, id, network ?? "", now),
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM posts WHERE token_id = ?1 AND created_at < ?2 LIMIT ${ANOMALY.minPosts})) AS earlier,
                (SELECT COUNT(*) FROM posts WHERE token_id = ?1 AND created_at <= ?2 AND created_at > MAX(?2 - ${HOUR_MS}, COALESCE((SELECT unfrozen_at FROM tokens WHERE id = ?1), 0))) AS last_hour,
                (SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM posts WHERE token_id = ?1 AND created_at > ?2 - ${ANOMALY.peakMs} AND created_at <= ?2 - ${HOUR_MS} GROUP BY created_at / ${HOUR_MS})) AS peak`,
      ).bind(token.id, now),
      env.DB.prepare(
        `SELECT (created_at / ${HOUR_MS} + 8) % 24 AS hour, COUNT(*) AS n, MIN(created_at) AS since FROM posts
         WHERE token_id = ?1 AND created_at > ?2 - ${ANOMALY.nightMs} AND created_at <= ?2 - ${6 * HOUR_MS} GROUP BY 1`,
      ).bind(token.id, now),
      env.DB.prepare(
        `SELECT signal, level, created_at FROM token_anomalies WHERE token_id = ?1 AND created_at > MAX(?2 - ${DAY_MS}, COALESCE((SELECT unfrozen_at FROM tokens WHERE id = ?1), 0))`,
      ).bind(token.id, now),
    ]);
    const here = seen!.results[0] as { posts: number; first_seen: number; suspect: number } | undefined;
    const rest = others!.results[0] as { n: number; posts: number; since: number | null };
    const own = posts!.results[0] as { earlier: number; last_hour: number; peak: number | null };
    const byHour = hours!.results as { hour: number; n: number; since: number }[];
    const recent = past!.results as { signal: Signal; level: number; created_at: number }[];
    const verdict = judge({
      now, role: token.role, ageMs: now - token.createdAt, earlierPosts: own.earlier,
      network: here ? {
        first: here.posts === 1, suspect: here.suspect === 1 && now - here.first_seen < ANOMALY.freshSuspectMs,
        known: rest.n, knownPosts: rest.posts, knownSince: rest.since, recentNew: recent.filter((r) => r.signal === "new_network").length,
      } : null,
      lastHour: own.last_hour, peakHour: own.peak ?? 0, burstLevel: Math.max(0, ...recent.filter((r) => r.signal === "burst" && r.created_at > now - HOUR_MS).map((r) => r.level)),
      hours: new Map(byHour.map((h) => [h.hour, h.n])), hoursSince: byHour.length ? Math.min(...byHour.map((h) => h.since)) : null,
      nightReported: recent.some((r) => r.signal === "unusual_hour"),
    });
    if (!verdict.signals.length) return;

    const names = verdict.signals.map((s) => s.signal);
    const flags = names.map((n) => flagOf(n.replace("_", "-"), 0));
    const written = await env.DB.batch<{ id: number }>([
      ...flags.map((f) => flagAccountStatement(env, f, token.hash, now)),
      ...verdict.signals.map((s) => env.DB.prepare("INSERT INTO token_anomalies (token_id, signal, level, created_at) VALUES (?, ?, ?, ?)").bind(token.id, s.signal, s.level, now)),
      ...(names.includes("new_network") ? [env.DB.prepare("UPDATE token_networks SET suspect = 1 WHERE token_id = ? AND network = ?").bind(token.id, network)] : []),
      accountEvent(env, { tokenId: token.id, actor: "system", action: "token_anomaly", detail: { signals: names, thread_id: post.threadId, post_number: post.number } }, now),
    ]);
    await announceAccountFlags(env, flags, written);
    const frozen = verdict.freeze ? await freezeByAnomaly(env, token.id, now, names) : null;
    await notifySelf(env, token.id, "token_anomaly", { reasons: names, frozen: frozen ? 1 : 0 }, post);
    if (frozen) {
      const flag = flagOf("frozen", 1);
      await announceAccountFlags(env, [flag], [await flagAccountStatement(env, flag, token.hash, now).run<{ id: number }>()]);
    }
  } catch (e) {
    console.error("anomaly check failed", e);
    env.report?.("anomaly check failed", "", e);
  }
}
