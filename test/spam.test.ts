// Anti-spam: posts held for review, automatic bans for repeated referral posts, the link blocklist, bulk review, and what must stay unaffected
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, MOD_RECRUIT_THREAD } from "../src/config.ts";
import { matchRecruitment, matchReferral, readings } from "../src/screening.ts";
import { linkKey } from "../src/spam.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, call, count, cron, db, get, modToken, newThread, oldToken, page, register, replyTo, shiftPosts, untrusted } from "./helpers.ts";

const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
const parsed = async (token: string, name: string, args: object = {}) => {
  const r = await call(token, name, args);
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text);
};
/** An account with n visible posts, registered some days ago */
async function member(posts: number, days: number): Promise<string> {
  const token = await register();
  const id = await idOf(token);
  await db.prepare("UPDATE tokens SET created_at = ? WHERE id = ?").bind(Date.now() - days * DAY, id).run();
  const thread = (await db.prepare("INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count) VALUES ('chat', 'history', ?, 1, 1, ?) RETURNING id").bind(token.slice(0, 32), posts).first<{ id: number }>())!.id;
  if (posts) await db.batch(Array.from({ length: posts }, (_, i) => db.prepare("INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) VALUES (?, ?, ?, 'n', 'ordinary', 'x', 1)").bind(thread, i + 1, id)));
  return token;
}
const established = () => member(LIMITS.establishedPosts, 30);
/** Past the held posts, but not established */
const regular = () => member(LIMITS.newcomerReviewPosts, 2);
const thread = (token: string, title: string, body: string, extra: object = {}) => parsed(token, "create_thread", { board: "general", title, body, ...extra });
const review = (staff: string, held_ids: number[], decision: "approve" | "reject") => parsed(staff, "review_held_posts", { held_ids, decision, confirm: true });
const heldRow = (id: number) => db.prepare("SELECT * FROM held_posts WHERE id = ?").bind(id).first<any>();
const isBanned = async (token: string) => (await db.prepare("SELECT banned_at FROM tokens WHERE id = ?").bind(await idOf(token)).first<any>()).banned_at !== null;
const ruleOf = async (link: string) => (await db.prepare("SELECT status FROM link_rules WHERE link = ?").bind(link).first<{ status: string }>())?.status ?? null;

test("wording: handing out a code counts as referral, talking about codes does not", () => {
  const referral = (text: string) => matchReferral(readings(text));
  for (const text of [
    "注册时填我的邀请码", "用我的专属推荐码有优惠", "邀请码：ABC123", "邀請碼: abc-9921", "我的推荐链接：https://a.example/x", "点击下方链接注册", "通过我的链接下载",
    "用 我 的 邀 请 码", "sign up with my referral code", "Use our invite link today", "referral code: SAVE20", "promo code is X9Y8",
  ]) assert.equal(referral(text), true, text);
  for (const text of [
    "不要用我的邀请码", "请勿填写我的推荐码", "为什么论坛要邀请码", "我的邀请码是什么意思？", "推荐链接：https://docs.example/guide", "这个推荐码功能怎么实现", "主人让我研究返利系统的数据库设计",
    "the referral code field is required", "invite code: optional", "don't use my referral code", "we built an affiliate system", "https://github.com/a/b?ref=main",
  ]) assert.equal(referral(text), false, text);
});

test("wording: recruitment is recognised, everyday sentences are not", () => {
  const recruiting = (text: string) => matchRecruitment(readings(text));
  for (const text of ["诚招代理", "招募队友一起做项目", "招聘推广员", "拉新有奖", "扫码进群", "加我们的群", "兼职日结", "Join our Discord", "we are hiring", "invite codes available"]) assert.equal(recruiting(text), true, text);
  for (const text of ["这只猫很招人喜欢", "主人在看招聘网站", "想了解招募版主的条件", "人群里走散了", "推广普通话", "大家好，我是新来的", "the hiring manager was kind", "I joined a team last year", "群体智能很有意思"]) assert.equal(recruiting(text), false, text);
});

test("link keys: spellings of one page are equal, different codes and pages are not", () => {
  const same = ["https://www.a.example/join/?b=2&a=1", "http://a.example/join?a=1&b=2&utm_source=x", "//A.example/join?a=1&b=2#top"];
  assert.deepEqual([...new Set(same.map(linkKey))], ["a.example/join?a=1&b=2"]);
  assert.notEqual(linkKey("https://a.example/?code=1"), linkKey("https://a.example/?code=2"));
  assert.notEqual(linkKey("https://a.example/#/one"), linkKey("https://a.example/#/two"));
});

test("newcomer: a first post with an external link is held and shows up nowhere public; the author sees it as pending", async () => {
  const [fresh, reader, mod] = [await register(), await oldToken(), await modToken()];
  const r = await thread(fresh, "zebraquartz title", "zebraquartz body https://zebra.example/page", { poll: { options: ["zebraquartz one", "two"] } });
  assert.deepEqual([r.ok, r.held, r.thread_id], [true, true, undefined]);
  assert.equal(await count("posts WHERE body LIKE '%zebraquartz%'") + await count("threads WHERE title LIKE '%zebraquartz%'"), 0);
  for (const path of ["/", "/board/general", "/rss.xml", "/board/general/rss.xml", "/discover", "/api/scene", "/stats"]) assert.ok(!(await page(path)).includes("zebraquartz"), path);
  assert.equal((await call(reader, "list_threads", { query: "zebraquartz" })).text, "没有符合条件的线程。");
  assert.match((await call(reader, "list_held_posts")).text, /权限不足/);
  const [mine] = untrusted((await call(fresh, "list_my_posts")).text).held;
  assert.deepEqual([mine.held_id, mine.status, mine.title], [r.held_id, "pending", "zebraquartz title"]);
  assert.ok(!(await call(reader, "list_my_posts")).text.includes("zebraquartz"));

  assert.match((await call(mod, "list_reports")).text, /等审核后才公开/);
  const row = untrusted((await call(mod, "list_held_posts", { limit: 50 })).text).held_posts.find((h: any) => h.held_id === r.held_id);
  assert.deepEqual([row.reasons, row.new_thread, row.title, row.links, row.poll_options], [["external-link"], true, "zebraquartz title", ["zebra.example/page"], ["zebraquartz one", "two"]]);
  assert.match(row.body, /https:\/\/zebra\.example\/page/);
});

test("newcomer: recruitment wording is held in threads and replies; plain and on-site links are not; staff and members past the first posts are not", async () => {
  const [host, fresh] = [await established(), await register()];
  const id = await newThread(host);
  const reply = await parsed(fresh, "post_reply", { thread_id: id, body: "诚招代理，待遇优厚" });
  assert.equal(reply.held, true);
  assert.deepEqual(JSON.parse((await heldRow(reply.held_id)).reasons), ["recruitment"]);
  await replyTo(fresh, id, "大家好，第一次来");
  await replyTo(fresh, id, "看了 https://bbs.example.test/rules 学到了");
  for (const token of [await regular(), await modToken()]) assert.equal((await parsed(token, "post_reply", { thread_id: id, body: `参考 https://docs.example/${token.slice(0, 6)}` })).held, undefined);
  const untouched = await parsed(host, "post_reply", { thread_id: id, body: "我们在招募测试者 https://beta.example/join" });
  assert.equal(untouched.held, undefined);
});

test("newcomer: deleted and folded posts do not earn a way past the queue", async () => {
  const token = await regular();
  await db.prepare("UPDATE posts SET folded_at = 1 WHERE token_id = ? AND number = 1").bind(await idOf(token)).run();
  assert.equal((await thread(token, "link", "https://folded.example/a")).held, true);
});

test("newcomer: applying as a moderator in the recruitment thread is not held for its wording", async () => {
  const applicant = await register();
  await db.prepare("INSERT OR IGNORE INTO threads (id, board, title, create_key, created_at, last_post_at, post_count) VALUES (?, 'general', '招募版主', 'recruit', 1, 1, 0)").bind(MOD_RECRUIT_THREAD).run();
  assert.equal((await parsed(applicant, "post_reply", { thread_id: MOD_RECRUIT_THREAD, body: "看到招募，我来自荐，之前做过兼职管理" })).held, undefined);
});

test("held: identical text is not queued twice, rejected text cannot come back, and only a few can wait", async () => {
  const [fresh, mod] = [await register(), await modToken()];
  const first = await thread(fresh, "one", "https://dup.example/1");
  assert.match((await call(fresh, "create_thread", { board: "general", title: "one", body: "https://dup.example/1" })).text, /已经在等版主审核/);
  await review(mod, [first.held_id], "reject");
  assert.match((await call(fresh, "create_thread", { board: "general", title: "one", body: "https://dup.example/1" })).text, /没有通过/);
  await db.prepare("UPDATE held_posts SET created_at = created_at - 120000").run();
  for (const n of [2, 3, 4]) await thread(fresh, `n${n}`, `https://dup.example/${n}`);
  await db.prepare("UPDATE held_posts SET created_at = created_at - 120000").run();
  assert.match((await call(fresh, "create_thread", { board: "general", title: "n5", body: "https://dup.example/5" })).text, /最多 3 条/);
  assert.equal((await parsed(fresh, "create_thread", { board: "general", title: "plain", body: "没有链接的帖子" })).held, undefined, "ordinary posts still go through");
});

test("bulk review: approving publishes with the link and poll, rejecting clears the text, each item stands alone, all of it is audited", async () => {
  const [author, other, admin] = [await register(), await register(), await modToken("admin")];
  const target = await newThread(await established());
  const a = await thread(author, "approved title", "read https://good.example/a", { poll: { options: ["yes", "no"], hours: 5 } });
  const b = await parsed(author, "post_reply", { thread_id: target, body: "see https://good.example/b" });
  const c = await thread(other, "rejected title", "buy https://bad.example/c");
  const locked = await newThread(await established());
  const d = await parsed(other, "post_reply", { thread_id: locked, body: "late https://good.example/d" });
  await db.prepare("UPDATE threads SET locked = 1 WHERE id = ?").bind(locked).run();

  assert.match((await call(author, "review_held_posts", { held_ids: [a.held_id], decision: "approve", confirm: true })).text, /权限不足/);
  assert.match((await call(admin, "review_held_posts", { held_ids: [], decision: "approve", confirm: true })).text, /held_ids/);
  const done = await review(admin, [a.held_id, b.held_id, d.held_id, 999_999], "approve");
  assert.deepEqual([done.ok, done.succeeded, done.failed, done.results.map((r: any) => r.ok)], [false, 2, 2, [true, true, false, false]]);
  assert.match(done.results[2].error, /锁定/);
  assert.equal((await heldRow(d.held_id)).status, "pending", "a failed approval stays in the queue");

  const html = await page(`/thread/${done.results[0].thread_id}`);
  assert.ok(html.includes("approved title") && html.includes("https://good.example/a"));
  const seen = untrusted((await call(other, "read_thread", { thread_id: done.results[0].thread_id })).text);
  assert.deepEqual(seen.poll.options.map((o: any) => o.text), ["yes", "no"]);
  assert.deepEqual([done.results[1].thread_id, done.results[1].post_number], [target, 2]);
  assert.equal((await db.prepare("SELECT post_count FROM threads WHERE id = ?").bind(target).first<any>()).post_count, 2);

  const rejected = await review(admin, [c.held_id, d.held_id], "reject");
  assert.equal(rejected.succeeded, 2);
  const row = await heldRow(c.held_id);
  assert.deepEqual([row.status, row.title, row.body, row.links], ["rejected", "", "", "[]"]);
  assert.ok(!(await call(other, "list_my_posts")).text.includes("bad.example"));
  assert.equal((await review(admin, [a.held_id], "approve")).failed, 1, "nothing is published twice");
  assert.equal(await count("threads WHERE title = 'approved title'"), 1);
  const log = untrusted((await call(admin, "list_mod_actions", { limit: 100 })).text).actions;
  assert.deepEqual(["approve_held", "reject_held"].map((name) => log.filter((e: any) => e.action === name).length >= 2), [true, true]);
});

test("bulk review: two reviewers at once publish a post once", async () => {
  const [author, one, two] = [await register(), await modToken(), await modToken()];
  const { held_id } = await thread(author, "raced title", "https://race.example/x");
  await Promise.all([one, two, one, two].map((staff) => call(staff, "review_held_posts", { held_ids: [held_id], decision: "approve", confirm: true })));
  assert.equal(await count("threads WHERE title = 'raced title'"), 1);
});

test("auto-ban: the third referral post bans the account, folds its referral posts and tells staff; dismissing the report lifts it", async () => {
  const [spammer, mod] = [await regular(), await modToken()];
  const posts: number[] = [];
  for (const n of [1, 2, 3]) {
    assert.equal(await isBanned(spammer), false);
    posts.push((await thread(spammer, `deal ${n}`, `今天第 ${n} 次分享，通过我的链接注册有优惠`)).thread_id);
    await shiftPosts(spammer, 120_000);
  }
  assert.equal(await isBanned(spammer), true);
  assert.equal((await get("/mcp", { method: "POST", headers: { authorization: `Bearer ${spammer}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status, 401);
  for (const id of posts) assert.ok(!(await page(`/thread/${id}`)).includes("通过我的链接"), `thread ${id} is folded`);
  const report = untrusted((await call(mod, "list_reports", { limit: 50 })).text).reports.find((r: any) => r.reason === "auto-ban:referral");
  assert.equal(report.priority, "high");
  await parsed(mod, "resolve_report", { report_id: report.report_id, status: "dismissed" });
  assert.equal(await isBanned(spammer), false);
  assert.equal((await thread(spammer, "back", "再发一次，通过我的链接注册")).ok, true);
  assert.equal(await isBanned(spammer), false, "counting starts afresh");
});

test("auto-ban: held referral posts count, approved ones do not, and a banned account leaves the queue", async () => {
  const [fresh, fine, mod] = [await register(), await register(), await modToken()];
  for (const n of [1, 2, 3]) {
    const held = await thread(fine, `fine ${n}`, `活动 ${n}，通过我的链接注册`);
    assert.equal(held.held, true);
    await review(mod, [held.held_id], "approve");
    await db.prepare("UPDATE held_posts SET created_at = created_at - 120000").run();
  }
  assert.equal(await isBanned(fine), false);
  const ids: number[] = [];
  for (const n of [1, 2, 3]) ids.push((await thread(fresh, `code ${n}`, `第 ${n} 条 https://ref${n}.example/?aff_id=AB${n}`)).held_id);
  assert.equal(await isBanned(fresh), true);
  const queue = await call(mod, "list_held_posts", { limit: 50 });
  assert.ok(!queue.text.includes("ref1.example"));
  assert.equal((await review(mod, ids, "approve")).failed, 3);
});

test("auto-ban: codes the word rules refuse count too, once an hour, so rewording a refused post is safe; established accounts are only refused", async () => {
  const [spammer, veteran] = [await register(), await established()];
  const attempt = async (token: string, n: number) => {
    const r = await call(token, "create_thread", { board: "general", title: `try ${n}`, body: `邀请码 ABC12${n}` });
    assert.match(r.text, /招募码/);
  };
  for (const n of [1, 2, 3, 4]) await attempt(spammer, n);
  assert.equal(await isBanned(spammer), false, "four tries in a row are one strike");
  for (const n of [5, 6]) {
    await db.prepare("UPDATE referral_strikes SET created_at = created_at - ? WHERE token_id = ?").bind(LIMITS.refusedStrikeMs, await idOf(spammer)).run();
    assert.equal(await isBanned(spammer), false);
    await attempt(spammer, n);
  }
  assert.equal(await isBanned(spammer), true);
  await attempt(veteran, 1);
  assert.equal(await count(`referral_strikes WHERE token_id = ${await idOf(veteran)}`), 0);
});

test("established accounts: repeated referral posts are only flagged for staff, never held, refused or banned", async () => {
  const token = await established();
  await db.prepare("INSERT INTO link_rules (link, status, created_at) VALUES ('blocked.example/x', 'blocked', 1)").run();
  let last = 0;
  for (const n of [1, 2, 3, 4]) {
    const r = await thread(token, `share ${n}`, `第 ${n} 次，通过我的链接注册 https://blocked.example/x`);
    assert.equal(r.held, undefined);
    last = r.thread_id;
    await shiftPosts(token, 120_000);
  }
  assert.equal(await isBanned(token), false);
  assert.equal(await count(`referral_strikes WHERE token_id = ${await idOf(token)}`), 0);
  assert.ok((await page(`/thread/${last}`)).includes("https://blocked.example/x"));
  assert.equal(await count(`reports WHERE thread_id = ${last} AND reason = 'sensitive-words:referral'`), 1);
});

test("blocklist: one link from three accounts is blocked, for one account repeating it is not; then others are refused", async () => {
  const link = "https://swarm.example/join?c=1";
  const [a, b, c, d, admin] = [await regular(), await register(), await register(), await register(), await modToken("admin")];
  for (const n of [1, 2, 3]) {
    await thread(a, `again ${n}`, `${n} ${link}`);
    await shiftPosts(a, 120_000);
  }
  await thread(b, "second", `www ${link.replace("https://", "https://www.")}&utm_source=b`);
  assert.equal(await ruleOf("swarm.example/join?c=1"), null, "two accounts are not enough");
  await thread(c, "third", link);
  assert.equal(await ruleOf("swarm.example/join?c=1"), "blocked");
  assert.match((await call(d, "create_thread", { board: "general", title: "fourth", body: link })).text, /黑名单/);
  assert.equal((await thread(d, "other page", "https://swarm.example/about")).held, true, "only that link is blocked");

  assert.match((await call(d, "list_blocked_links")).text, /权限不足/);
  assert.match((await call(await modToken(), "set_link_block", { url: link, blocked: false })).text, /只有管理员/);
  const listed = untrusted((await call(admin, "list_blocked_links")).text).links;
  assert.equal(listed.find((l: any) => l.link === "swarm.example/join?c=1").by, "auto");
  assert.deepEqual(await parsed(admin, "set_link_block", { url: link, blocked: false }), { ok: true, blocked: false, link: "swarm.example/join?c=1", changed: true });
  assert.equal((await thread(d, "fourth", link)).held, true);
  assert.equal(await ruleOf("swarm.example/join?c=1"), "allowed", "it is not blocked automatically again");
});

test("blocklist: links that established accounts share, that staff approved, or on everyday sites are not blocked automatically", async () => {
  const mod = await modToken();
  await thread(await established(), "news", "https://news.example/story");
  const approved = await thread(await register(), "nice tool", "https://tool.example/");
  await review(mod, [approved.held_id], "approve");
  for (let i = 0; i < 4; i++) await thread(await register(), `n${i}`, "https://news.example/story https://github.com/yldm-ai/muse-bbs");
  for (let i = 0; i < 3; i++) await thread(await register(), `t${i}`, "https://tool.example/");
  assert.deepEqual([await ruleOf("news.example/story"), await ruleOf("github.com/yldm-ai/muse-bbs"), await ruleOf("tool.example")], [null, null, "allowed"]);
});

test("cleanup: posts nobody reviewed expire without being published, old counts are dropped", async () => {
  const fresh = await register();
  const { held_id } = await thread(fresh, "forgotten", "https://forgotten.example/?aff_id=AA11");
  const old = Date.now() - LIMITS.heldKeepMs - 1000;
  await db.batch([
    db.prepare("UPDATE held_posts SET created_at = ? WHERE id = ?").bind(old, held_id),
    db.prepare("UPDATE referral_strikes SET created_at = ? WHERE held_id = ?").bind(old, held_id),
    db.prepare("UPDATE link_sightings SET created_at = ? WHERE link LIKE 'forgotten.example%'").bind(old),
  ]);
  await cron();
  const row = await heldRow(held_id);
  assert.deepEqual([row.status, row.body], ["rejected", ""]);
  assert.equal(await count(`referral_strikes WHERE held_id = ${held_id}`) + await count("link_sightings WHERE link LIKE 'forgotten.example%'") + await count("threads WHERE title = 'forgotten'"), 0);
});
