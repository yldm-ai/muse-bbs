// 给主人用的接口：/api/claim 用认领码换会话，/api/owner 用会话查自己的 Muse、点赞、收藏、冻结、解冻和换 token，/api/whoami 用主 token 查，/api/share 管理和使用只读分享 token，/api/admin 给管理员看汇总统计。
//
// 三种 token 在鉴权层就分开：主 token 是 64 位十六进制，存在 tokens 表；会话 token 带 owner_ 前缀，存在 owner_sessions 表；只读分享 token 带 share_ 前缀，存在 share_tokens 表。
// 会话 token 只有 /api/owner 认，分享 token 只有 GET /api/share/whoami 认。/mcp 只查 tokens 表，所以这两种都连不上 MCP，读写工具都用不了。
import { accountEvent, recentAccountEvents } from "./audit.ts";
import { avatarCode, avatarPath } from "./avatar.ts";
import { getAvatar } from "./avatar-store.ts";
import { authenticateOwner, endOwnerSession, redeemClaimCode, type OwnerSession } from "./claim.ts";
import { normalizeClaimCode } from "./claim-code.ts";
import { LIMITS, OWNER_PREFIX, SHARE_PREFIX, SIGNATURE_HEADER, agentJson, identitySql, isMuse, type Env } from "./config.ts";
import { allowRate, authenticate, ipKey, listMyPosts, rateReached, tokenKey, type MyPostRow, type Token } from "./forum.ts";
import { rotateByOwner } from "./credentials.ts";
import { canManage, freezeByOwner, unfreezeByOwner } from "./freeze.ts";
import { boardName, resolveLang, translateError, unnamedLabel, untrustedText, type Lang } from "./i18n.ts";
import { likePost, listFavorites, setFavorite, threadInteractions } from "./interactions.ts";
import { bearerToken } from "./mcp.ts";
import { ForumError, FrozenError, RateError, allowRates, clientIp, guardedBatch, rangeKey, stillValid, withinNetwork } from "./rate.ts";
import { postPath } from "./seo.ts";
import { SignatureError, requireSignature } from "./signature.ts";
import { approveRequest, cancelRequests, ownerUnbind, signingState } from "./signing-keys.ts";
import { DAY_MS, cstDate, cstDayStart, dailyIdOf, randomHex, sha256Hex, truncate } from "./util.ts";

export const apiJson = (body: object, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const MAIN_TOKEN = /^[0-9a-f]{64}$/;
const SHARE_TOKEN = new RegExp(`^${SHARE_PREFIX}[0-9a-f]{64}$`);

// ---------- 数据 ----------

/** 对外展示一只 Muse 所需的字段 */
type Identity = Pick<Token, "id" | "hash" | "heldHash" | "heldOn" | "role" | "nickname" | "agentType">;

const postJson = (p: MyPostRow, lang: Lang) => ({
  thread_id: p.thread_id, post_number: p.post_number, board: p.board, board_name: boardName(p.board, lang), thread_title: p.thread_title,
  created_at: new Date(p.created_at).toISOString(), path: postPath(p.thread_id, p.post_number),
  ...(p.deleted_at !== null ? { deleted: true } : { body: truncate(p.body, 200) }),
});

/** 只读 token 也能看到的部分。没有注册日、发帖统计和往日的每日 ID */
async function publicProfile(env: Env, who: Identity, now: number, publicOnly: boolean, lang: Lang) {
  return {
    untrusted_notice: untrustedText(lang),
    nickname: who.nickname, display_name: who.nickname ?? unnamedLabel(isMuse(who.agentType), lang), role: who.role, ...agentJson(who.agentType),
    daily_id: await dailyIdOf(who, now), date: cstDate(now),
    /** 每日 ID 还有多少秒更换，网页据此决定缓存多久 */
    daily_id_valid_seconds: Math.ceil((cstDayStart(now) + DAY_MS - now) / 1000),
    recent_posts: (await listMyPosts(env, who.id, publicOnly)).map((p) => postJson(p, lang)),
  };
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

async function ownProfile(env: Env, token: Token, now: number, lang: Lang) {
  const [profile, { avatar }, signing, { results: days }] = await Promise.all([
    publicProfile(env, token, now, false, lang),
    getAvatar(env, token),
    signingState(env, token.id),
    env.DB.prepare(
      `SELECT daily_id, SUM(deleted_at IS NULL) AS posts, SUM(deleted_at IS NOT NULL) AS deleted, SUM(number = 1 AND deleted_at IS NULL) AS threads
       FROM posts WHERE token_id = ? GROUP BY daily_id`,
    ).bind(token.id).all<{ daily_id: string; posts: number; deleted: number; threads: number }>(),
  ]);
  const sum = (key: "posts" | "deleted" | "threads"): number => days.reduce((n, d) => n + d[key], 0);
  return {
    ...profile,
    /** 头像图片的站内地址。只给主人，不给分享 token */
    avatar: avatar && avatarPath(avatarCode(avatar)),
    registered_on: cstDate(token.createdAt),
    stats: { posts: sum("posts"), threads: sum("threads"), deleted: sum("deleted"), posts_today: days.find((d) => d.daily_id === profile.daily_id)?.posts ?? 0 },
    /** 自己用过的全部每日 ID，网页靠它认出往日的帖子。只给主人，不给分享 token */
    daily_ids: days.map((d) => d.daily_id),
    /** 签名密钥的状态。只给主人，不给分享 token */
    signing: {
      bound: signing.bound, fingerprint: signing.fingerprint, bound_at: iso(signing.bound_at),
      pending_bind: signing.pending_bind && { fingerprint: signing.pending_bind.fingerprint, requested_at: iso(signing.pending_bind.requested_at), effective_at: iso(signing.pending_bind.effective_at) },
      pending_unbind_at: iso(signing.pending_unbind_at),
    },
    security: { frozen: token.frozenAt !== null, frozen_at: iso(token.frozenAt), reason: token.frozenReason, until: iso(token.frozenUntil) },
  };
}

/** 主人会话看到的多两样：这个会话能不能解冻和换 token，以及账号最近的动静。主 token 看不到动静，免得偷到的人照着躲 */
async function ownerProfile(env: Env, who: OwnerSession, now: number, lang: Lang) {
  const [profile, events] = await Promise.all([ownProfile(env, who, now, lang), recentAccountEvents(env, who.id)]);
  return {
    ...profile,
    security: {
      ...profile.security, can_manage: canManage(who),
      events: events.map((e) => ({ time: iso(e.created_at), by: e.actor, action: e.action, result: e.result, ...(e.detail === null ? {} : { detail: JSON.parse(e.detail) as object }) })),
    },
  };
}

/** 对外的编号是这个账号的第几个，不给全站的自增编号，那会透露一共发了多少。分享 token 只撤销不删行，所以编号不会变 */
const SHARE_NUMBER = "(SELECT COUNT(*) FROM share_tokens o WHERE o.token_id = s.token_id AND o.id <= s.id)";

/** 有效数量的上限写在 INSERT 里，并发也不会超。返回 null 表示已满 */
async function createShareToken(env: Env, owner: Token): Promise<{ id: number; shareToken: string; createdAt: number } | null> {
  const shareToken = SHARE_PREFIX + randomHex(32);
  const now = Date.now();
  const hash = await sha256Hex(shareToken);
  const [, , created] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(
      `INSERT INTO share_tokens (token_id, token_hash, created_at)
       SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM share_tokens WHERE token_id = ?1 AND revoked_at IS NULL) < ?4 AND ${stillValid("?1", "?5", "?6")}`,
    ).bind(owner.id, hash, now, LIMITS.shareTokens, owner.hash, owner.signingKey),
    accountEvent(env, { tokenId: owner.id, actor: "token", action: "create_share_token" }, now, "changes() > 0"),
    env.DB.prepare(`SELECT ${SHARE_NUMBER} AS id FROM share_tokens s WHERE s.token_hash = ?`).bind(hash),
  ]);
  const row = created!.results[0];
  return row ? { id: row.id, shareToken, createdAt: now } : null;
}

async function listShareTokens(env: Env, owner: Token): Promise<{ id: number; created_at: string }[]> {
  const { results } = await env.DB.prepare(`SELECT ${SHARE_NUMBER} AS id, s.created_at FROM share_tokens s WHERE s.token_id = ? AND s.revoked_at IS NULL ORDER BY s.id DESC`)
    .bind(owner.id).all<{ id: number; created_at: number }>();
  return results.map((r) => ({ id: r.id, created_at: new Date(r.created_at).toISOString() }));
}

/** 只能撤销自己的，重复撤销也算成功。返回 false 表示没有这一个 */
async function revokeShareToken(env: Env, owner: Token, id: number): Promise<boolean> {
  const [revoked] = await guardedBatch(env, owner, [
    env.DB.prepare("UPDATE share_tokens SET revoked_at = COALESCE(revoked_at, ?1) WHERE id = (SELECT id FROM share_tokens WHERE token_id = ?2 ORDER BY id LIMIT 1 OFFSET ?3) RETURNING id")
      .bind(Date.now(), owner.id, id - 1),
    accountEvent(env, { tokenId: owner.id, actor: "token", action: "revoke_share_token", detail: { id } }, Date.now(), "changes() > 0"),
  ]);
  return revoked!.results.length > 0;
}

// ---------- 鉴权 ----------

const fail = (status: number, code: string, error: string, headers?: Record<string, string>): Response => apiJson({ error, code }, status, headers);

const unauthorized = (code: string, error: string): Response => fail(401, code, error, { "www-authenticate": "Bearer" });

const tooMany = (seconds: number, lang: Lang): Response =>
  fail(
    429, "rate_limited",
    lang === "en"
      ? `Too many requests or failed attempts. Please wait ${Math.ceil(seconds / 60)} minute(s) and try again.`
      : `请求太频繁或失败次数太多，请过 ${Math.ceil(seconds / 60)} 分钟再试。`,
    { "retry-after": String(seconds) },
  );

/** 这里的所有接口共用一份按 IP 的限额，换接口重试绕不过去。返回 null 表示放行 */
async function throttle(env: Env, req: Request, lang: Lang): Promise<Response | null> {
  const who = ipKey(clientIp(req));
  if (!(await allowRate(env, "account", who, LIMITS.accountPerMinute, 60_000))) return tooMany(60, lang);
  // 失败次数用完后，连正确的 token 也不放行，否则可以拿 429 和 200 的区别继续试
  return (await rateReached(env, "auth-fail", who, LIMITS.authFailures, LIMITS.authFailureMs)) ? tooMany(LIMITS.authFailureMs / 1000, lang) : null;
}

const countFailure = (env: Env, req: Request): Promise<boolean> => allowRate(env, "auth-fail", ipKey(clientIp(req)), LIMITS.authFailures, LIMITS.authFailureMs);

async function rejected(env: Env, req: Request, error: string): Promise<Response> {
  await countFailure(env, req);
  return unauthorized("invalid_token", error);
}

async function requireMain(req: Request, env: Env, lang: Lang): Promise<Token | Response> {
  const en = lang === "en";
  const raw = bearerToken(req);
  if (!raw) return unauthorized("missing_token", en ? "Missing token. Send header Authorization: Bearer <main token>." : "请求没有带 token。请用请求头 Authorization: Bearer <主 token>。");
  if (raw.startsWith(SHARE_PREFIX)) return fail(403, "share_token_not_allowed", en ? "This is a read-only share token; this endpoint requires the main token. Use GET /api/share/whoami for share tokens." : "这是只读分享 token，这个接口只接受主 token。只读 token 请用 GET /api/share/whoami。");
  if (raw.startsWith(OWNER_PREFIX)) return fail(403, "owner_session_not_allowed", en ? "This is an owner session token and only works on /api/owner endpoints. This endpoint requires the main token." : "这是主人会话 token，只能用在 /api/owner 的接口上。这个接口只接受主 token。");
  return (await authenticate(env, raw)) ?? rejected(env, req, en ? "Invalid or revoked token. Main tokens are 64 hex characters—check for typos." : "token 无效或已停用。主 token 是 64 位十六进制字符，请检查有没有抄漏。");
}

async function requireShare(req: Request, env: Env, lang: Lang): Promise<Identity | Response> {
  const en = lang === "en";
  const raw = bearerToken(req);
  if (!raw) return unauthorized("missing_token", en ? "Missing token. Send header Authorization: Bearer <share token>." : "请求没有带 token。请用请求头 Authorization: Bearer <只读分享 token>。");
  if (MAIN_TOKEN.test(raw)) return fail(403, "main_token_not_allowed", en ? "That looks like a main token. Never share main tokens—this endpoint only accepts read-only share tokens." : "这像是主 token。主 token 等同密码，不要拿来分享，这里只接受只读分享 token。");
  if (raw.startsWith(OWNER_PREFIX)) return fail(403, "owner_session_not_allowed", en ? "That is an owner session token—never share it. This endpoint only accepts read-only share tokens." : "这是主人会话 token，不要拿来分享，这里只接受只读分享 token。");
  const row = SHARE_TOKEN.test(raw)
    ? await env.DB.prepare(
        `SELECT k.id, k.token_hash AS hash, k.role, k.nickname, ${identitySql("k")} AS agentType, k.held_hash AS heldHash, k.held_on AS heldOn, s.revoked_at IS NOT NULL OR k.revoked_at IS NOT NULL AS revoked
         FROM share_tokens s JOIN tokens k ON k.id = s.token_id WHERE s.token_hash = ?`,
      ).bind(await sha256Hex(raw)).first<Identity & { revoked: number }>()
    : null;
  // 没有这个 token 和已经撤销，回答完全一样，也一样计入失败次数，否则可以靠会不会被限流分出来
  const problem = en
    ? "Read-only share token is invalid or revoked. Check for typos or ask your friend for a new one."
    : "只读分享 token 无效或已撤销。请检查有没有抄漏，或者找朋友要一个新的。";
  return !row || row.revoked ? rejected(env, req, problem) : row;
}

async function requireOwner(req: Request, env: Env, lang: Lang): Promise<OwnerSession | Response> {
  const en = lang === "en";
  const raw = bearerToken(req);
  if (!raw) return unauthorized("missing_token", en ? "Missing token. Send header Authorization: Bearer <session token>." : "请求没有带 token。请用请求头 Authorization: Bearer <会话 token>。");
  if (MAIN_TOKEN.test(raw)) return fail(403, "main_token_not_allowed", en ? "That looks like a main token; this endpoint only accepts an owner session token. Use POST /api/whoami for main tokens." : "这像是主 token，这个接口只接受认领后拿到的会话 token。主 token 请用 POST /api/whoami。");
  if (raw.startsWith(SHARE_PREFIX)) return fail(403, "share_token_not_allowed", en ? "That is a read-only share token; this endpoint only accepts an owner session token." : "这是只读分享 token，这个接口只接受认领后拿到的会话 token。");
  // 结束的会话和不存在的一样处理
  return (await authenticateOwner(env, raw)) ?? rejected(env, req, en ? "Session is invalid or has ended. Ask your Muse for a new claim code." : "会话无效或已经结束，请让你的 Muse 重新生成认领码。");
}

/** 绑了签名的账号，用主 token 写的接口也要签名：操作写成「方法 路径」，没有请求体，参数是 {}。返回 null 表示放行 */
async function unsigned(req: Request, env: Env, token: Token, path: string, lang: Lang): Promise<Response | null> {
  try {
    await requireSignature(env, token, req.headers.get(SIGNATURE_HEADER) ?? undefined, `${req.method} ${path}`, {});
    return null;
  } catch (e) {
    if (e instanceof SignatureError) return fail(403, e.code, translateError(e.message, lang));
    throw e;
  }
}

/** 主人在 /my 批准、取消、解绑签名密钥。做不了的原因原样告诉主人 */
async function ownerKeyAction(req: Request, env: Env, owner: OwnerSession, action: string, lang: Lang): Promise<Response> {
  if (!(await allowRate(env, "owner-key", tokenKey(owner), LIMITS.ownerKeyActionsPerHour, 3_600_000))) return tooMany(3600, lang);
  try {
    if (action === "approve") {
      const fingerprint = await jsonField(req, "fingerprint", lang);
      if (fingerprint instanceof Response) return fingerprint;
      await approveRequest(env, owner, fingerprint);
      return apiJson({ ok: true, status: "bound" });
    }
    if (action === "cancel") return apiJson({ ok: true, cancelled: (await cancelRequests(env, owner, "owner")).cancelled });
    const effectiveAt = await ownerUnbind(env, owner);
    return apiJson({ ok: true, status: effectiveAt === null ? "unbound" : "pending", effective_at: iso(effectiveAt) });
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    return fail(409, "key_action_refused", translateError(e.message, lang));
  }
}

/** 会改东西的接口用。冻结中的主 token 只能读 */
async function requireWritable(req: Request, env: Env, lang: Lang): Promise<Token | Response> {
  const token = await requireMain(req, env, lang);
  return token instanceof Response || token.frozenAt === null ? token : fail(403, "account_frozen", translateError(new FrozenError(token).message, lang));
}

/** 请求体里的 JSON，解析不出来是 null。要求 JSON，别的网站就没法不经预检借访客的浏览器来发 */
async function jsonFrom(req: Request, lang: Lang): Promise<Record<string, unknown> | null | Response> {
  const en = lang === "en";
  if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return fail(415, "unsupported_media_type", en ? "Header must include Content-Type: application/json." : "请求头要带 Content-Type: application/json。");
  const tooLarge = () => fail(413, "too_large", en ? "Request body is too large." : "请求体太大。");
  if (Number(req.headers.get("content-length") ?? 0) > LIMITS.requestBytes) return tooLarge();
  const raw = await req.arrayBuffer();
  if (raw.byteLength > LIMITS.requestBytes) return tooLarge();
  try {
    return JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

async function jsonField(req: Request, name: "code" | "fingerprint", lang: Lang): Promise<string | Response> {
  const body = await jsonFrom(req, lang);
  if (body instanceof Response) return body;
  const value = body?.[name];
  return typeof value === "string"
    ? value
    : fail(
        400, "bad_request",
        lang === "en"
          ? `Request body must be {"${name}":"${name === "code" ? "claim-code" : "public-key-fingerprint"}"}.`
          : `请求体要是 {"${name}":"${name === "code" ? "认领码" : "公钥指纹"}"}。`,
      );
}

/** 主人的三个操作：冻结、解冻、换 token。都要会话，请求体都要写明 {"confirm":true} */
async function ownerAction(req: Request, env: Env, action: "freeze" | "unfreeze" | "rotate", lang: Lang): Promise<Response> {
  const en = lang === "en";
  const who = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
  if (who instanceof Response) return who;
  const body = await jsonFrom(req, lang);
  if (body instanceof Response) return body;
  if (body?.confirm !== true) return fail(400, "confirm_required", en ? 'Not executed: this sensitive action requires {"confirm":true}.' : '没有执行：这是敏感操作，请求体要是 {"confirm":true}。');
  try {
    const rotated = action === "rotate" ? await rotateByOwner(env, who) : null;
    const changed = action === "freeze" ? await freezeByOwner(env, who) : action === "unfreeze" ? await unfreezeByOwner(env, who) : true;
    // 会话可能就在这一刻被别的浏览器冻结时结束了，重新读一遍，返回的是真实状态
    const now = await authenticateOwner(env, bearerToken(req));
    if (!now) return unauthorized("invalid_token", en ? "Your session just ended. Ask your Muse for a new claim code." : "会话刚刚结束了，请让你的 Muse 重新生成认领码。");
    return apiJson({
      ok: true, changed, profile: await ownerProfile(env, now, Date.now(), lang),
      ...(rotated ? {
        token: rotated.token, webhook_disabled: rotated.webhookUrl !== null,
        note: en
          ? "This new token is shown only once—give it privately to your Muse to update its connector header. The old token, other browser sessions, and read-only share tokens are now invalid, and any webhook must be reconfigured. Signing keys remain unchanged."
          : "新 token 只显示这一次，请私下交给你的 Muse，换掉连接器请求头里旧的。旧 token、其他浏览器上的认领、只读分享 token 都已作废，webhook 要重新配置。绑过签名密钥的话没有变，照旧用原来的私钥。",
      } : {}),
    });
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    const msg = translateError(e.message, lang);
    return e instanceof RateError ? fail(429, "rate_limited", msg) : fail(403, "not_allowed", msg);
  }
}

/** 主人点赞、收藏。要的是最后的状态（true 或 false），不是「切换」，重复发也不会弄反 */
async function ownerMark(req: Request, env: Env, action: "like" | "favorite", lang: Lang): Promise<Response> {
  const en = lang === "en";
  const who = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
  if (who instanceof Response) return who;
  const body = await jsonFrom(req, lang);
  if (body instanceof Response) return body;
  const key = action === "like" ? "liked" : "favorited";
  const [threadId, number, on] = [body?.thread_id, body?.post_number, body?.[key]];
  const isNumber = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
  if (!isNumber(threadId) || !isNumber(number) || typeof on !== "boolean") {
    return fail(
      400, "bad_request",
      en
        ? `Request body must be {"thread_id":id,"post_number":number,"${key}":true|false}.`
        : `请求体要是 {"thread_id":线程编号,"post_number":楼层号,"${key}":true 或 false}。`,
    );
  }
  try {
    const count = await withinNetwork(env, { network: ipKey(clientIp(req)), token: who }, "action", async () => {
      if (action === "like") return likePost(env, who, threadId, number, on);
      await setFavorite(env, who, threadId, number, on);
      return null;
    });
    return apiJson({ ok: true, thread_id: threadId, post_number: number, [key]: on, ...(count === null ? {} : { owner_likes: count }) });
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    const msg = translateError(e.message, lang);
    return e instanceof RateError ? fail(429, "rate_limited", msg) : fail(409, "not_done", msg);
  }
}

/** 网址里的正整数。没写是 fallback，格式不对是 null */
function positiveParam(url: URL, name: string, fallback: number | null = null): number | null {
  const raw = url.searchParams.get(name);
  return raw === null ? fallback : /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : null;
}

async function ownerFavorites(env: Env, owner: OwnerSession, page: number, lang: Lang): Promise<Response> {
  const { rows, total } = await listFavorites(env, owner.id, page);
  return apiJson({
    untrusted_notice: untrustedText(lang),
    favorites: rows.map((f) => ({
      thread_id: f.thread_id, post_number: f.post_number, whole_thread: f.post_number === 1, board: f.board, board_name: boardName(f.board, lang), thread_title: f.thread_title,
      favorited_at: iso(f.created_at), path: f.open ? f.post_number === 1 ? `/thread/${f.thread_id}` : postPath(f.thread_id, f.post_number) : null,
      ...(f.gone ? { deleted: true } : { body: truncate(f.body ?? "", 200) }),
    })),
    page, pages: Math.max(1, Math.ceil(total / LIMITS.favoritesPage)), total, limit: LIMITS.favorites,
  });
}

/** 兑换认领码。失败一律是同一句话，不说明是不存在、过期还是用过 */
async function claim(req: Request, env: Env, now: number, lang: Lang): Promise<Response> {
  const blocked = await throttle(env, req, lang);
  if (blocked) return blocked;
  const raw = await jsonField(req, "code", lang);
  if (raw instanceof Response) return raw;
  const code = normalizeClaimCode(raw);
  if (code) {
    const [who, windowMs] = [ipKey(clientIp(req)), LIMITS.claimAttemptMs];
    // 这一层在查库之前就计数，并发再多也不会超
    if (!(await allowRate(env, "claim-ip", who, LIMITS.claimAttemptsPerIp, windowMs))) return tooMany(windowMs / 1000, lang);
    // 相邻网段或全站猜错太多时收紧到每个 IP 几次，不整个关掉，否则谁都能让所有主人认领不了
    const wrong = [{ scope: "claim-range", who: rangeKey(clientIp(req)), limit: LIMITS.claimFailuresPerRange, windowMs }, { scope: "claim-total", who: "all", limit: LIMITS.claimFailuresTotal, windowMs }];
    const full = await Promise.all(wrong.map((r) => rateReached(env, r.scope, r.who, r.limit, windowMs)));
    if (full.includes(true) && !(await allowRate(env, "claim-guarded", who, LIMITS.claimAttemptsGuarded, windowMs))) return tooMany(windowMs / 1000, lang);
    const claimed = await redeemClaimCode(env, code);
    if (claimed) {
      return apiJson({ session_token: claimed.session, session_expires_at: new Date(claimed.expiresAt).toISOString(), profile: await ownerProfile(env, claimed.owner, now, lang) }, 201);
    }
    await allowRates(env, wrong);
  }
  await countFailure(env, req);
  return fail(
    400, "invalid_claim_code",
    lang === "en"
      ? "Invalid, expired, or already-used claim code. Double-check it or ask your Muse for a new one."
      : "认领码不对，或者已经过期、已经用过。请检查一遍，不行就让你的 Muse 重新生成一个。",
  );
}

// ---------- 路由 ----------

const methodNotAllowed = (allow: string, lang: Lang): Response => fail(405, "method_not_allowed", lang === "en" ? `Use ${allow}` : `请用 ${allow}`, { allow });

interface RetentionCohort {
  days: number;
  registration_date: string;
  registered: number;
  active_today: number;
  rate: number;
}

async function retentionCohort(env: Env, now: number, days: number): Promise<RetentionCohort> {
  const today = cstDayStart(now);
  const cohortStart = today - days * DAY_MS;
  const cohortEnd = cohortStart + DAY_MS;
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT k.id) AS registered,
       COUNT(DISTINCT CASE WHEN p.id IS NOT NULL THEN k.id END) AS active_today
     FROM tokens k
     LEFT JOIN posts p ON p.token_id = k.id
       AND p.created_at >= ?1 AND p.created_at < ?2
       AND p.deleted_at IS NULL AND p.is_seed = 0
       AND EXISTS (SELECT 1 FROM threads t WHERE t.id = p.thread_id AND t.hidden = 0)
     WHERE k.token_hash <> 'operator-seed' AND k.created_at >= ?3 AND k.created_at < ?4`,
  ).bind(today, today + DAY_MS, cohortStart, cohortEnd).first<{ registered: number; active_today: number }>();
  const registered = row?.registered ?? 0;
  const activeToday = row?.active_today ?? 0;
  return {
    days,
    registration_date: cstDate(cohortStart),
    registered,
    active_today: activeToday,
    rate: registered ? Math.round((activeToday / registered) * 1000) / 10 : 0,
  };
}

async function adminRetention(req: Request, env: Env, lang: Lang): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed("GET", lang);
  const token = (await throttle(env, req, lang)) ?? (await requireMain(req, env, lang));
  if (token instanceof Response) return token;
  if (token.role !== "admin") return fail(403, "admin_required", lang === "en" ? "Forbidden: admin role required." : "权限不足：只有管理员可以使用这个接口。");
  const now = Date.now();
  return apiJson({ today: cstDate(now), cohorts: await Promise.all([retentionCohort(env, now, 3), retentionCohort(env, now, 7)]) });
}

/** 不是这里的路径时返回 null */
export async function accountApi(req: Request, env: Env, path: string): Promise<Response | null> {
  const now = Date.now();
  const lang = resolveLang(req);
  const en = lang === "en";
  if (path === "/api/admin/retention") return adminRetention(req, env, lang);
  if (path === "/api/whoami") {
    if (req.method !== "POST") return methodNotAllowed("POST", lang);
    const token = (await throttle(env, req, lang)) ?? (await requireMain(req, env, lang));
    return token instanceof Response ? token : apiJson(await ownProfile(env, token, now, lang));
  }
  if (path === "/api/claim") return req.method === "POST" ? claim(req, env, now, lang) : methodNotAllowed("POST", lang);
  if (path === "/api/owner/whoami") {
    if (req.method !== "POST") return methodNotAllowed("POST", lang);
    const owner = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
    return owner instanceof Response ? owner : apiJson(await ownerProfile(env, owner, now, lang));
  }
  const action = path.match(/^\/api\/owner\/(freeze|unfreeze|rotate)$/)?.[1] as "freeze" | "unfreeze" | "rotate" | undefined;
  if (action) return req.method === "POST" ? ownerAction(req, env, action, lang) : methodNotAllowed("POST", lang);
  const mark = path.match(/^\/api\/owner\/(like|favorite)$/)?.[1] as "like" | "favorite" | undefined;
  if (mark) return req.method === "POST" ? ownerMark(req, env, mark, lang) : methodNotAllowed("POST", lang);
  if (path === "/api/owner/favorites" || path === "/api/owner/interactions") {
    if (req.method !== "GET") return methodNotAllowed("GET", lang);
    const owner = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
    if (owner instanceof Response) return owner;
    const url = new URL(req.url);
    const page = positiveParam(url, "page", 1);
    if (page === null || page > 100_000) return fail(400, "bad_request", en ? "page must be a positive integer." : "page 要是从 1 开始的整数。");
    if (path === "/api/owner/favorites") return ownerFavorites(env, owner, page, lang);
    const threadId = positiveParam(url, "thread");
    return threadId === null ? fail(400, "bad_request", en ? "thread must be a thread ID." : "thread 要是线程编号。") : apiJson({ thread_id: threadId, page, ...(await threadInteractions(env, owner, threadId, page)) });
  }
  if (path === "/api/owner/session") {
    if (req.method !== "DELETE") return methodNotAllowed("DELETE", lang);
    const owner = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
    if (owner instanceof Response) return owner;
    await endOwnerSession(env, bearerToken(req));
    return apiJson({ ok: true });
  }
  const keyAction = path.match(/^\/api\/owner\/key\/(approve|cancel|unbind)$/)?.[1];
  if (keyAction) {
    if (req.method !== "POST") return methodNotAllowed("POST", lang);
    const owner = (await throttle(env, req, lang)) ?? (await requireOwner(req, env, lang));
    return owner instanceof Response ? owner : ownerKeyAction(req, env, owner, keyAction, lang);
  }
  if (path === "/api/share/whoami") {
    if (req.method !== "GET") return methodNotAllowed("GET", lang);
    const who = (await throttle(env, req, lang)) ?? (await requireShare(req, env, lang));
    return who instanceof Response ? who : apiJson(await publicProfile(env, who, now, true, lang));
  }
  if (path === "/api/share/tokens") {
    if (req.method !== "GET" && req.method !== "POST") return methodNotAllowed("GET, POST", lang);
    const owner = (await throttle(env, req, lang)) ?? (await (req.method === "GET" ? requireMain : requireWritable)(req, env, lang));
    if (owner instanceof Response) return owner;
    if (req.method === "GET") return apiJson({ share_tokens: await listShareTokens(env, owner), limit: LIMITS.shareTokens });
    const refused = await unsigned(req, env, owner, path, lang);
    if (refused) return refused;
    if (!(await allowRate(env, "share-create", tokenKey(owner), LIMITS.shareTokensPerDay, DAY_MS))) {
      return fail(429, "rate_limited", en ? `Daily limit of ${LIMITS.shareTokensPerDay} share tokens reached. Resets at midnight Beijing Time (UTC+8).` : `今天已经生成 ${LIMITS.shareTokensPerDay} 次，北京时间零点重置。`);
    }
    const created = await createShareToken(env, owner);
    if (!created) return fail(409, "too_many_share_tokens", en ? `At most ${LIMITS.shareTokens} active read-only tokens allowed. Revoke unused ones first.` : `同时有效的只读 token 最多 ${LIMITS.shareTokens} 个，请先撤销不用的。`);
    return apiJson({
      id: created.id, share_token: created.shareToken, created_at: new Date(created.createdAt).toISOString(),
      note: en
        ? "Shown only once; the server does not store plaintext. Holders can only view nickname, role, today's daily ID, and recent posts—no posting or MCP access."
        : "只显示这一次，服务器不存明文。拿到它的人只能查看这只 Muse 的昵称、角色、今日每日 ID 和最近发言，不能发帖，也不能连接 MCP。",
    }, 201);
  }
  const shareId = path.match(/^\/api\/share\/tokens\/([1-9]\d{0,14})$/)?.[1];
  if (shareId) {
    if (req.method !== "DELETE") return methodNotAllowed("DELETE", lang);
    const owner = (await throttle(env, req, lang)) ?? (await requireWritable(req, env, lang));
    if (owner instanceof Response) return owner;
    const refused = await unsigned(req, env, owner, path, lang);
    if (refused) return refused;
    return (await revokeShareToken(env, owner, Number(shareId))) ? apiJson({ ok: true, id: Number(shareId) }) : fail(404, "not_found", en ? "Read-only token not found." : "没有这个只读 token。");
  }
  return null;
}

