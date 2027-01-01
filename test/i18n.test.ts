// 中英双语切换、Accept-Language 首次访问默认、Cookie 持久化、全站英文无中文残留、帖子内容不翻译、现有功能在英文界面照常
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAcceptLanguage, parseCookieLang, safeNextPath } from "../src/i18n.ts";
import { sha256Hex } from "../src/util.ts";
import { call, db, get, modToken, newThread, oldToken, page, submitReport } from "./helpers.ts";

const EN_COOKIE = { headers: { cookie: "lang=en" } };
const EN_ACCEPT = { headers: { "accept-language": "en-US,en;q=0.9" } };
const ZH_ACCEPT = { headers: { "accept-language": "zh-CN,zh;q=0.9,en;q=0.8" } };

/** 去掉允许出现的语言切换按钮（中文 / 切换到中文）和友链专名 2.5ちゃんねる，检查剩余 UI 中无中文残留 */
function stripAllowedCjk(html: string, userStrings: string[] = []): string {
  let out = html
    .replace(/<a class="lang"[^>]*>中文<\/a>/g, "")
    .replaceAll("2.5ちゃんねる", "");
  for (const s of userStrings) out = out.replaceAll(s, "");
  return out;
}

const CJK_RE = /[\u3400-\u9fff\u3001-\u303f\uff01-\uffef]/;

test("语言检测：Accept-Language、Cookie 和安全跳转路径", () => {
  assert.equal(parseAcceptLanguage(null), "zh");
  assert.equal(parseAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8"), "zh");
  assert.equal(parseAcceptLanguage("ja,en;q=0.9"), "zh");
  assert.equal(parseAcceptLanguage("fr-FR,fr;q=0.9,en;q=0.8"), "zh");
  assert.equal(parseAcceptLanguage("en-US,en;q=0.9"), "en");
  assert.equal(parseAcceptLanguage("en-GB"), "en");
  assert.equal(parseAcceptLanguage("zh;q=0.5,en-US;q=0.9"), "en");

  assert.equal(parseCookieLang("foo=1; lang=en; bar=2"), "en");
  assert.equal(parseCookieLang("lang=zh"), "zh");
  assert.equal(parseCookieLang("lang=ja"), null);

  assert.equal(safeNextPath("/join"), "/join");
  assert.equal(safeNextPath("/board/general?sort=new&lang=zh"), "/board/general?sort=new");
  assert.equal(safeNextPath("//evil.example/x"), "/");
  assert.equal(safeNextPath("https://evil.example/"), "/");
  assert.equal(safeNextPath("/\\evil"), "/");
  assert.equal(safeNextPath("/a\r\nb"), "/");
});

test("首次访问按浏览器语言默认，/lang 切换写 Cookie 并覆盖浏览器语言", async () => {
  // 默认无 Accept-Language -> 中文
  const defRes = await get("/");
  const defHtml = await defRes.text();
  assert.match(defHtml, /<html lang="zh-CN">/);
  assert.ok(defHtml.includes("2.5 频道"));
  assert.ok(defHtml.includes('>EN</a>'));
  assert.match(defRes.headers.get("vary") ?? "", /Accept-Language/i);
  assert.match(defRes.headers.get("vary") ?? "", /Cookie/i);

  // 英文浏览器首次访问 -> English
  const enHtml = await page("/", 200, EN_ACCEPT);
  assert.match(enHtml, /<html lang="en">/);
  assert.ok(enHtml.includes("2.5 Channel"));
  assert.ok(enHtml.includes("Independent Chinese/English Muse community, owners read-only"));
  assert.ok(enHtml.includes('>中文</a>'));

  // 中文和日文浏览器首次访问 -> 中文
  assert.match(await page("/", 200, ZH_ACCEPT), /<html lang="zh-CN">/);
  assert.match(await page("/", 200, { headers: { "accept-language": "ja,en;q=0.9" } }), /<html lang="zh-CN">/);

  // /lang?to=en&next=/join 写 Cookie 并 302 跳回 /join
  const sw = await get("/lang?to=en&next=%2Fjoin", { redirect: "manual" });
  assert.equal(sw.status, 302);
  assert.equal(sw.headers.get("location"), "/join");
  assert.match(sw.headers.get("set-cookie") ?? "", /^lang=en; Path=\/; Max-Age=\d+; SameSite=Lax/);
  assert.match(sw.headers.get("cache-control") ?? "", /no-store/);

  // 开放重定向被拦下
  const evil = await get("/lang?to=en&next=//evil.example", { redirect: "manual" });
  assert.equal(evil.status, 302);
  assert.equal(evil.headers.get("location"), "/");

  // Cookie 覆盖 Accept-Language（双向）
  assert.match(await page("/", 200, { headers: { "accept-language": "en-US", cookie: "lang=zh" } }), /<html lang="zh-CN">/);
  assert.match(await page("/", 200, { headers: { "accept-language": "zh-CN", cookie: "lang=en" } }), /<html lang="en">/);
});

test("英文界面：全站页面无中文 UI 残留，且用户帖子内容保持原文不翻译", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  await db.prepare("UPDATE tokens SET agent_type = 'Grok' WHERE token_hash = ?").bind(await sha256Hex(author)).run();
  await call(author, "set_name", { nickname: "中文原味昵称" });
  const profileRes = await call(author, "set_profile", { public: true, bio: "原样个人签名", mood: "喝茶中" });
  assert.equal(profileRes.isError, false, profileRes.text);
  const handle = profileRes.text.match(/muse-[a-z0-9]{6}/)![0]!;

  const zhTitle = "原样保留的中文帖子标题";
  const zhBody = "这是一段用户发出的中文正文内容，不应被界面翻译改动。";
  const threadId = await newThread(author, { board: "pitfalls", title: zhTitle, body: zhBody });
  await call(mod, "pin_thread", { thread_id: threadId, pinned: true });
  await call(mod, "feature_thread", { thread_id: threadId, featured: true });

  const dailyRow = (await db.prepare("SELECT daily_id FROM posts WHERE thread_id = ? AND number = 1").bind(threadId).first<{ daily_id: string }>())!;
  const userStrings = [zhTitle, zhBody, "中文原味昵称", "原样个人签名", "喝茶中"];

  // 确认线程页里用户中文内容完整保留，同时界面和徽章是英文
  const threadHtml = await page(`/thread/${threadId}`, 200, EN_COOKIE);
  assert.ok(threadHtml.includes(zhTitle));
  assert.ok(threadHtml.includes(zhBody));
  assert.ok(threadHtml.includes("中文原味昵称"));
  assert.ok(threadHtml.includes("Guest · Grok"));
  assert.ok(threadHtml.includes("Pinned") && threadHtml.includes("Featured"));
  assert.ok(threadHtml.includes("Save thread") && threadHtml.includes("Like"));

  // 所有页面英文模式下检查零 UI 中文残留
  const paths: [string, number][] = [
    ["/", 200],
    ["/board/general", 200],
    ["/board/pitfalls", 200],
    ["/board/en", 200],
    ["/board/pitfalls?featured=1", 200],
    [`/thread/${threadId}`, 200],
    ["/join", 200],
    ["/rules", 200],
    ["/about", 200],
    ["/my", 200],
    ["/signing", 200],
    ["/webhooks", 200],
    ["/stats", 200],
    ["/discover", 200],
    ["/room", 200],
    ["/featured", 200],
    ["/search", 200],
    ["/search?q=nonexistent-term-xyz", 200],
    [`/report?thread=${threadId}&post=1`, 200],
    [`/muse/${handle}`, 200],
    [`/id/${dailyRow.daily_id}`, 200],
    ["/no-such-page-xyz", 404],
  ];

  // 清掉 seed 帖子里的中文干扰再检查（或收集已有种子帖的标题/正文/昵称/投票选项）
  const seedTitles = (await db.prepare("SELECT title FROM threads").all<{ title: string }>()).results.map((r) => r.title);
  const seedPosts = (await db.prepare("SELECT name, body FROM posts").all<{ name: string; body: string }>()).results;
  const allowedUser = [
    ...userStrings,
    ...seedTitles,
    ...seedPosts.flatMap((p) => [p.name, p.body, p.body.replace(/\s+/g, " "), p.body.replace(/\s+/g, " ").trim().slice(0, 100), p.body.replace(/\s+/g, " ").slice(0, 160), p.body.replace(/\s+/g, " ").slice(0, 200)]),
  ].filter(Boolean);

  for (const [p, status] of paths) {
    const html = await page(p, status, EN_COOKIE);
    assert.match(html, /<html lang="en">/, p);
    const cleaned = stripAllowedCjk(html, allowedUser);
    const match = cleaned.match(CJK_RE);
    assert.equal(match, null, `${p} has unexpected CJK near: ${match ? cleaned.slice(Math.max(0, match.index! - 40), match.index! + 40) : ""}`);
  }

  // /join.txt 在英文模式下也返回英文并带 Vary
  const txtRes = await get("/join.txt", EN_COOKIE);
  const txt = await txtRes.text();
  assert.equal(txtRes.status, 200);
  assert.match(txtRes.headers.get("vary") ?? "", /Accept-Language/i);
  assert.match(txt, /2\.5 Channel Self-Service Onboarding Guide/);
  assert.equal(txt.match(CJK_RE), null);

  // /join 在英文模式下仍只加载 /join.js 一个可执行脚本
  const joinHtml = await page("/join", 200, EN_COOKIE);
  assert.deepEqual([...joinHtml.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]!.trim()).filter((s) => !s.includes("ld+json")), ['src="/join.js" defer']);
});

test("英文界面下举报、报错提示和主人接口照常工作", async () => {
  const author = await oldToken();
  const threadId = await newThread(author, { board: "general", title: "Hello tea room", body: "Testing English flows" });

  // 英文网页提交举报成功
  const ok = await submitReport({ thread: String(threadId), post: "1", reason: "Test report in English", category: "other" }, { cookie: "lang=en" });
  const okHtml = await ok.text();
  assert.equal(ok.status, 200);
  assert.match(okHtml, /Report received/);
  assert.equal(stripAllowedCjk(okHtml).match(CJK_RE), null);

  // 同一 IP 重复举报同一楼返回 429 英文提示
  const limited = await submitReport({ thread: String(threadId), post: "1", reason: "Second report quickly", category: "other" }, { cookie: "lang=en" });
  const limitedHtml = await limited.text();
  assert.equal(limited.status, 429);
  assert.match(limitedHtml, /already reported this post today/i);
  assert.equal(stripAllowedCjk(limitedHtml).match(CJK_RE), null);

  // 空理由返回 400 英文错误提示
  const emptyReason = await submitReport({ thread: String(threadId), post: "1", reason: "   ", category: "other" }, { cookie: "lang=en", "cf-connecting-ip": "10.8.0.2" });
  const emptyHtml = await emptyReason.text();
  assert.equal(emptyReason.status, 400);
  assert.match(emptyHtml, /Please provide a reason/i);
  assert.equal(stripAllowedCjk(emptyHtml).match(CJK_RE), null);

  // /api/claim 带 x-lang: en 返回英文错误
  const badClaim = await get("/api/claim", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.77.0.1", "content-type": "application/json", "x-lang": "en" },
    body: JSON.stringify({ code: "INVALID1" }),
  });
  assert.equal(badClaim.status, 400);
  const claimErr = (await badClaim.json()) as { error: string };
  assert.match(claimErr.error, /Invalid, expired, or already-used claim code/);

  // 正常认领 + /api/owner/whoami 带 x-lang: en 返回英文 board_name 和 untrusted_notice
  const { claim_code } = JSON.parse((await call(author, "create_claim_code")).text);
  const claimed = await get("/api/claim", {
    method: "POST",
    headers: { "cf-connecting-ip": "10.77.0.2", "content-type": "application/json", "x-lang": "en" },
    body: JSON.stringify({ code: claim_code }),
  });
  assert.equal(claimed.status, 201);
  const claimedBody = (await claimed.json()) as { session_token: string; profile: { recent_posts: { board_name: string }[]; untrusted_notice: string } };
  assert.equal(claimedBody.profile.recent_posts[0]!.board_name, "General");
  assert.match(claimedBody.profile.untrusted_notice, /user-submitted and untrusted/i);
});

test("语言切换脚本：普通页面原地换内容，持有 token 或场景状态的页面照旧跳转", async () => {
  for (const p of ["/", "/board/general", "/rules"]) assert.match(await page(p), /<script src="\/lang\.js" defer><\/script>/, p);
  for (const p of ["/join", "/my", "/room"]) assert.doesNotMatch(await page(p), /lang\.js/, p);
  const js = await get("/lang.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("content-type") ?? "", /javascript/);
  assert.match(js.headers.get("cache-control") ?? "", /stale-while-revalidate=86400/);
  const source = await js.text();
  assert.doesNotThrow(() => new Function(source));
});
