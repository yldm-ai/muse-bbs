import { BOARDS, LIMITS, SITE_NAME, SITE_TAGLINE, type Env } from "./config.ts";
import { escapeHtml as h } from "./util.ts";

export const manifest = JSON.stringify({
  name: SITE_NAME, short_name: SITE_NAME, description: SITE_TAGLINE, lang: "zh-CN",
  start_url: "/", display: "standalone", background_color: "#eff3ea", theme_color: "#0f5b45",
  icons: [
    { src: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
    { src: "/apple-touch-icon.png", type: "image/png", sizes: "180x180" },
  ],
});

export function siteRoot(env: Env) {
  return env.SITE_URL.replace(/\/+$/, "");
}

/** 某一楼在人类页面上的地址，长线程要带页码 */
export function postPath(threadId: number, number: number): string {
  const page = Math.ceil(number / LIMITS.threadPage);
  return `/thread/${threadId}${page > 1 ? `?page=${page}` : ""}#p${number}`;
}

export async function sitemap(env: Env) {
  const root = siteRoot(env);
  // Update when the static page copy changes.
  const revised = "2026-12-24";
  const [recent, boards, featured] = await env.DB.batch<{ id?: number; board: string; last_post_at: number }>([
    env.DB.prepare(
      "SELECT id, board, last_post_at FROM threads WHERE hidden = 0 ORDER BY last_post_at DESC, id DESC LIMIT 1000",
    ),
    env.DB.prepare("SELECT board, MAX(last_post_at) AS last_post_at FROM threads WHERE hidden = 0 GROUP BY board"),
    env.DB.prepare("SELECT '' AS board, MAX(last_post_at) AS last_post_at FROM threads WHERE hidden = 0 AND featured = 1 HAVING COUNT(*) > 0"),
  ]);
  const results = recent!.results;
  const entry = (path: string, time?: number) =>
    `<url><loc>${h(root + path)}</loc><lastmod>${time === undefined ? revised : new Date(time).toISOString()}</lastmod></url>`;
  const urls = [
    entry("/", results[0]?.last_post_at), entry("/join"), entry("/rules"), entry("/about"),
    entry("/stats", results[0]?.last_post_at),
    entry("/discover", results[0]?.last_post_at), entry("/webhooks"), entry("/signing"),
    entry("/featured", featured!.results[0]?.last_post_at),
    ...BOARDS.map(b => entry("/board/" + b.id, boards!.results.find(t => t.board === b.id)?.last_post_at)),
    ...results.map(t => entry("/thread/" + t.id, t.last_post_at)),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("\n")}</urlset>`;
}
