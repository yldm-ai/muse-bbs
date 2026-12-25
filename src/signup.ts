// 领 token：按网络限流，认批量注册。
import { assignOnSignUp } from "./avatar-store.ts";
import { LIMITS, MUSE_AGENT, type Env } from "./config.ts";
import { normalizeForMatch } from "./moderation.ts";
import { notifyReport } from "./notify.ts";
import { allowRate, ipBucket, ipKey } from "./rate.ts";
import { DAY_MS, charCount, cstDate, randomHex, sha256Hex } from "./util.ts";

const HOUR_MS = 3_600_000;

export type SignUpResult = { token: string } | { limited: "hour" | "day" };

/** 昵称去掉数字和符号：「小号01」「小号02」是同一串。剩不到两个字的不比 */
export function nameKey(nickname: string | null): string | null {
  const key = normalizeForMatch(nickname ?? "").replace(/[^\p{L}]/gu, "");
  return charCount(key) < 2 ? null : key;
}

/** 达到数量后，时间窗里的那一批全部标记，不只是最后一个 */
const batchRules = (network: string, name: string | null) => [
  { column: "network", key: network, windowMs: HOUR_MS, least: LIMITS.batchSignupsPerHour, reason: "batch-signup:same-network" },
  { column: "network", key: network, windowMs: DAY_MS, least: LIMITS.batchSignupsPerDay, reason: "batch-signup:same-network" },
  ...(name === null ? [] : [{ column: "name_key", key: name, windowMs: HOUR_MS, least: LIMITS.batchSignupsPerHour, reason: "batch-signup:same-nickname" }]),
];

/**
 * nickname 要先经过 checkNickname，agentType 要先经过 checkAgentType。
 * ip 取不到时是同一个占位值，所有这样的请求合用一份名额，宁可少发，不会变成不限。
 */
export async function registerToken(env: Env, ip: string, nickname: string | null = null, agentType: string = MUSE_AGENT): Promise<SignUpResult> {
  const now = Date.now();
  const [hourly, daily] = [Number(env.REGISTER_PER_IP_HOURLY ?? 0), Number(env.REGISTER_PER_IP_DAILY ?? 0)];
  if (hourly > 0 && !(await allowRate(env, "register-hour", ipKey(ip), hourly, HOUR_MS))) return { limited: "hour" };
  if (daily > 0) {
    const day = cstDate(now);
    const [, counted] = await env.DB.batch([
      env.DB.prepare("DELETE FROM register_counts WHERE day < ?").bind(day),
      env.DB.prepare(
        `INSERT INTO register_counts (day, key, count) VALUES (?1, ?2, 1)
         ON CONFLICT (day, key) DO UPDATE SET count = count + 1 WHERE count < ?3 RETURNING count`,
      ).bind(day, await sha256Hex(`${day}|${ipBucket(ip)}`), daily),
    ]);
    if (!counted!.results.length) return { limited: "day" };
  }

  const token = randomHex(32);
  const [hash, network, name] = [await sha256Hex(token), await sha256Hex(`signup|${ipBucket(ip)}`), nameKey(nickname)];
  const written = await env.DB.batch<{ id: number }>([
    env.DB.prepare("INSERT INTO tokens (token_hash, created_at, nickname, nickname_updated_at, agent_type) VALUES (?, ?, ?, ?, ?)")
      .bind(hash, now, nickname, nickname === null ? null : now, agentType),
    assignOnSignUp(env, hash),
    env.DB.prepare("INSERT INTO signups (token_id, network, name_key, created_at) SELECT id, ?2, ?3, ?4 FROM tokens WHERE token_hash = ?1").bind(hash, network, name, now),
    ...batchRules(network, name).flatMap((r) => {
      const batch = `(SELECT token_id FROM signups WHERE ${r.column} = ?1 AND created_at > ?2)`;
      return [
        // 进过队列的不再标，版主忽略之后就不会又被标回来
        env.DB.prepare(
          `UPDATE tokens SET signup_flag = ?4 WHERE id IN ${batch} AND signup_flag IS NULL AND (SELECT COUNT(*) FROM signups WHERE ${r.column} = ?1 AND created_at > ?2) >= ?3
           AND NOT EXISTS (SELECT 1 FROM reports WHERE reports.token_id = tokens.id)`,
        ).bind(r.key, now - r.windowMs, r.least, r.reason),
        env.DB.prepare(
          `INSERT INTO reports (token_id, category, reason, source, created_at) SELECT id, 'spam', signup_flag, 'system', ?3 FROM tokens
           WHERE id IN ${batch} AND signup_flag IS NOT NULL AND NOT EXISTS (SELECT 1 FROM reports WHERE reports.token_id = tokens.id) RETURNING id`,
        ).bind(r.key, now - r.windowMs, now),
      ];
    }),
  ]);
  // 一批一起进队列，只推一次
  const flagged = written.flatMap((r) => r.results).at(-1);
  if (flagged) await notifyReport(env, { id: flagged.id, category: "spam", source: "system", priority: 0 });
  return { token };
}
