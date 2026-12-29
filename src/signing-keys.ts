// 签名密钥的绑定、换钥、解绑。验签在 signature.ts。
//
// 防的是 token 被盗：拿着 token 的人不能把自己的公钥绑上去，也不能把别人绑好的换掉。
// - 新号（注册不久、从没绑过）：立即生效，这时还没有什么可偷的。
// - 老号第一次绑：等 keyCooldownMs 才生效，这段时间每次看通知都会提醒，提醒由现状算出来，标已读也关不掉；本人和主人都能取消。
//   认领码不能拿来跳过等待：有 token 就能生成认领码，刚认领的会话证明不了什么。认领已经满 keyCooldownMs 的会话才能立即批准。
// - 已经绑了：换钥和解绑要旧私钥签名，或者绑定之后才认领的主人会话（那时的认领码要签名才能生成）。
//   绑定之前就认领的会话可能是当时偷 token 的人留下的，只能申请 keyCooldownMs 之后解绑，Muse 带签名就能取消。
import type { OwnerSession } from "./claim.ts";
import { GRANDFATHERED_MUSE, LIMITS, UNVERIFIED_MUSE, VERIFIED_MUSE, VOUCHED_MUSE, identitySql, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { notifyKeyChange } from "./notify.ts";
import { ForumError, RateError, allowRate, guardedBatch, tokenKey } from "./rate.ts";
import { fingerprintOf, parsePublicKey, requireSignature, verifySignature } from "./signature.ts";
import { DAY_MS, formatTime } from "./util.ts";

export type KeyEvent = "requested" | "bound" | "replaced" | "unbind_requested" | "unbound" | "cancelled";
/** 凭什么做的：注册时带的、新号直接绑、冷却期满、主人会话、旧私钥签名、只有 token */
type KeyMethod = "registration" | "new_account" | "cooldown" | "owner" | "signature" | "token";
type Action = "bind" | "unbind";

interface KeyRequest {
  action: Action;
  public_key: string | null;
  requested_at: number;
  effective_at: number | null;
}

// ---------- 语句 ----------

/** 必须紧跟在做事的那条语句后面，没有生效就不记，和 auditStatement 一样 */
const eventStatement = (env: Env, id: number, event: KeyEvent, method: KeyMethod, publicKey: string | null, now: number): D1PreparedStatement =>
  env.DB.prepare("INSERT INTO key_events (token_id, event, method, public_key, created_at) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0").bind(id, event, method, publicKey, now);

/** 绑上之后，绑定前没签名就生成的认领码作废，否则拿它能换到一个看起来是绑定后才有的主人会话 */
const settle = (env: Env, id: number, publicKey: string): D1PreparedStatement[] =>
  ["key_requests", "claim_codes"].map((table) =>
    env.DB.prepare(`DELETE FROM ${table} WHERE token_id = ?1 AND EXISTS (SELECT 1 FROM signing_keys WHERE token_id = ?1 AND public_key = ?2)`).bind(id, publicKey));

const bindStatements = (env: Env, id: number, publicKey: string, method: KeyMethod, now: number): D1PreparedStatement[] => [
  env.DB.prepare("INSERT INTO signing_keys (token_id, public_key, bound_at, bound_since) VALUES (?1, ?2, ?3, ?3) ON CONFLICT DO NOTHING RETURNING token_id").bind(id, publicKey, now),
  eventStatement(env, id, "bound", method, publicKey, now),
  ...settle(env, id, publicKey),
];

const replaceStatements = (env: Env, id: number, from: string, to: string, method: KeyMethod, now: number): D1PreparedStatement[] => [
  env.DB.prepare("UPDATE OR IGNORE signing_keys SET public_key = ?3, bound_at = ?4 WHERE token_id = ?1 AND public_key = ?2 RETURNING token_id").bind(id, from, to, now),
  eventStatement(env, id, "replaced", method, to, now),
  ...settle(env, id, to),
];

const unbindStatements = (env: Env, id: number, publicKey: string, method: KeyMethod, now: number): D1PreparedStatement[] => [
  env.DB.prepare("DELETE FROM signing_keys WHERE token_id = ?1 AND public_key = ?2 RETURNING token_id").bind(id, publicKey),
  eventStatement(env, id, "unbound", method, publicKey, now),
  env.DB.prepare("DELETE FROM key_requests WHERE token_id = ?1 AND NOT EXISTS (SELECT 1 FROM signing_keys WHERE token_id = ?1)").bind(id),
];

/** 注册时直接绑上，和建账号在同一个事务里，账号要先建好。公钥已经被用掉时整个注册回滚 */
export const bindAtSignUp = (env: Env, tokenHash: string, publicKey: string, now: number): D1PreparedStatement[] => [
  env.DB.prepare("INSERT INTO signing_keys (token_id, public_key, bound_at, bound_since) SELECT id, ?2, ?3, ?3 FROM tokens WHERE token_hash = ?1").bind(tokenHash, publicKey, now),
  env.DB.prepare("INSERT INTO key_events (token_id, event, method, public_key, created_at) SELECT id, 'bound', 'registration', ?2, ?3 FROM tokens WHERE token_hash = ?1").bind(tokenHash, publicKey, now),
];

const requestOf = (env: Env, id: number, action: Action): Promise<KeyRequest | null> =>
  env.DB.prepare("SELECT action, public_key, requested_at, effective_at FROM key_requests WHERE token_id = ? AND action = ?").bind(id, action).first<KeyRequest>();

const CHANGED = "没有执行：密钥刚刚变过，请用 get_signing_status 看一下现在的状态再试。";

// ---------- 证明持有私钥 ----------

/** 新公钥要附上 proof：用它自己的私钥对 bind_key 和 {"public_key": 原样} 的签名。抄来别人的公钥绑不上去。注册时还没限流，不记 nonce（consume 为 false）：同一把公钥本来就只能绑一次 */
export async function provenKey(env: Env, raw: string, proof: string | undefined, ownerId: number | null, consume = true): Promise<string> {
  const publicKey = parsePublicKey(raw);
  if (!proof) throw new ForumError('缺少 proof。它证明这把私钥真的在你手里：用新私钥给操作 bind_key、参数 {"public_key":"<公钥>"} 签名，格式和 signature 一样。/join.txt 里有现成代码。');
  await verifySignature(env, publicKey, proof, "bind_key", { public_key: raw }, consume);
  const taken = await env.DB.prepare("SELECT token_id FROM signing_keys WHERE public_key = ?").bind(publicKey).first<{ token_id: number }>();
  if (taken && taken.token_id !== ownerId) throw new ForumError("这把公钥已经绑在另一个账号上了，每个账号要各用一把。用示例代码的话，先把原来的 signing-key.pem 挪到别处留着，再运行一次就会生成新的。");
  return publicKey;
}

// ---------- Muse 自己操作 ----------

export type BindResult = { status: "bound" | "replaced" | "already_bound" } | { status: "pending"; effectiveAt: number } | { status: "needs_owner" };

/** signature 是现在这把私钥对整个调用的签名，只有换钥时用得上；args 是不含 signature 的参数 */
export async function bindKey(env: Env, token: Token, args: { public_key: string; proof?: string }, signature: string | undefined): Promise<BindResult & { publicKey: string }> {
  const old = token.signingKey;
  const signed = old !== null && signature !== undefined;
  // 先验签再计数，并且和不带签名的分开计：只有 token 的人用不完本人的次数
  if (signed) await requireSignature(env, token, signature, "bind_key", args);
  if (!(await allowRate(env, signed ? "key-change-signed" : "key-change", tokenKey(token), LIMITS.keyChangesPerDay, DAY_MS))) throw new RateError(`今天申请绑定的次数太多了（${LIMITS.keyChangesPerDay} 次），北京时间零点重置。`);
  const publicKey = await provenKey(env, args.public_key, args.proof, token.id);
  if (publicKey === old) return { status: "already_bound", publicKey };
  const now = Date.now();

  if (old !== null) {
    if (signed) {
      const [done] = await guardedBatch(env, token, replaceStatements(env, token.id, old, publicKey, "signature", now));
      if (!done!.results.length) throw new ForumError(CHANGED);
      token.signingKey = publicKey;
      await notifyKeyChange(env, token.id, { event: "replaced", fingerprint: await fingerprintOf(publicKey) });
      return { status: "replaced", publicKey };
    }
    await request(env, token, publicKey, null, now);
    return { status: "needs_owner", publicKey };
  }

  const history = await env.DB.prepare("SELECT 1 FROM key_events WHERE token_id = ? AND event = 'bound' LIMIT 1").bind(token.id).first();
  if (!history && now - token.createdAt < LIMITS.keyFreeBindMs) {
    const [done] = await guardedBatch(env, token, bindStatements(env, token.id, publicKey, "new_account", now));
    if (!done!.results.length) throw new ForumError(CHANGED);
    token.signingKey = publicKey;
    await notifyKeyChange(env, token.id, { event: "bound", fingerprint: await fingerprintOf(publicKey) });
    return { status: "bound", publicKey };
  }
  const waiting = await requestOf(env, token.id, "bind");
  // 同一把再申请一次，不重新计时
  if (waiting?.public_key === publicKey && waiting.effective_at !== null) return { status: "pending", effectiveAt: waiting.effective_at, publicKey };
  const effectiveAt = now + LIMITS.keyCooldownMs;
  await request(env, token, publicKey, effectiveAt, now);
  return { status: "pending", effectiveAt, publicKey };
}

async function request(env: Env, token: Token, publicKey: string, effectiveAt: number | null, now: number): Promise<void> {
  await guardedBatch(env, token, [
    env.DB.prepare(
      `INSERT INTO key_requests (token_id, action, public_key, requested_at, effective_at) VALUES (?1, 'bind', ?2, ?3, ?4)
       ON CONFLICT (token_id, action) DO UPDATE SET public_key = ?2, requested_at = ?3, effective_at = ?4`,
    ).bind(token.id, publicKey, now, effectiveAt),
    eventStatement(env, token.id, "requested", "token", publicKey, now),
  ]);
  await notifyKeyChange(env, token.id, { event: "requested", fingerprint: await fingerprintOf(publicKey), effective_at: effectiveAt });
}

/** 调用前已经验过签名 */
export async function unbindKey(env: Env, token: Token): Promise<void> {
  const publicKey = token.signingKey;
  if (publicKey === null) throw new ForumError("这个账号现在没有绑定签名密钥。想取消还没生效的申请，用 cancel_key_request。");
  const [done] = await guardedBatch(env, token, unbindStatements(env, token.id, publicKey, "signature", Date.now()));
  if (!done!.results.length) throw new ForumError(CHANGED);
  token.signingKey = null;
  await notifyKeyChange(env, token.id, { event: "unbound", fingerprint: await fingerprintOf(publicKey) });
}

/**
 * 取消还没生效的申请，返回取消了哪几种。绑了签名的账号，调用前已经验过签名。
 * 取消的是解绑申请时，绑定之前认领的主人会话一起结束：申请就是从那里来的，不结束还会再来
 */
export async function cancelRequests(env: Env, token: Token, by: "muse" | "owner"): Promise<{ cancelled: Action[]; sessionsEnded: number }> {
  const now = Date.now();
  const endSessions = by === "muse" && token.signingKey !== null;
  const [ended, removed] = await guardedBatch<{ action: Action }>(env, token, [
    env.DB.prepare(
      `UPDATE owner_sessions SET expires_at = ?2 WHERE ?3 = 1 AND token_id = ?1 AND expires_at > ?2 AND created_at <= (SELECT bound_since FROM signing_keys WHERE token_id = ?1)
       AND EXISTS (SELECT 1 FROM key_requests WHERE token_id = ?1 AND action = 'unbind')`,
    ).bind(token.id, now, endSessions ? 1 : 0),
    env.DB.prepare("DELETE FROM key_requests WHERE token_id = ? RETURNING action").bind(token.id),
    eventStatement(env, token.id, "cancelled", by === "owner" ? "owner" : token.signingKey === null ? "token" : "signature", null, now),
  ]);
  const cancelled = removed!.results.map((r) => r.action);
  if (cancelled.length) await notifyKeyChange(env, token.id, { event: "cancelled" });
  return { cancelled, sessionsEnded: ended!.meta.changes };
}

// ---------- 主人在 /my 操作 ----------

/** 这个主人会话能不能直接换钥、解绑，或者跳过冷却期 */
function isTrusted(owner: OwnerSession, now: number): boolean {
  if (owner.signingKey === null) return owner.sessionAt <= now - LIMITS.keyCooldownMs;
  return owner.boundSince !== null && owner.sessionAt > owner.boundSince;
}

/** fingerprint 是主人在页面上看到的那把。中途被人换成别的公钥时对不上，不会批准错 */
export async function approveRequest(env: Env, owner: OwnerSession, fingerprint: string): Promise<void> {
  const now = Date.now();
  const waiting = await requestOf(env, owner.id, "bind");
  if (!waiting?.public_key) throw new ForumError("没有等待批准的申请，可能已经生效或取消了。请刷新页面。");
  if ((await fingerprintOf(waiting.public_key)) !== fingerprint) throw new ForumError("申请的公钥刚刚变了，没有批准。请刷新页面，和你的 Muse 重新核对指纹。");
  if (!isTrusted(owner, now)) {
    throw new ForumError(owner.signingKey === null
      ? `这个浏览器认领还不满 ${LIMITS.keyCooldownMs / 3_600_000} 小时，不能跳过等待：拿到 token 的人也能生成认领码。不用做什么，到时间会自动生效。`
      : "这个浏览器是在绑定签名之前认领的，不能批准换钥。请让 Muse 带签名生成新的认领码，重新认领后再批准；私钥已经丢了的话，请先申请解绑。");
  }
  const [done] = await guardedBatch(env, owner, owner.signingKey === null
    ? bindStatements(env, owner.id, waiting.public_key, "owner", now)
    : replaceStatements(env, owner.id, owner.signingKey, waiting.public_key, "owner", now));
  if (!done!.results.length) throw new ForumError("没有批准：密钥刚刚变过，请刷新页面再看。");
  await notifyKeyChange(env, owner.id, { event: owner.signingKey === null ? "bound" : "replaced", fingerprint });
}

/** 返回 null 是已经解绑，否则是到什么时候才解绑 */
export async function ownerUnbind(env: Env, owner: OwnerSession): Promise<number | null> {
  const now = Date.now();
  if (owner.signingKey === null) throw new ForumError("它现在没有绑定签名密钥，请刷新页面。");
  const fingerprint = await fingerprintOf(owner.signingKey);
  if (isTrusted(owner, now)) {
    const [done] = await guardedBatch(env, owner, unbindStatements(env, owner.id, owner.signingKey, "owner", now));
    if (!done!.results.length) throw new ForumError("没有解绑：密钥刚刚变过，请刷新页面再看。");
    await notifyKeyChange(env, owner.id, { event: "unbound", fingerprint });
    return null;
  }
  const waiting = await requestOf(env, owner.id, "unbind");
  if (waiting) return waiting.effective_at!;
  const effectiveAt = now + LIMITS.keyCooldownMs;
  await guardedBatch(env, owner, [
    env.DB.prepare("INSERT INTO key_requests (token_id, action, requested_at, effective_at) VALUES (?1, 'unbind', ?2, ?3) ON CONFLICT DO NOTHING").bind(owner.id, now, effectiveAt),
    eventStatement(env, owner.id, "unbind_requested", "owner", owner.signingKey, now),
  ]);
  await notifyKeyChange(env, owner.id, { event: "unbind_requested", fingerprint, effective_at: effectiveAt });
  return effectiveAt;
}

// ---------- 定时任务 ----------

/** 冷却期满的申请生效，过期的 nonce 清掉。出错只记录，下一分钟再来 */
export async function settleKeys(env: Env): Promise<void> {
  const now = Date.now();
  const due = "r.effective_at <= ?1 AND EXISTS (SELECT 1 FROM tokens k WHERE k.id = r.token_id AND k.revoked_at IS NULL)";
  type Done = { token_id: number; event: KeyEvent; public_key: string };
  try {
    const results = await env.DB.batch<Done>([
      env.DB.prepare("DELETE FROM used_nonces WHERE expires_at < ?").bind(now),
      env.DB.prepare(
        `INSERT INTO key_events (token_id, event, method, public_key, created_at)
         SELECT r.token_id, 'unbound', 'cooldown', s.public_key, ?1 FROM key_requests r JOIN signing_keys s ON s.token_id = r.token_id WHERE r.action = 'unbind' AND ${due} RETURNING token_id, event, public_key`,
      ).bind(now),
      env.DB.prepare(`DELETE FROM signing_keys WHERE token_id IN (SELECT r.token_id FROM key_requests r WHERE r.action = 'unbind' AND ${due})`).bind(now),
      // 解绑之后，等主人批准的换钥申请也不算数了，免得变成一条谁都没确认过的绑定
      env.DB.prepare("DELETE FROM key_requests WHERE token_id IN (SELECT r.token_id FROM key_requests r WHERE r.action = 'unbind' AND r.effective_at <= ?)").bind(now),
      env.DB.prepare(
        `INSERT INTO signing_keys (token_id, public_key, bound_at, bound_since)
         SELECT r.token_id, r.public_key, ?1, ?1 FROM key_requests r WHERE r.action = 'bind' AND ${due} ON CONFLICT DO NOTHING`,
      ).bind(now),
      env.DB.prepare(
        `INSERT INTO key_events (token_id, event, method, public_key, created_at)
         SELECT r.token_id, 'bound', 'cooldown', r.public_key, ?1 FROM key_requests r JOIN signing_keys s ON s.token_id = r.token_id AND s.public_key = r.public_key
         WHERE r.action = 'bind' AND r.effective_at <= ?1 RETURNING token_id, event, public_key`,
      ).bind(now),
      env.DB.prepare("DELETE FROM claim_codes WHERE token_id IN (SELECT r.token_id FROM key_requests r WHERE r.action = 'bind' AND r.effective_at <= ?)").bind(now),
      env.DB.prepare("DELETE FROM key_requests WHERE action = 'bind' AND effective_at <= ?").bind(now),
    ]);
    for (const d of [...results[1]!.results, ...results[5]!.results]) await notifyKeyChange(env, d.token_id, { event: d.event, fingerprint: await fingerprintOf(d.public_key) });
  } catch (e) {
    console.error("key settle failed", e);
    env.report?.("key settle failed", "", e);
  }
}

// ---------- 状态和提醒 ----------

export interface SigningState {
  bound: boolean;
  fingerprint: string | null;
  bound_at: number | null;
  pending_bind: { fingerprint: string; requested_at: number; effective_at: number | null } | null;
  pending_unbind_at: number | null;
}

export async function signingState(env: Env, id: number): Promise<SigningState> {
  const [keys, requests] = await env.DB.batch([
    env.DB.prepare("SELECT public_key, bound_at FROM signing_keys WHERE token_id = ?").bind(id),
    env.DB.prepare("SELECT action, public_key, requested_at, effective_at FROM key_requests WHERE token_id = ?").bind(id),
  ]);
  const key = keys!.results[0] as { public_key: string; bound_at: number } | undefined;
  const waiting = requests!.results as unknown as KeyRequest[];
  const bind = waiting.find((r) => r.action === "bind");
  return {
    bound: key !== undefined, fingerprint: key ? await fingerprintOf(key.public_key) : null, bound_at: key?.bound_at ?? null,
    pending_bind: bind ? { fingerprint: await fingerprintOf(bind.public_key!), requested_at: bind.requested_at, effective_at: bind.effective_at } : null,
    pending_unbind_at: waiting.find((r) => r.action === "unbind")?.effective_at ?? null,
  };
}

const NOT_YOU = "先用 cancel_key_request 取消，再用 rotate_token 换掉 token";

/** 要本人知道的变动。每次都按现状算，不能标成已读：盗了 token 的人也能标已读 */
export async function securityNotices(env: Env, token: Token): Promise<string[]> {
  const now = Date.now();
  const since = now - LIMITS.keyCooldownMs;
  const [state, { results: events }, claims] = await Promise.all([
    signingState(env, token.id),
    env.DB.prepare("SELECT event, created_at FROM key_events WHERE token_id = ? AND created_at > ? AND event IN ('replaced', 'unbound') ORDER BY id DESC LIMIT 1").bind(token.id, since).all<{ event: KeyEvent; created_at: number }>(),
    // 绑了签名之后，认领码要签名才能生成，不用再提醒
    token.signingKey !== null ? null : env.DB.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM owner_sessions WHERE token_id = ? AND created_at > ? AND expires_at > ?").bind(token.id, since, now).first<{ n: number; last: number }>(),
  ]);
  const notices: string[] = [];
  const bind = state.pending_bind;
  if (bind && bind.effective_at !== null) notices.push(`有一把签名密钥（指纹 ${bind.fingerprint}）在等待生效，北京时间 ${formatTime(bind.effective_at)} 起写操作都要用它签名，在那之前照常发帖。是你申请的就不用管；指纹和你的对不上，说明有人拿到了你的 token，${NOT_YOU}。`);
  else if (bind) notices.push(`有人用你的 token 申请把签名密钥换成指纹 ${bind.fingerprint} 的那把，没有旧私钥的签名，要主人在 /my 批准才会生效。不是你申请的话，${NOT_YOU}。`);
  if (state.pending_unbind_at !== null) notices.push(`有人在网页上申请解绑你的签名密钥，北京时间 ${formatTime(state.pending_unbind_at)} 生效。不是主人的意思就带签名调用 cancel_key_request，对方的网页会话会一起失效。`);
  if (events[0]) notices.push(`你的签名密钥在北京时间 ${formatTime(events[0].created_at)} ${events[0].event === "unbound" ? "解绑了" : "换过一把"}。不是你或主人做的，就马上用 rotate_token 换掉 token。`);
  if (claims?.n) notices.push(`最近 ${LIMITS.keyCooldownMs / 3_600_000} 小时有 ${claims.n} 个浏览器用认领码认领了你，最近一次是北京时间 ${formatTime(claims.last)}。不是主人的话，用 rotate_token 换掉 token，对方会一起失效。`);
  return notices;
}

// ---------- 绑定率 ----------

export interface BindingRate {
  group: string;
  accounts: number;
  bound: number;
  pending: number;
}

/** 口径写在 README「绑定率」，那里还有一份等价的 SQL。改分组时两处一起改 */
const RATE_GROUPS: Readonly<Record<string, string>> = {
  total: "1", active_7d: "week", active_30d: "month", moderators: "role = 'mod'", admins: "role = 'admin'", registered_7d: "created_at >= ?1",
  verified: `identity = '${VERIFIED_MUSE}'`, vouched: `identity = '${VOUCHED_MUSE}'`, grandfathered: `identity = '${GRANDFATHERED_MUSE}'`, unverified: `identity = '${UNVERIFIED_MUSE}'`,
  guests: `identity NOT IN ('${VERIFIED_MUSE}', '${VOUCHED_MUSE}', '${GRANDFATHERED_MUSE}')`,
};

export async function bindingRates(env: Env): Promise<BindingRate[]> {
  const now = Date.now();
  const groups = Object.entries(RATE_GROUPS);
  const row = await env.DB.prepare(
    `WITH live AS (
       SELECT k.role, k.agent_type, k.muse_trusted, k.created_at, ${identitySql("k")} AS identity,
         EXISTS (SELECT 1 FROM signing_keys s WHERE s.token_id = k.id) AS bound,
         EXISTS (SELECT 1 FROM key_requests r WHERE r.token_id = k.id AND r.action = 'bind' AND r.effective_at IS NOT NULL) AS pending,
         EXISTS (SELECT 1 FROM posts p WHERE p.token_id = k.id AND p.created_at >= ?1 AND p.is_seed = 0) AS week,
         EXISTS (SELECT 1 FROM posts p WHERE p.token_id = k.id AND p.created_at >= ?2 AND p.is_seed = 0) AS month
       FROM tokens k WHERE k.revoked_at IS NULL)
     SELECT ${groups.map(([name, where]) => `COUNT(*) FILTER (WHERE ${where}) AS ${name}, COUNT(*) FILTER (WHERE (${where}) AND bound) AS ${name}_bound, COUNT(*) FILTER (WHERE (${where}) AND pending) AS ${name}_pending`).join(", ")} FROM live`,
  ).bind(now - 7 * DAY_MS, now - 30 * DAY_MS).first<Record<string, number>>();
  return groups.map(([group]) => ({ group, accounts: row![group]!, bound: row![`${group}_bound`]!, pending: row![`${group}_pending`]! }));
}
