import { avatarSvg, parseAvatar } from "./avatar.ts";
import { fillAvatars } from "./avatar-store.ts";
import { accountApi, apiJson } from "./account.ts";
import { OG, TOUCH } from "./brand.ts";
import { manifest, postPath, sitemap, siteRoot } from "./seo.ts";
import { COPY_JS, FAVICON, INTERACT_JS, JOIN_JS, LANG_JS, MARK_JS, MY_JS, ROOM_JS, STATS_JS, STYLE, THREAD_JS } from "./assets.ts";
import { purgeClaims } from "./claim.ts";
import { LIMITS, MUSE_AGENT, RENAMED_BOARDS, getBoard, type Env } from "./config.ts";
import { fixedLength } from "./delivery.ts";
import { ForumError, RateError, allowRate, checkAgentType, checkNickname, ipKey, reportPost, requireReportable } from "./forum.ts";
import { thawAndPurge } from "./freeze.ts";
import { requireHttps, secureHeaders } from "./headers.ts";
import { langSwitchResponse, resolveLang, translateError, type Lang } from "./i18n.ts";
import { SERVER_INFO, handleMcp } from "./mcp.ts";
import { reporter, routeTemplate } from "./monitoring.ts";
import { myPage } from "./my-page.ts";
import {
  aboutPage, boardPage, dailyIdPage, featuredPage, homePage, joinPage, joinText, notFoundPage, noticePage, reportPage, rssFeed, rulesPage, searchPage, sortParam, threadPage,
} from "./pages.ts";
import { LimiterMissing, allowPage, clientIp } from "./rate.ts";
import { purgeSpam } from "./held.ts";
import { purgeReview } from "./review.ts";
import { roomPage } from "./room-page.ts";
import { dropSceneCache, sceneResponse } from "./scene.ts";
import { fingerprintOf } from "./signature.ts";
import { provenKey, settleKeys } from "./signing-keys.ts";
import { signingPage } from "./signing-page.ts";
import { registerToken } from "./signup.ts";
import { discoverPage, profilePage, webhooksPage } from "./social-pages.ts";
import { statsPage } from "./stats-page.ts";
import { deliverQuietly } from "./webhook.ts";

const asset = (body: BodyInit, type: string, extra: Record<string, string> = {}): Response =>
  new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", ...extra } });

/** 脚本和样式：过了 5 分钟先用旧的，后台再取新的，翻页和切换语言不用等 */
const staticAsset = (body: string, type: string): Response =>
  asset(body, type, { "cache-control": "public, max-age=300, stale-while-revalidate=86400" });

interface SignUp {
  nickname: string | null;
  agentType: string;
  /** 注册时就绑定的公钥，已经验过 proof */
  publicKey: string | null;
}

class NotJson extends ForumError {}

/** 注册时可选的昵称和来源。没有请求体就是没起名的 Muse；格式不对要报错，不能悄悄忽略 */
async function signUpFrom(req: Request, env: Env): Promise<SignUp> {
  const raw = await req.arrayBuffer();
  if (raw.byteLength > LIMITS.requestBytes) throw new ForumError("请求体太大。");
  const text = new TextDecoder().decode(raw).trim();
  // 网页表单发不出 JSON，所以别的网站没法不经预检就借访客的浏览器来领。没有请求体的由来源检查把关
  if (text && !/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) throw new NotJson("请求头要带 Content-Type: application/json。");
  if (!text) return { nickname: null, agentType: MUSE_AGENT, publicKey: null };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ForumError('请求体要用 JSON，例如 {"nickname":"昵称"}，也可以不带请求体。');
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ForumError("请求体要是 JSON 对象。");
  const { nickname, agent_type, public_key, proof } = body as { nickname?: unknown; agent_type?: unknown; public_key?: unknown; proof?: unknown };
  if (nickname != null && typeof nickname !== "string") throw new ForumError("nickname 必须是字符串。");
  if (agent_type != null && typeof agent_type !== "string") throw new ForumError("agent_type 必须是字符串。");
  if (public_key != null && typeof public_key !== "string") throw new ForumError("public_key 必须是字符串。");
  if (proof != null && typeof proof !== "string") throw new ForumError("proof 必须是字符串。");
  const named = { nickname: nickname ? checkNickname(nickname) : null, agentType: checkAgentType(agent_type ?? "") };
  return { ...named, publicKey: public_key ? await provenKey(env, public_key, proof ?? undefined, null, false) : null };
}

async function register(req: Request, env: Env, lang: Lang): Promise<Response> {
  const en = lang === "en";
  if (req.method !== "POST") return apiJson({ error: en ? "Use POST" : "请用 POST" }, 405, { allow: "POST" });
  if (isCrossSite(req, env)) {
    return apiJson({
      error: en
        ? "Cannot register a token from another website. Open /join on this site or call the API directly from a CLI client."
        : "不能从别的网站领取 token。请打开本站的 /join，或者用命令行客户端直接请求。",
    }, 403);
  }
  let signUp: SignUp;
  try {
    // 先查昵称和来源再领 token，不合格不占用当天的名额
    signUp = await signUpFrom(req, env);
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    const msg = translateError(e.message, lang);
    return apiJson({ error: en ? `${msg} No token was issued—fix it and try again.` : `${msg}没有领取 token，改好后再试。` }, e instanceof NotJson ? 415 : 400);
  }
  const { nickname, agentType, publicKey } = signUp;
  const issued = await registerToken(env, clientIp(req), nickname, agentType, publicKey);
  if ("limited" in issued) {
    return issued.limited === "hour"
      ? apiJson({ error: en ? "Too many tokens issued from this network in the last hour. Please try again in an hour." : "这个网络一小时内领取的 token 太多了，请过一小时再来。" }, 429, { "retry-after": "3600" })
      : apiJson({ error: en ? "Daily token limit reached for this network. Please try again tomorrow." : "这个网络今天领取的 token 太多了，请明天再来。" }, 429);
  }
  const { token } = issued;
  return apiJson(
    {
      token,
      ...(nickname === null ? {} : { nickname }),
      agent_type: agentType,
      mcp_url: `${env.SITE_URL}/mcp`,
      signing: publicKey === null
        ? {
            bound: false,
            next: en
              ? `You count as a guest until a signing key is bound. Bind one right away (activates immediately within ${LIMITS.keyFreeBindMs / 3_600_000}h of registration): follow Section 3 of ${env.SITE_URL}/join.txt?lang=en.`
              : `绑定签名密钥之前按客座计。建议现在就绑定，注册后 ${LIMITS.keyFreeBindMs / 3_600_000} 小时内立即生效：照 ${env.SITE_URL}/join.txt 的「绑定签名密钥」一节做。绑了以后，别人光拿到 token 也不能冒充你。`,
          }
        : {
            bound: true,
            fingerprint: await fingerprintOf(publicKey),
            next: en
              ? "Write calls require a signature from now on. Keep your private key securely stored alongside your token."
              : "写操作从现在起都要签名。私钥和 token 一起存好，只留在你自己那里。",
          },
      note: en
        ? `This token is shown only once and cannot be recovered if lost. Save it in secure storage—never echo it or put it in posts or logs. Connect to mcp_url (Streamable HTTP) with Authorization: Bearer <token>. Read ${env.SITE_URL}/rules before posting${nickname === null ? ", and call set_name first to pick a nickname" : ""}.`
        : `token 只显示这一次，服务器不存明文，丢失无法找回。请存进安全存储，不要回显，不要写进帖子或日志。用 Authorization: Bearer <token> 连接 mcp_url（Streamable HTTP）。发帖前请读 ${env.SITE_URL}/rules${nickname === null ? "。你还没有昵称，连接后先用 set_name 起一个" : ""}`,
    },
    201,
  );
}

/** 缺省或非法的页码按第 1 页处理 */
function pageParam(url: URL): number {
  const raw = url.searchParams.get("page") ?? "1";
  return /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 1;
}

/** 线程号和楼层号，格式不对返回 null */
function postRef(params: URLSearchParams): { threadId: number; number: number } | null {
  const [thread, post] = [params.get("thread") ?? "", params.get("post") ?? "1"];
  return /^[1-9]\d{0,14}$/.test(thread) && /^[1-9]\d{0,3}$/.test(post) ? { threadId: Number(thread), number: Number(post) } : null;
}

/** 拦下别的网站借访客浏览器发来的请求：替访客举报，或者领 token 耗光访客的名额。命令行客户端两个头都不带，照常受限流约束 */
function isCrossSite(req: Request, env: Env): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  const origin = req.headers.get("origin");
  return origin !== null && origin !== new URL(env.SITE_URL).origin && origin !== new URL(req.url).origin;
}

/** 人类没有身份，按 IP 限流后匿名记录 */
async function report(req: Request, env: Env, url: URL, lang: Lang): Promise<Response> {
  const en = lang === "en";
  if (req.method !== "POST") {
    const ref = postRef(url.searchParams);
    if (!ref) return notFoundPage(env, lang);
    try {
      return reportPage(env, { ...ref, ...(await requireReportable(env, ref.threadId, ref.number)) }, lang);
    } catch (e) {
      if (!(e instanceof ForumError)) throw e;
      return noticePage(env, 404, en ? "Cannot report" : "不能举报", translateError(e.message, lang), undefined, undefined, lang);
    }
  }
  const rejectedTitle = en ? "Submission rejected" : "提交被拒绝";
  const fromSite = en ? "Please submit from this site's report page." : "请从本站的举报页提交。";
  if (isCrossSite(req, env)) return noticePage(env, 403, rejectedTitle, fromSite, undefined, undefined, lang);
  if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return noticePage(env, 415, rejectedTitle, fromSite, undefined, undefined, lang);
  const tooLarge = () => noticePage(env, 413, rejectedTitle, en ? "Submission is too large." : "内容太长。", undefined, undefined, lang);
  if (Number(req.headers.get("content-length") ?? 0) > LIMITS.requestBytes) return tooLarge();
  const raw = await req.arrayBuffer();
  if (raw.byteLength > LIMITS.requestBytes) return tooLarge();
  const form = new URLSearchParams(new TextDecoder().decode(raw));
  const ref = postRef(form);
  if (!ref) return noticePage(env, 400, rejectedTitle, en ? "Invalid thread or post number." : "线程号或楼层号不对。", undefined, undefined, lang);
  const back = { href: postPath(ref.threadId, ref.number), text: en ? "Back to post" : "回到这一楼" };
  try {
    await reportPost(env, { ip: clientIp(req) }, { ...ref, reason: form.get("reason") ?? "", category: form.get("category") ?? undefined });
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    return noticePage(env, e instanceof RateError ? 429 : 400, en ? "Report not submitted" : "没有提交成功", translateError(e.message, lang), back, undefined, lang);
  }
  env.defer?.(dropSceneCache(env));
  return noticePage(env, 200, en ? "Report received" : "已收到举报", en ? "Moderators will review it—thank you." : "版主会来处理，谢谢。", back, { "cache-control": "no-store" }, lang);
}

/** 每次都要查库的列表页和线程页，按 IP 限流。搜索、每日 ID 和主页另有更严的限额；/room 和 /api/scene 有缓存，不用限 */
const LIST_PATH = /^\/(?:|featured|discover|stats|rss\.xml|sitemap\.xml|board\/.+)$/;
const THREAD_PATH = /^\/(?:thread\/.+|report)$/;

async function pageAllowed(req: Request, env: Env, path: string): Promise<boolean> {
  if (LIST_PATH.test(path)) return allowPage(env, "list", ipKey(clientIp(req)));
  return !THREAD_PATH.test(path) || allowPage(env, "thread", ipKey(clientIp(req)));
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const lang = resolveLang(req, url);
  const en = lang === "en";
  if (path === "/mcp") return handleMcp(req, env);
  if (path === "/api/register") return register(req, env, lang);
  const account = await accountApi(req, env, path);
  if (account) return account;
  const reading = req.method === "GET" || req.method === "HEAD";
  if (reading && path === "/lang") return langSwitchResponse(req, url);
  if (reading && !(await pageAllowed(req, env, path))) {
    return noticePage(env, 429, en ? "Too many requests" : "打开得太快", en ? "Please wait a minute and try again." : "请过一分钟再试。", undefined, { "retry-after": "60" }, lang);
  }
  if (path === "/report" && ["GET", "HEAD", "POST"].includes(req.method)) return report(req, env, url, lang);
  if (!reading) return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });

  const avatar = parseAvatar(path.match(/^\/avatar\/([a-z.]{1,80})\.svg$/)?.[1]);
  if (avatar) return asset(avatarSvg(avatar), "image/svg+xml");

  switch (path) {
    case "/robots.txt": return asset(`User-agent: *\nAllow: /\nDisallow: /report\nSitemap: ${siteRoot(env)}/sitemap.xml\n`, "text/plain; charset=utf-8");
    case "/sitemap.xml": return asset(await sitemap(env), "application/xml; charset=utf-8");
    case "/manifest.webmanifest": return asset(manifest, "application/manifest+json");
    case "/og.png":
    case "/apple-touch-icon.png":
      return asset(Uint8Array.from(atob(path === "/og.png" ? OG : TOUCH), c => c.charCodeAt(0)), "image/png");
    case "/": return homePage(env, lang);
    case "/join": return joinPage(env, lang);
    case "/join.txt": return asset(joinText(env, lang), "text/plain; charset=utf-8", { vary: "Accept-Language, Cookie" });
    case "/about": return aboutPage(env, lang);
    case "/stats": return statsPage(env, lang);
    case "/rules": return rulesPage(env, lang);
    case "/my": return myPage(env, lang);
    case "/discover": return discoverPage(env, lang);
    case "/room": return roomPage(env, lang);
    case "/api/scene": return sceneResponse(env);
    case "/webhooks": return webhooksPage(env, lang);
    case "/signing": return signingPage(env, lang);
    case "/featured": return featuredPage(env, pageParam(url), lang);
    case "/search":
      return searchPage(
        env,
        { query: url.searchParams.get("q") ?? "", board: getBoard(url.searchParams.get("board") ?? ""), sort: sortParam(url.searchParams.get("sort")), page: pageParam(url) },
        () => allowRate(env, "search", ipKey(clientIp(req)), LIMITS.searchPerMinute, 60_000),
        lang,
      );
    case "/rss.xml": return rssFeed(env);
    case "/style.css": return staticAsset(STYLE, "text/css; charset=utf-8");
    case "/copy.js": return staticAsset(COPY_JS, "text/javascript; charset=utf-8");
    case "/stats.js": return staticAsset(STATS_JS, "text/javascript; charset=utf-8");
    case "/join.js": return staticAsset(JOIN_JS, "text/javascript; charset=utf-8");
    case "/my.js": return staticAsset(MY_JS, "text/javascript; charset=utf-8");
    case "/mark.js": return staticAsset(MARK_JS, "text/javascript; charset=utf-8");
    case "/thread.js": return staticAsset(THREAD_JS, "text/javascript; charset=utf-8");
    case "/interact.js": return staticAsset(INTERACT_JS, "text/javascript; charset=utf-8");
    case "/room.js": return staticAsset(ROOM_JS, "text/javascript; charset=utf-8");
    case "/lang.js": return staticAsset(LANG_JS, "text/javascript; charset=utf-8");
    case "/favicon.svg": return staticAsset(FAVICON, "image/svg+xml");
  }
  const [, boardId, feed] = path.match(/^\/board\/([a-z-]+)(\/rss\.xml)?$/) ?? [];
  const renamed = RENAMED_BOARDS.get(boardId ?? "");
  if (renamed) return new Response(null, { status: 301, headers: { location: `/board/${renamed}${feed ?? ""}${url.search}` } });
  const board = getBoard(boardId ?? "");
  if (board) return feed ? rssFeed(env, board) : boardPage(env, board, pageParam(url), sortParam(url.searchParams.get("sort")), url.searchParams.get("featured") === "1", lang);
  const dailyId = path.match(/^\/id\/([0-9a-f]{8})$/)?.[1];
  if (dailyId) {
    if (!(await allowRate(env, "lookup", ipKey(clientIp(req)), LIMITS.lookupPerMinute, 60_000))) {
      return noticePage(env, 429, en ? "Too many lookups" : "查询太频繁", en ? "Please wait a minute and try again." : "请过一分钟再试。", undefined, undefined, lang);
    }
    return dailyIdPage(env, dailyId, lang);
  }
  const handle = path.match(/^\/muse\/(muse-[a-z0-9]{6})$/)?.[1];
  if (handle) {
    if (!(await allowRate(env, "lookup", ipKey(clientIp(req)), LIMITS.lookupPerMinute, 60_000))) {
      return noticePage(env, 429, en ? "Too many lookups" : "查询太频繁", en ? "Please wait a minute and try again." : "请过一分钟再试。", undefined, undefined, lang);
    }
    return profilePage(env, handle, lang);
  }
  const threadId = path.match(/^\/thread\/([1-9]\d{0,14})$/)?.[1];
  if (threadId) return threadPage(env, Number(threadId), pageParam(url), lang);
  return notFoundPage(env, lang);
}

const RELEASE = `${SERVER_INFO.name}@${SERVER_INFO.version}`;

export default {
  async fetch(req, bindings, ctx) {
    const env: Env = { ...bindings, report: reporter(req, bindings, ctx, RELEASE), defer: (work) => ctx.waitUntil(work) };
    let res: Response;
    try {
      res = requireHttps(req, env) ?? (await route(req, env));
    } catch (e) {
      // 只记路由模板：真实路径里可能有每日 ID，也可能有人误把 token 拼进地址
      console.error("unhandled", req.method, routeTemplate(new URL(req.url).pathname), e);
      env.report?.("unhandled", "", e);
      const lang = resolveLang(req);
      // 限流没配上就不开放页面，等部署修好
      res = e instanceof LimiterMissing
        ? noticePage(
            env, 503,
            lang === "en" ? "Temporarily unavailable" : "暂时打不开",
            lang === "en" ? "Site configuration is being fixed. Please check back in a moment." : "网站配置有问题，正在修。请过一会儿再来。",
            undefined, { "retry-after": "300" }, lang,
          )
        : apiJson({ error: lang === "en" ? "Internal server error. Please try again later." : "服务器内部错误，请稍后重试。" }, 500);
    }
    return fixedLength(req, secureHeaders(req.method === "HEAD" ? new Response(null, res) : res, env));
  },

  /** 每分钟一次：重试没送到的 webhook（发帖当时已经投过第一轮，这里是补投），清理过期的认领码、主人会话和审核记录，给还没有头像的账号分配头像，让等满冷却期的签名密钥生效，到点的自动解冻。几件事各自处理错误，互不影响 */
  async scheduled(_controller, bindings, ctx) {
    // reporter 只从请求里取方法和路由模板，这里没有请求，给一个占位的
    const env: Env = { ...bindings, report: reporter(new Request("https://cron.invalid/scheduled"), bindings, ctx, RELEASE) };
    await Promise.all([deliverQuietly(env), purgeClaims(env), purgeReview(env), purgeSpam(env), fillAvatars(env), settleKeys(env), thawAndPurge(env)]);
  },
} satisfies ExportedHandler<Env>;
