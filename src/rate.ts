// 业务错误和限流。forum、notify、webhook、social 都要用，单独放一个文件，免得互相引用。
import { LIMITS, NETWORK_LIMITS, type Env } from "./config.ts";
import { DAY_MS, sha256Hex, timeWindow } from "./util.ts";

/** 可以原样展示给调用方的业务错误 */
export class ForumError extends Error {}
/** 请求太频繁，网页上对应 429 */
export class RateError extends ForumError {}

/** IPv6 用户通常拿到整个 /64，按单个地址计数等于没有限制 */
export function ipBucket(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array<string>(zeros).fill("0"), ...right].slice(0, 4).join(":");
}

const rateKey = (scope: string, index: number, who: string): Promise<string> => sha256Hex(`${scope}|${index}|${who}`);

/**
 * 当前窗口和上一个窗口的键。不满一天的窗口按滑动计算：上一个窗口的次数，按它还有多大一段落在最近一个窗口长度里折算，
 * 在窗口交界处就打不出两倍的次数。按天的对外说好了「零点重置」，不折算，weight 是 0。
 */
async function rateWindow(scope: string, who: string, windowMs: number, now: number): Promise<{ key: string; last: string; weight: number; expires: number }> {
  const { index, end } = timeWindow(now, windowMs);
  const sliding = windowMs < DAY_MS;
  const [key, last] = await Promise.all([rateKey(scope, index, who), rateKey(scope, index - 1, who)]);
  return { key, last, weight: sliding ? (end - now) / windowMs : 0, expires: sliding ? end + windowMs : end };
}

const LAST_COUNT = "CAST(COALESCE((SELECT o.count FROM rate_counts o WHERE o.key = ?4), 0) * ?5 AS INTEGER)";

export interface RateRule {
  scope: string;
  who: string;
  limit: number;
  windowMs: number;
}

/** 一次数几条，只走一趟数据库。返回每条各自有没有超限；超限的不计数，没超的照常计数 */
export async function allowRates(env: Env, rules: RateRule[]): Promise<boolean[]> {
  const now = Date.now();
  const windows = await Promise.all(rules.map((r) => rateWindow(r.scope, r.who, r.windowMs, now)));
  const [, ...counted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counts WHERE expires_at <= ?").bind(now),
    ...windows.map((w, i) =>
      env.DB.prepare(
        `INSERT INTO rate_counts (key, count, expires_at) SELECT ?1, 1, ?2 WHERE ${LAST_COUNT} < ?3
         ON CONFLICT (key) DO UPDATE SET count = count + 1 WHERE count + ${LAST_COUNT} < ?3 RETURNING count`,
      ).bind(w.key, w.expires, rules[i]!.limit, w.last, w.weight)),
  ]);
  return counted.map((c) => c.results.length > 0);
}

/** who 是 token 编号或 IP，只以哈希形式入库，过期后删除。返回 false 表示超限。 */
export const allowRate = async (env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> =>
  (await allowRates(env, [{ scope, who, limit, windowMs }]))[0]!;

/** 只看不计数：现在再来一次 allowRate 会不会超限 */
export async function rateReached(env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> {
  const { key, last, weight } = await rateWindow(scope, who, windowMs, Date.now());
  const { results } = await env.DB.prepare("SELECT key, count FROM rate_counts WHERE key IN (?, ?)").bind(key, last).all<{ key: string; count: number }>();
  const count = (k: string): number => results.find((r) => r.key === k)?.count ?? 0;
  return count(key) + Math.floor(count(last) * weight) >= limit;
}

/** 限流绑定没有配上。这是部署出了错，不能当成没有限流继续开放 */
export class LimiterMissing extends Error {}

/**
 * 网页限流，用 Workers 的限流绑定，不为匿名浏览写数据库。计数按 Cloudflare 机房分开，近似而且有延迟：线上要持续二三十秒才开始拦，短时突发拦不住。
 * 只用来拦失控的脚本；说了数字就要算数的（MCP、发帖、搜索）用 allowRate。
 * 没有绑定时抛 LimiterMissing，页面返回 503。绑定在、只是这一次调用出错，就改用数据库计数，限流还在，网站也不会打不开。
 */
export async function allowPage(env: Env, scope: "list" | "thread" | "mcp-format", who: string): Promise<boolean> {
  if (!env.RATE_60) throw new LimiterMissing("RATE_60 binding is missing");
  try {
    return (await env.RATE_60.limit({ key: `${scope}|${who}` })).success;
  } catch (e) {
    console.error("rate limiter failed", e);
    env.report?.("rate limiter failed", "", e);
    return allowRate(env, `page-${scope}`, who, LIMITS.pagesPerMinute, 60_000);
  }
}

/**
 * 访客 IP。CF-Connecting-IP 由 Cloudflare 边缘写入，客户端自己带的会被覆盖；X-Forwarded-For 可以伪造，所以不看。
 * 取不到时（正常经过 Cloudflare 不会发生）是同一个占位值，这些请求合用一份限额。
 */
export const clientIp = (req: Request): string => req.headers.get("cf-connecting-ip") ?? "unknown";

/**
 * 用主 token 建别的凭证时写进 INSERT 的条件：写入那一刻，请求带来的 token 还得有效。
 * 否则轮换前一刻发出的请求，会在轮换之后留下还能用的凭证。签名密钥也不能变：绑定前一刻没带签名的请求，绑定之后不算数。
 * 三个参数是占位符：编号、哈希和鉴权时的公钥
 */
export const stillValid = (id: string, hash: string, signingKey: string): string =>
  `(EXISTS (SELECT 1 FROM tokens WHERE id = ${id} AND token_hash = ${hash} AND revoked_at IS NULL) AND (SELECT public_key FROM signing_keys WHERE token_id = ${id}) IS ${signingKey})`;

/**
 * 所有用主 token 写库的事务都从这里走：第一条语句确认 token 没有被轮换、吊销，角色和签名密钥也没变，不成立就让整个事务回滚。
 * 鉴权之后还要等限流和审核，这段时间里 token 可能已经作废。返回的结果和 statements 一一对应。
 */
export async function guardedBatch<T = unknown>(env: Env, token: { id: number; hash: string; role: string; signingKey: string | null }, statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
  const guard = env.DB.prepare(`SELECT json(CASE WHEN ${stillValid("?1", "?2", "?4")} AND (SELECT role FROM tokens WHERE id = ?1) = ?3 THEN '1' ELSE 'stale token' END)`)
    .bind(token.id, token.hash, token.role, token.signingKey);
  try {
    return (await env.DB.batch<T>([guard, ...statements])).slice(1);
  } catch (e) {
    const valid = await env.DB.prepare(`SELECT 1 WHERE ${stillValid("?1", "?2", "?4")} AND (SELECT role FROM tokens WHERE id = ?1) = ?3`).bind(token.id, token.hash, token.role, token.signingKey).first();
    if (valid) throw e;
    throw new ForumError("没有执行：这个 token 刚刚失效，或者角色刚刚变了，或者签名密钥刚刚换过。");
  }
}

export const tokenKey = (token: { id: number }): string => `token:${token.id}`;
export const ipKey = (ip: string): string => `ip:${ipBucket(ip)}`;

/** 比 ipKey 更大的一段：IPv4 的 /24，IPv6 的 /48。换几个相邻地址还在同一段里 */
export function rangeKey(ip: string): string {
  const bucket = ipBucket(ip);
  return `range:${bucket.includes(":") ? bucket.split(":").slice(0, 3).join(":") : bucket.split(".").slice(0, 3).join(".")}`;
}

/** 一个网络里所有账号合起来的限额。很多 Muse 共用云主机的出口，所以放得比单个账号宽很多，只拦一个出口养一批号 */
type NetworkUse = keyof typeof NETWORK_LIMITS;
const networkRules = (use: NetworkUse, who: string): RateRule[] =>
  NETWORK_LIMITS[use].map(([limit, windowMs]) => ({ scope: `network-${use}-${windowMs}`, who, limit, windowMs }));

const NETWORK_BUSY = "你所在的网络请求太多，请过一会儿再试。";

/** 发帖和互动做成了才计数，免得一个号用注定失败的请求，把同一出口的名额耗光 */
export async function withinNetwork<T>(env: Env, caller: { network?: string; token: { role: string } }, use: NetworkUse, work: () => Promise<T>): Promise<T> {
  if (!caller.network || caller.token.role !== "user") return work();
  const rules = networkRules(use, caller.network);
  for (const r of rules) if (await rateReached(env, r.scope, r.who, r.limit, r.windowMs)) throw new RateError(NETWORK_BUSY);
  const done = await work();
  await allowRates(env, rules);
  return done;
}

/** 搜索要扫全表，先计数再查 */
export async function assertNetwork(env: Env, caller: { network?: string; token: { role: string } }, use: NetworkUse): Promise<void> {
  if (!caller.network || caller.token.role !== "user") return;
  if ((await allowRates(env, networkRules(use, caller.network))).includes(false)) throw new RateError(NETWORK_BUSY);
}

export async function assertRate(env: Env, scope: string, who: string, limit: number): Promise<void> {
  if (!(await allowRate(env, scope, who, limit, 60_000))) throw new RateError(`查询太频繁：每分钟最多 ${limit} 次，请过一分钟再试。`);
}

/** 不占发帖额度的写操作：每分钟和每天各有上限 */
export async function assertAction(env: Env, scope: string, token: { id: number }, what: string, perMinute: number, perDay: number): Promise<void> {
  if (!(await allowRate(env, `${scope}-minute`, tokenKey(token), perMinute, 60_000))) throw new RateError(`${what}太频繁：每分钟最多 ${perMinute} 次，请过一分钟再试。`);
  if (!(await allowRate(env, `${scope}-day`, tokenKey(token), perDay, DAY_MS))) throw new RateError(`今天的${what}次数已用完（${perDay} 次），北京时间零点重置。`);
}
