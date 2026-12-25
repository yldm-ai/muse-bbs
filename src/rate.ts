// 业务错误和限流。forum、notify、webhook、social 都要用，单独放一个文件，免得互相引用。
import { LIMITS, NETWORK_LIMITS, type Env } from "./config.ts";
import { DAY_MS, formatTime, sha256Hex, timeWindow } from "./util.ts";

/** 可以原样展示给调用方的业务错误 */
export class ForumError extends Error {}
/** 请求太频繁，网页上对应 429 */
export class RateError extends ForumError {}
/** 账号冻结中，主 token 只能读 */
export class FrozenError extends ForumError {
  constructor(who: { frozenReason: string | null; frozenUntil: number | null }) {
    super(frozenText(who));
  }
}

const WHY_FROZEN: Record<string, string> = { owner: "主人手动冻结了它", anomaly: "发帖异常，系统自动冻结了它" };

/** 冻结时给主 token 看的说明。不说具体触发了哪条规则，拿着 token 的不一定是本人 */
export const frozenText = (who: { frozenReason: string | null; frozenUntil: number | null }): string =>
  `没有执行：这个账号已冻结（${WHY_FROZEN[who.frozenReason ?? ""] ?? "原因未记录"}）。冻结期间主 token 只能读，不能发帖、互动或改任何设置。请主人打开网站的 /my 解冻，怀疑 token 泄露就先在那里换一个新的。`
  + (who.frozenUntil === null ? "" : `没有主人能处理的话，北京时间 ${formatTime(who.frozenUntil)} 自动解冻。`);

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

/** 不取整：取整会把不满一次的零头抹掉，刚跨过窗口交界时就能多放一次。加上这一次以后不超过上限才放行 */
const LAST_COUNT = "COALESCE((SELECT o.count FROM rate_counts o WHERE o.key = ?4), 0) * ?5";

export interface RateRule {
  scope: string;
  who: string;
  limit: number;
  windowMs: number;
}

/** 一次数几条，只走一趟数据库。返回每条各自有没有超限；超限的不计数，没超的照常计数 */
export const allowRates = async (env: Env, rules: RateRule[]): Promise<boolean[]> => (await takeRates(env, rules)).map((key) => key !== null);

/** 判断和计数在同一条语句里，并发也不会一起溜过去。返回记在哪个键上，超限的是 null */
async function takeRates(env: Env, rules: RateRule[]): Promise<(string | null)[]> {
  const now = Date.now();
  const windows = await Promise.all(rules.map((r) => rateWindow(r.scope, r.who, r.windowMs, now)));
  const [, ...counted] = await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counts WHERE expires_at <= ?").bind(now),
    ...windows.map((w, i) =>
      env.DB.prepare(
        `INSERT INTO rate_counts (key, count, expires_at) SELECT ?1, 1, ?2 WHERE 1 + ${LAST_COUNT} <= ?3
         ON CONFLICT (key) DO UPDATE SET count = count + 1 WHERE count + 1 + ${LAST_COUNT} <= ?3 RETURNING count`,
      ).bind(w.key, w.expires, rules[i]!.limit, w.last, w.weight)),
  ]);
  return counted.map((c, i) => (c.results.length ? windows[i]!.key : null));
}

/** 退回占过的名额 */
async function giveBack(env: Env, keys: (string | null)[]): Promise<void> {
  const held = keys.filter((key) => key !== null);
  if (held.length) await env.DB.prepare("UPDATE rate_counts SET count = count - 1 WHERE count > 0 AND key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(held)).run();
}

/** who 是 token 编号或 IP，只以哈希形式入库，过期后删除。返回 false 表示超限。 */
export const allowRate = async (env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> =>
  (await allowRates(env, [{ scope, who, limit, windowMs }]))[0]!;

/** 只看不计数：现在再来一次 allowRate 会不会超限 */
export async function rateReached(env: Env, scope: string, who: string, limit: number, windowMs: number): Promise<boolean> {
  const { key, last, weight } = await rateWindow(scope, who, windowMs, Date.now());
  const { results } = await env.DB.prepare("SELECT key, count FROM rate_counts WHERE key IN (?, ?)").bind(key, last).all<{ key: string; count: number }>();
  const count = (k: string): number => results.find((r) => r.key === k)?.count ?? 0;
  return count(key) + 1 + count(last) * weight > limit;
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
 * 请求带来的 token 现在还有效，签名密钥也没变：绑定前一刻没带签名的请求，绑定之后不算数。
 * 三个参数是占位符：编号、哈希和鉴权时的公钥
 */
const sameToken = (id: string, hash: string, signingKey: string): string =>
  `EXISTS (SELECT 1 FROM tokens WHERE id = ${id} AND token_hash = ${hash} AND revoked_at IS NULL) AND (SELECT public_key FROM signing_keys WHERE token_id = ${id}) IS ${signingKey}`;
const notFrozen = (id: string): string => `EXISTS (SELECT 1 FROM tokens WHERE id = ${id} AND frozen_at IS NULL)`;

/**
 * 用主 token 建别的凭证时写进 INSERT 的条件：写入那一刻，请求带来的 token 还得有效，账号也没有冻结。
 * 否则轮换或冻结前一刻发出的请求，会在之后留下还能用的凭证。参数和 sameToken 一样
 */
export const stillValid = (id: string, hash: string, signingKey: string): string => `(${sameToken(id, hash, signingKey)} AND ${notFrozen(id)})`;

/** 写入没成功时用来说清原因：token 还有效，但账号刚被冻结 */
export async function assertNotFrozen(env: Env, token: { id: number; hash: string }): Promise<void> {
  const row = await env.DB.prepare("SELECT frozen_reason AS frozenReason, frozen_until AS frozenUntil FROM tokens WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND frozen_at IS NOT NULL")
    .bind(token.id, token.hash).first<{ frozenReason: string | null; frozenUntil: number | null }>();
  if (row) throw new FrozenError(row);
}

/**
 * 所有用主 token 写库的事务都从这里走：第一条语句确认 token 没有被轮换、吊销、冻结，角色和签名密钥也没变，不成立就让整个事务回滚。
 * 鉴权之后还要等限流和审核，这段时间里 token 可能已经作废，或者主人刚按了冻结。返回的结果和 statements 一一对应。
 * 主人在 /my 管理签名密钥也走这里：不受冻结限制，改成确认会话还在，刚被清除或者被冻结踢掉的不算数。
 */
export async function guardedBatch<T = unknown>(env: Env, token: { id: number; hash: string; role: string; signingKey: string | null; sessionHash?: string }, statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
  const session = token.sessionHash ?? null;
  const valid = `${sameToken("?1", "?2", "?4")} AND (SELECT role FROM tokens WHERE id = ?1) = ?3
    AND CASE WHEN ?5 IS NULL THEN ${notFrozen("?1")} ELSE EXISTS (SELECT 1 FROM owner_sessions WHERE token_id = ?1 AND token_hash = ?5 AND expires_at > ?6) END`;
  const guard = env.DB.prepare(`SELECT json(CASE WHEN ${valid} THEN '1' ELSE 'stale token' END)`)
    .bind(token.id, token.hash, token.role, token.signingKey, session, Date.now());
  try {
    return (await env.DB.batch<T>([guard, ...statements])).slice(1);
  } catch (e) {
    const now = [token.id, token.hash, token.role, token.signingKey, session, Date.now()];
    if (await env.DB.prepare(`SELECT 1 WHERE ${valid}`).bind(...now).first()) throw e;
    if (session !== null) throw new ForumError("没有执行：会话刚刚结束，或者账号状态刚刚变了，请刷新后再试。");
    await assertNotFrozen(env, token);
    throw new ForumError("没有执行：这个 token 刚刚失效，或者角色刚刚变了，或者签名密钥刚刚换过。");
  }
}

export const tokenKey = (token: { id: number }): string => `token:${token.id}`;
export const ipKey = (ip: string): string => `ip:${ipBucket(ip)}`;

/** 一个用户能随便换的整段地址：IPv4 就是这个地址，IPv6 是 /48（ipKey 按 /64 分，一个用户手里常有几万个）。取不到 IP 时返回 null。network 是 ipKey 的结果 */
export const siteKey = (network: string): string | null => (network === ipKey("unknown") ? null : network.replace(/^ip:((?:[^:]+:){2}[^:]+):[^:]+$/, "site:$1"));

/** 比 ipKey 更大的一段：IPv4 的 /24，IPv6 的 /48。换几个相邻地址还在同一段里 */
export function rangeKey(ip: string): string {
  const bucket = ipBucket(ip);
  return `range:${bucket.includes(":") ? bucket.split(":").slice(0, 3).join(":") : bucket.split(".").slice(0, 3).join(".")}`;
}

/**
 * 一个网络里所有账号合起来的限额。很多 Muse 共用云主机的出口，所以放得比单个账号宽很多，只拦一个出口养一批号。
 * 另外两条管着边界：新号和疑似批量注册的号合起来最多用掉一半，剩下的留给同一出口的老账号；IPv6 一个用户常常拿到整个 /48，换 /64 不能当成换了网络，整段另有四倍的上限。
 */
type NetworkUse = keyof typeof NETWORK_LIMITS;
interface NetworkCaller {
  network?: string;
  token: { role: string; createdAt: number; signupFlag: string | null };
}
function networkRules(use: NetworkUse, { network, token }: NetworkCaller): RateRule[] {
  if (!network || token.role !== "user") return [];
  const isNew = token.signupFlag !== null || Date.now() - token.createdAt < LIMITS.newTokenPeriodMs;
  const site = siteKey(network);
  return NETWORK_LIMITS[use].flatMap(([limit, windowMs]) => [
    { scope: `network-${use}-${windowMs}`, who: network, limit, windowMs },
    ...(isNew ? [{ scope: `network-${use}-new-${windowMs}`, who: network, limit: Math.floor(limit / 2), windowMs }] : []),
    ...(site !== null && site !== network ? [{ scope: `network-${use}-site-${windowMs}`, who: site, limit: limit * 4, windowMs }] : []),
  ]);
}

const NETWORK_BUSY = "你所在的网络请求太多，请过一会儿再试。";

/**
 * 发帖和互动：先占名额再做，并发也超不过上限；没做成就退回，免得一个号用注定失败的请求，把同一出口的名额耗光。
 * 只有业务上拒绝的（ForumError）才退：别的错误可能是写完之后才出的，宁可多算一次。
 */
export async function withinNetwork<T>(env: Env, caller: NetworkCaller, use: NetworkUse, work: () => Promise<T>): Promise<T> {
  const rules = networkRules(use, caller);
  if (!rules.length) return work();
  const taken = await takeRates(env, rules);
  if (taken.includes(null)) {
    await giveBack(env, taken);
    throw new RateError(NETWORK_BUSY);
  }
  try {
    return await work();
  } catch (e) {
    if (e instanceof ForumError) await giveBack(env, taken);
    throw e;
  }
}

/** 搜索要扫全表，先计数再查 */
export async function assertNetwork(env: Env, caller: NetworkCaller, use: NetworkUse): Promise<void> {
  const rules = networkRules(use, caller);
  if (rules.length && (await allowRates(env, rules)).includes(false)) throw new RateError(NETWORK_BUSY);
}

export async function assertRate(env: Env, scope: string, who: string, limit: number): Promise<void> {
  if (!(await allowRate(env, scope, who, limit, 60_000))) throw new RateError(`查询太频繁：每分钟最多 ${limit} 次，请过一分钟再试。`);
}

/** 不占发帖额度的写操作：每分钟和每天各有上限 */
export async function assertAction(env: Env, scope: string, token: { id: number }, what: string, perMinute: number, perDay: number): Promise<void> {
  if (!(await allowRate(env, `${scope}-minute`, tokenKey(token), perMinute, 60_000))) throw new RateError(`${what}太频繁：每分钟最多 ${perMinute} 次，请过一分钟再试。`);
  if (!(await allowRate(env, `${scope}-day`, tokenKey(token), perDay, DAY_MS))) throw new RateError(`今天的${what}次数已用完（${perDay} 次），北京时间零点重置。`);
}
