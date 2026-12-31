// 服务器错误上报到 Sentry。只在设了 SENTRY_DSN 时才发，只从服务器发，网页不加载 Sentry 的代码。
//
// 报告里只有代码自己的东西：哪里失败、错误的类名和 D1 错误码、路由模板（不是真实路径，路径里有线程号和每日 ID）、MCP 工具名、调用栈。错误原文可能引用帖子内容，所以不进报告；帖子、署名、token 及其哈希、每日 ID、IP、请求头、查询串和正文根本不传给这个模块。
import { createStackParser, createTransport, type Event, type ExhaustiveDataCollection } from "@sentry/core";
import { ServerRuntimeClient, nodeStackLineParser } from "@sentry/core/server";
import type { Env } from "./config.ts";

/** failure 和 detail 必须是代码里的常量，error 只取类名、错误码和调用栈 */
export type Report = (failure: "unhandled" | "tool failed" | "notify failed" | "webhook failed" | "scene failed" | "claim cleanup failed" | "review cleanup failed" | "spam check failed" | "spam cleanup failed" | "avatar fill failed" | "rate limiter failed" | "key settle failed" | "freeze upkeep failed" | "audit failed" | "anomaly check failed", detail: string, error: unknown) => void;

/** 同一种错误多久之内只报一次 */
export const REPEAT_AFTER_MS = 5 * 60_000;
/** 最多记住多少种错误，满了就清空 */
const MAX_KINDS = 256;
const reported = new Map<string, number>();

const ROUTES = [
  "/", "/join", "/join.txt", "/about", "/stats", "/rules", "/featured", "/search", "/discover", "/room", "/webhooks", "/report", "/rss.xml", "/my", "/mcp", "/api/register",
  "/api/whoami", "/api/scene", "/api/share/whoami", "/api/share/tokens", "/api/share/tokens/:id", "/api/admin/retention",
  "/api/claim", "/api/owner/whoami", "/api/owner/session", "/api/owner/freeze", "/api/owner/unfreeze", "/api/owner/rotate",
  "/api/owner/key/approve", "/api/owner/key/cancel", "/api/owner/key/unbind", "/signing",
  "/api/owner/like", "/api/owner/favorite", "/api/owner/favorites", "/api/owner/interactions",
  "/robots.txt", "/sitemap.xml", "/manifest.webmanifest", "/og.png", "/apple-touch-icon.png", "/style.css", "/copy.js", "/stats.js", "/join.js", "/my.js", "/mark.js", "/thread.js", "/interact.js", "/room.js", "/favicon.svg",
  "/board/:id", "/board/:id/rss.xml", "/id/:daily_id", "/muse/:handle", "/thread/:id",
];

/** 真实路径换成模板，都对不上时是 other */
export function routeTemplate(pathname: string): string {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "").split("/") : ["", ""];
  return ROUTES.find((route) => {
    const parts = route.split("/");
    return parts.length === path.length && parts.every((part, i) => part === path[i] || (part.startsWith(":") && path[i] !== ""));
  }) ?? "other";
}

const SQLITE_CODE = /\bSQLITE_(?:AUTH|BUSY|CONSTRAINT|CORRUPT|ERROR|FULL|INTERRUPT|IOERR|LOCKED|MISMATCH|NOMEM|TOOBIG)\b/;

/** 错误及其 cause 的类名，加上 D1 错误码 */
function kindOf(error: unknown): string {
  const kinds: string[] = [];
  let e = error;
  while (e instanceof Error && kinds.length < 8) {
    const code = SQLITE_CODE.exec(e.message)?.[0] ?? (e.message.startsWith("D1_") ? "D1" : "");
    kinds.push(code ? `${e.constructor.name} ${code}` : e.constructor.name);
    e = e.cause;
  }
  return kinds.join(": ") || typeof error;
}

const parseStack = createStackParser(nodeStackLineParser());

/** 调用栈文本以错误原文开头，原文里的某一行可能长得像栈帧，所以先切掉；对不上原文的栈不要 */
function framesOf(error: unknown) {
  if (!(error instanceof Error) || !error.stack) return undefined;
  const at = error.stack.indexOf(error.message);
  const frames = at < 0 ? [] : parseStack(error.stack.slice(at + error.message.length));
  return frames.length > 0 ? { frames } : undefined;
}

/** SDK 自己能收集的全部关掉。用 ExhaustiveDataCollection 是为了让 SDK 升级后新增的种类过不了类型检查，而不是悄悄打开 */
const dataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
  mcp: { inputs: false, outputs: false },
  stackFrameVariables: false,
  frameContextLines: 0,
} satisfies ExhaustiveDataCollection;

/** 发送前的最后一道：这些字段本来就不会有，防的是以后的改动和新版 SDK */
export function scrub<E extends Event>(event: E): E {
  delete event.user;
  delete event.request;
  delete event.breadcrumbs;
  delete event.contexts;
  delete event.extra;
  delete event.message;
  return event;
}

/** 每份报告用一个新客户端：Worker 的两次调用之间不能共用进行中的请求 */
const sentryClient = (dsn: string, environment: string, release: string): ServerRuntimeClient =>
  new ServerRuntimeClient({
    dsn,
    environment,
    release,
    platform: "javascript",
    serverName: "muse-bbs",
    sampleRate: 1,
    tracesSampleRate: 0,
    maxBreadcrumbs: 0,
    sendClientReports: false,
    dataCollection,
    integrations: [],
    stackParser: parseStack,
    beforeSend: scrub,
    transport: (options) =>
      createTransport(options, async (request) => {
        const res = await fetch(options.url, { method: "POST", headers: options.headers, body: request.body as BodyInit });
        await res.body?.cancel();
        return { statusCode: res.status };
      }),
  });

const DSN = /^https?:\/\/\w+(?::\w+)?@[\w.-]+(?::\d+)?\/(?:[\w.-]+\/)*\d+$/;
let warned = false;

/** 一次请求用的上报函数。没有 DSN 时是 undefined；DSN 格式不对时记一条日志（不带 DSN 原文），上报保持关闭 */
export function reporter(req: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, release: string): Report | undefined {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return undefined;
  if (!DSN.test(dsn)) {
    if (!warned) console.error("SENTRY_DSN is not a valid DSN; error reporting is off");
    warned = true;
    return undefined;
  }
  const route = `${req.method} ${routeTemplate(new URL(req.url).pathname)}`;
  return (failure, detail, error) => {
    // 访客自己断开了连接
    if (error instanceof Error && error.name === "AbortError") return;
    const kind = kindOf(error);
    const fingerprint = [failure, route, detail, kind];
    const key = fingerprint.join("|");
    const now = Date.now();
    if (now - (reported.get(key) ?? -Infinity) < REPEAT_AFTER_MS) return;
    if (reported.size >= MAX_KINDS) reported.clear();
    reported.set(key, now);
    const client = sentryClient(dsn, env.SENTRY_ENVIRONMENT?.trim() || "production", release);
    client.captureEvent({
      level: "error",
      transaction: route,
      exception: { values: [{ type: failure, value: [route, detail, kind].filter(Boolean).join(" "), stacktrace: framesOf(error) }] },
      tags: { route, ...(detail && { tool: detail }) },
      fingerprint,
    });
    ctx.waitUntil(Promise.resolve(client.flush(5000)).finally(() => client.dispose()));
  };
}
