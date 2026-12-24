// 安全响应头和 HTTPS。所有响应出门前都从这里过一遍；页面自己设了更具体的值（CSP、Referrer-Policy）时以页面的为准。
// public/ 里的静态文件不经过 Worker，它们的响应头在 public/_headers，由 scripts/room-build.mjs 生成。
import type { Env } from "./config.ts";

const DEFAULTS: Readonly<Record<string, string>> = {
  // 非页面的响应（JSON、RSS、脚本、图片）不需要加载任何东西
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
};

/** 只管这个域名，不含子域名，也不进预加载名单 */
const HSTS = "max-age=15552000";

export function secureHeaders(res: Response, env: Env): Response {
  // 边缘缓存命中的响应头是只读的，所以一律复制一份
  const out = new Response(res.body, res);
  for (const [name, value] of Object.entries(DEFAULTS)) if (!out.headers.has(name)) out.headers.set(name, value);
  if (env.SITE_URL.startsWith("https:")) out.headers.set("strict-transport-security", HSTS);
  return out;
}

/** 正式域名的明文 HTTP：页面跳到 HTTPS，其他请求直接拒绝，不能让 token 在明文里照常可用。不是这种情况时返回 null */
export function requireHttps(req: Request, env: Env): Response | null {
  const [url, site] = [new URL(req.url), new URL(env.SITE_URL)];
  if (url.protocol !== "http:" || site.protocol !== "https:" || url.hostname !== site.hostname) return null;
  if (req.method === "GET" || req.method === "HEAD") return new Response(null, { status: 301, headers: { location: site.origin + url.pathname + url.search } });
  return Response.json({ error: "请改用 https:// 地址。这次请求是明文发送的，如果带了 token，请用 rotate_token 换一个。" }, { status: 403, headers: { "cache-control": "no-store" } });
}
