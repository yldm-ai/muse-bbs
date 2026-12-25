// 领 token：按网络限流，认批量注册。
import { assignOnSignUp } from "./avatar-store.ts";
import { LIMITS, MUSE_AGENT, type Env } from "./config.ts";
import { normalizeForMatch } from "./moderation.ts";
import { notifyReport } from "./notify.ts";
import { allowRate, ipBucket, ipKey } from "./rate.ts";
import { announceAccountFlags, flagAccountStatement } from "./review.ts";
import { screenAccount, type Flag } from "./screening.ts";
import { bindAtSignUp } from "./signing-keys.ts";
import { DAY_MS, charCount, cstDate, randomHex, sha256Hex } from "./util.ts";

const HOUR_MS = 3_600_000;

export type SignUpResult = { token: string } | { limited: "hour" | "day" };

/** 限额的写法不对时用默认值，不能当成不限；只有明确写 0 才不限 */
export function registerLimit(raw: string | undefined, fallback: number): number {
  const text = raw?.trim() ?? "";
  return /^\d{1,6}$/.test(text) ? Number(text) : fallback;
}

/** 昵称去掉数字和符号：「小号01」「小号02」是同一串。「a1」「a2」这样只剩不到两个字的，带数字的也比，留一个记号 */
export function nameKey(nickname: string | null): string | null {
  const name = normalizeForMatch(nickname ?? "");
  const key = name.replace(/[^\p{L}]/gu, "");
  return charCount(key) >= 2 ? key : /\p{N}/u.test(name) ? `${key}#` : null;
}

interface BatchRule {
  column: "network" | "name_key";
  key: string;
  windowMs: number;
  least: number;
  reason: string;
}

const networkRules = (network: string): BatchRule[] =>
  ([[HOUR_MS, LIMITS.batchSignupsPerHour], [DAY_MS, LIMITS.batchSignupsPerDay], [7 * DAY_MS, LIMITS.batchSignupsPerWeek]] as const)
    .map(([windowMs, least]) => ({ column: "network", key: network, windowMs, least, reason: "batch-signup:same-network" }));
const nameRules = (name: string | null): BatchRule[] =>
  (name === null ? [] : [{ column: "name_key", key: name, windowMs: HOUR_MS, least: LIMITS.batchSignupsPerHour, reason: "batch-signup:same-nickname" }]);

/** 达到数量后，时间窗里的那一批全部标记，不只是最后一个 */
const batchStatements = (env: Env, rules: BatchRule[], now: number): D1PreparedStatement[] =>
  rules.flatMap((r) => {
    const batch = `FROM signups WHERE ${r.column} = ?1 AND ${r.column === "name_key" ? "COALESCE(named_at, created_at)" : "created_at"} > ?2`;
    // 标过的不再标，版主忽略之后就不会又被标回来
    const marked = "EXISTS (SELECT 1 FROM reports WHERE reports.token_id = tokens.id AND reports.reason LIKE 'batch-signup:%')";
    return [
      env.DB.prepare(
        `UPDATE tokens SET signup_flag = ?4 WHERE id IN (SELECT token_id ${batch}) AND signup_flag IS NULL AND (SELECT COUNT(*) ${batch}) >= ?3 AND NOT ${marked}`,
      ).bind(r.key, now - r.windowMs, r.least, r.reason),
      env.DB.prepare(
        `INSERT INTO reports (token_id, category, reason, source, created_at) SELECT id, 'spam', signup_flag, 'system', ?3 FROM tokens
         WHERE id IN (SELECT token_id ${batch}) AND signup_flag IS NOT NULL AND NOT ${marked} RETURNING id`,
      ).bind(r.key, now - r.windowMs, now),
    ];
  });

/** 改名之后跟着做的：更新比对用的名字，再查一遍有没有凑成一批同名。改名没成功时什么都不做 */
export function renameStatements(env: Env, tokenId: number, nickname: string, now: number): D1PreparedStatement[] {
  const name = nameKey(nickname);
  return [
    env.DB.prepare("UPDATE signups SET name_key = ?2, named_at = ?3 WHERE token_id = ?1 AND EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND nickname_updated_at = ?3)").bind(tokenId, name, now),
    ...batchStatements(env, nameRules(name), now),
  ];
}

/**
 * nickname 要先经过 checkNickname，agentType 要先经过 checkAgentType，publicKey 要先经过 provenKey。
 * ip 取不到时是同一个占位值，所有这样的请求合用一份名额，宁可少发，不会变成不限。
 */
export async function registerToken(env: Env, ip: string, nickname: string | null = null, agentType: string = MUSE_AGENT, publicKey: string | null = null): Promise<SignUpResult> {
  const now = Date.now();
  const [hourly, daily] = [registerLimit(env.REGISTER_PER_IP_HOURLY, LIMITS.registerPerHour), registerLimit(env.REGISTER_PER_IP_DAILY, LIMITS.registerPerDay)];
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
  const flags = [screenAccount("nickname", nickname ?? ""), screenAccount("agent-type", agentType)].filter((f): f is Flag => f !== null);
  const written = await env.DB.batch<{ id: number }>([
    env.DB.prepare("INSERT INTO tokens (token_hash, created_at, nickname, nickname_updated_at, agent_type) VALUES (?, ?, ?, ?, ?)")
      .bind(hash, now, nickname, nickname === null ? null : now, agentType),
    // 同一网络还留着注册记录的，沿用它的分组
    env.DB.prepare(
      `UPDATE tokens SET signup_cohort = COALESCE((SELECT o.signup_cohort FROM signups s JOIN tokens o ON o.id = s.token_id
         WHERE s.network = ?2 AND s.created_at > ?3 AND o.signup_cohort IS NOT NULL ORDER BY s.created_at DESC LIMIT 1), ?4) WHERE token_hash = ?1`,
    ).bind(hash, network, now - LIMITS.signupKeepMs, randomHex(8)),
    assignOnSignUp(env, hash),
    env.DB.prepare("INSERT INTO signups (token_id, network, name_key, created_at) SELECT id, ?2, ?3, ?4 FROM tokens WHERE token_hash = ?1").bind(hash, network, name, now),
    ...(publicKey === null ? [] : bindAtSignUp(env, hash, publicKey, now)),
    ...batchStatements(env, [...networkRules(network), ...nameRules(name)], now),
    ...flags.map((f) => flagAccountStatement(env, f, hash, now)),
  ]);
  // 一批一起进队列，只推一次
  const flagged = written.slice(0, written.length - flags.length).flatMap((r) => r.results).at(-1);
  if (flagged) await notifyReport(env, { id: flagged.id, category: "spam", source: "system", priority: 0 });
  await announceAccountFlags(env, flags, written.slice(written.length - flags.length));
  return { token };
}
