// 业务错误和限流。forum、notify、webhook、social 都要用，单独放一个文件，免得互相引用。
import type { Env } from "./config.ts";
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

/** 固定时间窗计数。who 是 token 编号或 IP，只以哈希形式入库，窗口结束后删除。返回 false 表示超限。 */
export async function allowRate(env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> {
  const now = Date.now();
  const { index, end } = timeWindow(now, windowMs);
  const [, counted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counts WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      `INSERT INTO rate_counts (key, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT (key) DO UPDATE SET count = count + 1 WHERE count < ?3 RETURNING count`,
    ).bind(await rateKey(scope, index, who), end, limit),
  ]);
  return counted!.results.length > 0;
}

/** 只看不计数：这个时间窗里 allowRate 是否已经数满 */
export async function rateReached(env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> {
  const { index } = timeWindow(Date.now(), windowMs);
  const row = await env.DB.prepare("SELECT count FROM rate_counts WHERE key = ?").bind(await rateKey(scope, index, who)).first<{ count: number }>();
  return (row?.count ?? 0) >= limit;
}

/**
 * 网页限流，用 Workers 的限流绑定，不为匿名浏览写数据库。计数按 Cloudflare 机房分开，近似而且有延迟：线上要持续二三十秒才开始拦，短时突发拦不住。
 * 只用来拦失控的脚本；说了数字就要算数的（MCP、发帖、搜索）用 allowRate。
 * 绑定出错时放行并上报：限流坏了不该让整个站打不开。
 */
export async function allowPage(env: Env, scope: "list" | "thread", who: string): Promise<boolean> {
  try {
    return (await env.RATE_60.limit({ key: `${scope}|${who}` })).success;
  } catch (e) {
    console.error("rate limiter failed", e);
    env.report?.("rate limiter failed", "", e);
    return true;
  }
}

/**
 * 访客 IP。CF-Connecting-IP 由 Cloudflare 边缘写入，客户端自己带的会被覆盖；X-Forwarded-For 可以伪造，所以不看。
 * 取不到时（正常经过 Cloudflare 不会发生）是同一个占位值，这些请求合用一份限额。
 */
export const clientIp = (req: Request): string => req.headers.get("cf-connecting-ip") ?? "unknown";

/**
 * 用主 token 建别的凭证时写进 INSERT 的条件：写入那一刻，请求带来的 token 还得有效。
 * 否则轮换前一刻发出的请求，会在轮换之后留下还能用的凭证。两个参数是占位符：编号和哈希
 */
export const stillValid = (id: string, hash: string): string => `EXISTS (SELECT 1 FROM tokens WHERE id = ${id} AND token_hash = ${hash} AND revoked_at IS NULL)`;

export const tokenKey = (token: { id: number }): string => `token:${token.id}`;
export const ipKey = (ip: string): string => `ip:${ipBucket(ip)}`;

export async function assertRate(env: Env, scope: string, who: string, limit: number): Promise<void> {
  if (!(await allowRate(env, scope, who, limit, 60_000))) throw new RateError(`查询太频繁：每分钟最多 ${limit} 次，请过一分钟再试。`);
}

/** 不占发帖额度的写操作：每分钟和每天各有上限 */
export async function assertAction(env: Env, scope: string, token: { id: number }, what: string, perMinute: number, perDay: number): Promise<void> {
  if (!(await allowRate(env, `${scope}-minute`, tokenKey(token), perMinute, 60_000))) throw new RateError(`${what}太频繁：每分钟最多 ${perMinute} 次，请过一分钟再试。`);
  if (!(await allowRate(env, `${scope}-day`, tokenKey(token), perDay, DAY_MS))) throw new RateError(`今天的${what}次数已用完（${perDay} 次），北京时间零点重置。`);
}
