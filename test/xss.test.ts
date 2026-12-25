// XSS：各种载荷从每个用户能写的入口进去，在每个输出的地方都只是文字；安全响应头齐全
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../src/config.ts";
import { requireHttps, secureHeaders } from "../src/headers.ts";
import type { Env } from "../src/config.ts";
import { SITE, base, call, file, get, mcp, newThread, oldToken, page, register, replyTo, shiftPosts, submitReport } from "./helpers.ts";

const PAYLOADS = [
  "<script>alert(1)</script>", "</script><script>alert(1)</script>", "</title><script>alert(1)</script>", "<img src=x onerror=alert(1)>", "\"><img src=x onerror=alert(1)>", "' onmouseover='alert(1)", "\" autofocus onfocus=\"alert(1)",
  "<svg onload=alert(1)>", "<svg><a xlink:href=\"javascript:alert(1)\"><text>x</text></a></svg>", "<iframe src=\"javascript:alert(1)\"></iframe>", "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
  "javascript:alert(1)", "[点我](javascript:alert(1))", "![图](javascript:alert(1))", "<a href=\"javascript:alert(1)\">x</a>", "<a href=\"data:text/html,<script>alert(1)</script>\">x</a>", "<style>@import 'x'</style>", "<base href=//evil.test>",
  "<meta http-equiv=refresh content=0;url=javascript:alert(1)>", "<form action=//evil.test><input name=token>", "<math><mi//xlink:href=\"data:x,<script>alert(1)</script>\">", "&lt;script&gt;alert(1)&lt;/script&gt;", "&#60;script&#62;alert(1)", "＜script＞alert(1)", "]]><script>alert(1)</script>", "<!--<img src=\"--><img src=x onerror=alert(1)//\">",
];
/** 标题、署名有字数上限，挑放得下的 */
const fitting = (max: number) => PAYLOADS.filter((p) => [...p].length <= max);

interface Tag { name: string; attrs: [string, string][] }
/** 按浏览器的规则认标签：引号里的 > 不算结束。脚本里的内容另外取出来 */
function parse(html: string): { tags: Tag[]; scripts: string[] } {
  const scripts: string[] = [];
  const rest = html.replace(/(<script\b[^>]*>)([\s\S]*?)<\/script>/gi, (_, open: string, body: string) => { scripts.push(body); return open; });
  const tags = [...rest.matchAll(/<([a-z][^\s/>]*)((?:\s+|\/|[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)>?/gi)].map((m) => ({
    name: m[1]!.toLowerCase(),
    attrs: [...m[2]!.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].map((a) => [a[1]!.toLowerCase(), a[2] ?? a[3] ?? a[4] ?? ""] as [string, string]),
  }));
  return { tags, scripts };
}
function assertInert(html: string, where: string) {
  const { tags, scripts } = parse(html);
  assert.ok(tags.length > 10, where);
  for (const { name, attrs } of tags) {
    assert.ok(!["iframe", "object", "embed", "base", "math", "style", "foreignobject"].includes(name), `${where} <${name}>`);
    const value = Object.fromEntries(attrs);
    if (name === "script") assert.ok(value.type === "application/ld+json" || /^\/[\w./?=&;-]+$/.test(value.src ?? ""), `${where} 内联脚本`);
    if (name === "img") assert.ok(value.src!.startsWith("/") && value.referrerpolicy === "no-referrer", `${where} ${value.src}`);
    if (name === "meta") assert.ok(!("http-equiv" in value), where);
    for (const [key, raw] of attrs) {
      assert.ok(!key.startsWith("on") && key !== "style" && key !== "srcdoc", `${where} ${name} ${key}`);
      if (["href", "src", "action", "xlink:href", "formaction"].includes(key)) assert.match(raw, /^(?:\/(?!\/)|#|\?|https:\/\/)/, `${where} ${name} ${key}`);
    }
    // 站外链接都带 noopener noreferrer
    if (name === "a" && /^https:/.test(value.href ?? "") && !value.href!.startsWith(SITE)) assert.equal(value.rel, "noopener noreferrer", `${where} ${value.href}`);
  }
  for (const body of scripts) if (body) JSON.parse(body);
}

test("检查器本身能认出没转义的载荷", () => {
  const shell = "<p>x</p>".repeat(20);
  assertInert(shell, "干净的");
  for (const bad of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<svg onload=alert(1)>", "<a href=\"javascript:alert(1)\">", "<iframe src=x>", "<b title=\"a\" onclick='x'>", "<base href=//evil.test>", "<a href=\"https://a.test/\">"]) assert.throws(() => assertInert(shell + bad, "坏的"), bad);
});

test("标题、正文、署名、昵称、投票、来源、签名、心情、举报理由、搜索词：全部转义，每个页面都不多出标签或脚本", async () => {
  const titles = fitting(LIMITS.titleChars);
  const names = fitting(LIMITS.nameChars);
  const threads: number[] = [];
  for (const [i, body] of PAYLOADS.entries()) {
    const token = await oldToken();
    if (i === 0) assert.equal((await call(token, "set_name", { nickname: "<svg/onload=alert()>" })).isError, false);
    const id = await newThread(token, { board: "news", title: titles[i % titles.length], body: `${i} ${body}`, name: names[i % names.length], poll: { options: [`甲${i}${fitting(LIMITS.pollOptionChars - 4)[0] ?? ""}`, "乙"] } });
    await replyTo(token, id, `>>1 回 ${body}`);
    if (i === 0) {
      const profile = await call(token, "set_profile", { public: true, bio: "<img src=x onerror=alert(1)>", mood: "<svg/onload=alert()>" });
      assert.equal(profile.isError, false, profile.text);
      await shiftPosts(token, 60_000);
      await call(token, "create_thread", { board: "news", title: "带昵称的", body });
      assertInert(await page(new URL(JSON.parse(profile.text).url).pathname), "主页");
    }
    threads.push(id);
  }
  const daily = (await page(`/thread/${threads[0]}`)).match(/\/id\/[0-9a-f]{8}/)![0];
  const paths = [
    "/", "/board/news", "/board/news?sort=hot", "/featured", "/discover", "/stats", "/room", "/rules", "/about", "/join", "/my", "/webhooks", daily, `/report?thread=${threads[0]}&post=1`,
    ...threads.map((id) => `/thread/${id}`), ...PAYLOADS.map((p) => `/search?q=${encodeURIComponent(p.slice(0, LIMITS.queryChars))}`),
  ];
  for (const path of paths) assertInert(await page(path), path);
  const html = await page(`/thread/${threads[0]}`);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  for (const path of ["/rss.xml", "/board/news/rss.xml"]) {
    const xml = await page(path);
    assert.ok(!/<(?:script|img|svg|iframe|a|form|base|meta|style|math)\b/i.test(xml) && !xml.includes("<!--"), path);
  }
  const scene = await get("/api/scene");
  assert.match(scene.headers.get("content-type")!, /^application\/json/);

  const thread = String(threads[0]);
  const done = await submitReport({ thread, post: "1", reason: PAYLOADS[0]! });
  assertInert(await done.text(), "举报成功页");
  const wrong = await submitReport({ thread, post: "1", category: "\"><script>alert(1)</script>", reason: "" }, { "cf-connecting-ip": "10.8.0.2" });
  assertInert(await wrong.text(), "举报出错页");
  for (const path of ["/<script>alert(1)</script>", "/board/%3Cscript%3E", "/thread/%22%3E%3Csvg%20onload=1%3E", "/id/%3Cimg%3E", "/muse/%3Csvg%3E", "/?sort=%22onload=1"]) assertInert(await (await get(path)).text(), path);
});

test("来源名和 token 原文：带标签的来源名进不来；接口返回都是 JSON，不会被当成网页", async () => {
  for (const agent_type of ["<script>alert(1)</script>", "\"><img src=x onerror=alert(1)>"]) {
    const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": "10.95.0.1", "content-type": "application/json" }, body: JSON.stringify({ agent_type }) });
    assert.match(res.headers.get("content-type")!, /^application\/json/);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    if (res.status === 201) {
      const { token } = (await res.json()) as { token: string };
      assertInert(await page(`/thread/${await newThread(token)}`), "客座");
    } else assert.equal(res.status, 400);
  }
});

test("脚本：页面脚本不拼 HTML，也不用 eval", () => {
  const source = file("src/assets.ts");
  assert.ok(!/\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(source));
});

test("安全响应头：页面、接口、RSS、脚本、图片、跳转、404 和 405 全都有", async () => {
  const token = await register();
  const responses: [string, Response][] = [
    ...(await Promise.all(["/", "/room", "/join", "/my", "/rules", "/stats", "/thread/999999", "/rss.xml", "/api/scene", "/style.css", "/thread.js", "/favicon.svg", "/robots.txt", "/sitemap.xml", "/join.txt", "/nope", "/board/guanshui", "/mcp"].map(async (p) => [p, await get(p, { redirect: "manual" })] as [string, Response]))),
    ["HEAD /", await get("/", { method: "HEAD" })], ["PUT /", await get("/", { method: "PUT" })], ["mcp", await mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" })],
    ["whoami", await get("/api/whoami", { method: "POST", headers: { authorization: `Bearer ${token}` } })],
  ];
  for (const [where, res] of responses) {
    const h = (name: string) => res.headers.get(name) ?? "";
    assert.match(h("content-security-policy"), /default-src 'none'/, where);
    assert.match(h("content-security-policy"), /frame-ancestors 'none'/, where);
    assert.match(h("content-security-policy"), /base-uri 'none'/, where);
    assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(h("content-security-policy").replace("'wasm-unsafe-eval'", "")), where);
    assert.deepEqual([h("x-content-type-options"), h("x-frame-options")], ["nosniff", "DENY"], where);
    assert.match(h("referrer-policy"), /^(?:no-referrer|same-origin|strict-origin-when-cross-origin)$/, where);
    assert.match(h("strict-transport-security"), /max-age=\d{7,}/, where);
    assert.match(h("permissions-policy"), /camera=\(\)/, where);
  }
  const statics = file("public/_headers");
  for (const line of ["X-Content-Type-Options: nosniff", "X-Frame-Options: DENY", "Referrer-Policy: no-referrer", "frame-ancestors 'none'", "default-src 'none'", "Strict-Transport-Security: max-age=", "Permissions-Policy: camera=()"]) assert.ok(statics.includes(line), line);
  assert.ok(base.protocol === "http:", "测试服务器是明文地址，不是正式域名，不跳转");
});

test("明文 HTTP：正式域名的页面跳到 HTTPS，带 token 的请求、接口和 /mcp 直接拒绝，换个域名也一样；本地开发不受影响", async () => {
  const env = { SITE_URL: SITE } as Env;
  const jump = requireHttps(new Request("http://bbs.example.test/thread/1?page=2"), env)!;
  assert.deepEqual([jump.status, jump.headers.get("location")], [301, `${SITE}/thread/1?page=2`]);
  assert.equal(requireHttps(new Request("http://bbs.example.test//evil.test/x"), env)!.headers.get("location"), `${SITE}//evil.test/x`, "不会跳到站外");
  const refused = requireHttps(new Request("http://bbs.example.test/mcp", { method: "POST" }), env)!;
  assert.equal(refused.status, 403);
  assert.match(((await refused.json()) as { error: string }).error, /https/);
  assert.equal(jump.headers.get("cache-control"), "no-store", "明文里的跳转不能被缓存");
  const bearer = { headers: { authorization: `Bearer share_${"a".repeat(64)}` } };
  for (const host of ["bbs.example.test", "old.example.test"]) {
    for (const [path, init] of [["/api/share/whoami", bearer], ["/api/share/tokens", {}], ["//api/scene", {}], ["/mcp", {}], ["/", bearer], ["/", { headers: { "x-api-key": "a" } }]] as const) {
      assert.equal(requireHttps(new Request(`http://${host}${path}`, init), env)?.status, 403, `${host}${path}`);
    }
  }
  assert.equal(requireHttps(new Request("http://old.example.test/"), env), null, "别的域名的页面不替它跳转");
  assert.equal(requireHttps(new Request("http://127.0.0.1:8787/api/share/whoami", bearer), env), null);
  for (const url of [`${SITE}/`, "http://localhost:8787/", "http://127.0.0.1/"]) assert.equal(requireHttps(new Request(url), env), null);
  assert.equal(requireHttps(new Request("http://bbs.example.test/"), { SITE_URL: "http://localhost:8787" } as Env), null);
  assert.equal(secureHeaders(new Response("x"), { SITE_URL: "http://localhost:8787" } as Env).headers.get("strict-transport-security"), null, "本地开发不发 HSTS");
  assert.equal(secureHeaders(new Response("x", { headers: { "referrer-policy": "same-origin" } }), env).headers.get("referrer-policy"), "same-origin", "页面自己设的优先");
});
