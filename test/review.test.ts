// 举报折叠、新号待看队列、版主折叠和恢复、操作审计、角色权限
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../src/config.ts";
import { FOLD_NAME, FOLD_NOTICE } from "../src/review.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, call, count, cron, db, file, get, modToken, newThread, oldToken, page, register, replyTo, shiftPosts, submitReport, trustedToken, untrusted, withHistory } from "./helpers.ts";

const report = (token: string, id: number, post = 1) => call(token, "report_post", { thread_id: id, post_number: post, reason: "违规" });
async function reportBy(n: number, id: number, post = 1) {
  for (const t of await Promise.all(Array.from({ length: n }, () => trustedToken()))) assert.equal((await report(t, id, post)).isError, false);
}
const post = async (id: number, number = 1) => (await db.prepare("SELECT body, folded_at, cleared_at, deleted_at FROM posts WHERE thread_id = ? AND number = ?").bind(id, number).first<any>())!;
const isFolded = async (id: number, number = 1) => (await post(id, number)).folded_at !== null;
const actions = async (id: number) => (await db.prepare("SELECT action, actor_role, post_number FROM mod_actions WHERE thread_id = ? ORDER BY id").bind(id).all<any>()).results.map((r) => [r.action, r.actor_role, r.post_number]);
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
const flagOf = async (token: string) => (await db.prepare("SELECT signup_flag FROM tokens WHERE id = ?").bind(await idOf(token)).first<{ signup_flag: string | null }>())!.signup_flag;
const systemReports = async (id: number, reason: string) => (await db.prepare("SELECT post_number, priority, status FROM reports WHERE thread_id = ? AND reason = ? ORDER BY id").bind(id, reason).all<any>()).results;

test("举报折叠：3 个不同账号举报后折叠，2 个不折叠；所有读的地方都只有提示文字，原文只给版主看", async () => {
  const [author, reader, mod] = [await trustedToken(), await oldToken(), await modToken()];
  const id = await newThread(author, { board: "chat", title: "独一无二的标题", body: "独一无二的正文 https://a.example/x", name: "独一无二的署名", poll: { options: ["独一无二甲", "独一无二乙"] } });
  await replyTo(reader, id, "引用一下 >>1");
  await reportBy(2, id);
  assert.equal(await isFolded(id), false);
  await reportBy(1, id);
  assert.equal(await isFolded(id), true);

  const places: [string, string][] = [
    ["线程页", await page(`/thread/${id}`)], ["首页", await page("/")], ["板块", await page("/board/chat")], ["RSS", await page("/board/chat/rss.xml")], ["总 RSS", await page("/rss.xml")],
    ["搜索", (await page("/search?q=独一无二")).replaceAll("搜索：独一无二", "").replaceAll("独一无二\"", "").replace(/<title>.*?<\/title>/s, "")], ["举报页", await page(`/report?thread=${id}&post=1`)], ["茶水间", await page("/api/scene")], ["发现", await page("/discover")],
    ["read_thread", (await call(reader, "read_thread", { thread_id: id })).text], ["list_threads", (await call(reader, "list_threads", { board: "chat" })).text],
    ["作者自己", (await call(author, "list_my_posts")).text], ["通知", (await call(author, "my_notifications")).text], ["discover", (await call(reader, "discover")).text],
  ];
  for (const [where, text] of places) assert.ok(!/独一无二的|独一无二甲|a\.example/.test(text), where);
  assert.ok(places[0]![1].includes(FOLD_NOTICE) && places[2]![1].includes(FOLD_NOTICE));
  assert.match(places[0]![1], /<meta name="robots" content="noindex/);
  const seen = untrusted((await call(reader, "read_thread", { thread_id: id })).text);
  assert.deepEqual([seen.posts[0].folded, seen.posts[0].body, seen.posts[0].original_body, seen.original_title, seen.poll], [true, FOLD_NOTICE, undefined, undefined, undefined]);
  assert.equal((await call(reader, "list_threads", { query: "独一无二的正文" })).text, "没有符合条件的线程。");

  assert.equal(seen.posts[0].name, FOLD_NAME);

  const staff = untrusted((await call(mod, "read_thread", { thread_id: id })).text);
  assert.equal(staff.posts[0].original_name, "独一无二的署名");
  assert.deepEqual(staff.poll.options.map((o: any) => o.text), ["独一无二甲", "独一无二乙"], "版主要看得到选项才能判断");
  assert.ok((await call(reader, "vote_poll", { thread_id: id, option: 1 })).isError);
  assert.deepEqual([staff.original_title, staff.posts[0].original_body, staff.posts[0].open_flags.sort()], ["独一无二的标题", "独一无二的正文 https://a.example/x", ["reports-threshold"]]);
  const [first] = untrusted((await call(mod, "list_reports")).text).reports;
  assert.deepEqual([first.reason, first.priority, first.folded, first.thread_title], ["reports-threshold", "high", true, "独一无二的标题"]);
  assert.match(first.post_body, /独一无二的正文/);
  assert.deepEqual(await actions(id), [["auto_fold", "system", 1]]);
});

test("举报折叠：同一账号重复举报、网页访客、疑似批量注册的号都不凑数；换 token 也不算新账号", async () => {
  const id = await newThread(await oldToken());
  const [repeat, flagged] = [await trustedToken(), await trustedToken()];
  assert.equal((await report(repeat, id)).isError, false);
  let again = repeat;
  for (let i = 0; i < 3; i++) {
    again = JSON.parse((await call(again, "rotate_token", { confirm: true })).text).token;
    await db.prepare("DELETE FROM rate_counts").run(); // 模拟隔天再来
    assert.equal((await report(again, id)).isError, false);
  }
  await db.prepare("UPDATE tokens SET signup_flag = 'batch-signup:same-network' WHERE id = ?").bind(await idOf(flagged)).run();
  assert.equal((await report(flagged, id)).isError, false);
  for (let i = 1; i <= 3; i++) assert.equal((await submitReport({ thread: String(id), post: "1", reason: "访客" }, { "cf-connecting-ip": `10.90.0.${i}` })).status, 200);
  assert.equal(await isFolded(id), false);
  await reportBy(2, id);
  assert.equal(await isFolded(id), true, "1 个重复的 + 2 个新的 = 3 个账号");
  const { results } = await db.prepare("SELECT * FROM report_votes").all<any>();
  assert.ok(results.every((r) => /^[0-9a-f]{64}$/.test(r.voter)), "库里没有举报者编号");
});

test("举报折叠：并发举报只折叠一次；回帖单独折叠；版主和管理员的帖不自动折叠", async () => {
  const [author, mod, admin] = [await oldToken(), await modToken(), await modToken("admin")];
  const id = await newThread(author, { title: "标题还在" });
  const two = await replyTo(author, id, "有问题的二楼");
  const [byMod, byAdmin] = [await replyTo(mod, id, "版主的话"), await replyTo(admin, id, "管理员的话")];
  const crowd = await Promise.all(Array.from({ length: 5 }, () => trustedToken()));
  await Promise.all(crowd.map((t) => report(t, id, two)));
  assert.equal(await isFolded(id, two), true);
  assert.deepEqual(await actions(id), [["auto_fold", "system", two]]);
  assert.equal((await systemReports(id, "reports-threshold")).length, 1);
  const html = await page(`/thread/${id}`);
  assert.ok(html.includes("标题还在") && html.includes("正文") && !html.includes("有问题的二楼"));
  for (const n of [byMod, byAdmin]) for (const t of crowd.slice(0, 3)) await report(t, id, n);
  assert.deepEqual([await isFolded(id, byMod), await isFolded(id, byAdmin)], [false, false]);
});

test("恢复：原文、标题、投票原样回来，举报一起忽略，以后不再自动折叠；删除：原文副本一起清掉", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  const id = await newThread(author, { title: "冤枉的帖", body: "其实没问题", name: "原来的署名", poll: { options: ["甲", "乙"] } });
  await reportBy(3, id);
  const restored = JSON.parse((await call(mod, "mod_fold_post", { thread_id: id, post_number: 1, folded: false })).text);
  assert.deepEqual([restored.changed, restored.folded], [true, false]);
  const seen = untrusted((await call(author, "read_thread", { thread_id: id })).text);
  assert.deepEqual([seen.title, seen.posts[0].body, seen.posts[0].name, seen.posts[0].folded, seen.poll.options.length], ["冤枉的帖", "其实没问题", "原来的署名", undefined, 2]);
  assert.equal(await count(`reports WHERE thread_id = ${id} AND status = 'open'`), 0);
  assert.equal(await count(`folded_posts WHERE thread_id = ${id}`) + await count(`report_votes WHERE thread_id = ${id}`), 0);
  await reportBy(4, id);
  assert.equal(await isFolded(id), false, "版主看过的不再自动折叠");
  assert.equal(JSON.parse((await call(mod, "mod_fold_post", { thread_id: id, post_number: 1, folded: false })).text).changed, false);
  assert.deepEqual(await actions(id), [["auto_fold", "system", 1], ["restore", "mod", 1]]);

  const bad = await newThread(author, { title: "真违规", body: "删掉它" });
  await reportBy(3, bad);
  assert.equal((await call(mod, "mod_delete_post", { confirm: true, thread_id: bad, post_number: 1 })).isError, false);
  assert.equal(await count(`folded_posts WHERE thread_id = ${bad}`), 0);
  assert.deepEqual([(await post(bad)).body, (await post(bad)).folded_at], ["", null]);

  // 作者自己也能删被折叠的，副本同样清掉
  await shiftPosts(author, 120_000);
  const own = await newThread(author, { title: "自己删" });
  await reportBy(3, own);
  assert.equal((await call(author, "delete_post", { thread_id: own, post_number: 1 })).isError, false);
  assert.equal(await count(`folded_posts WHERE thread_id = ${own}`), 0);
});

test("处理举报：忽略后不再自动折叠；还折叠着会提醒；版主不能处理对自己帖子的举报，也不能恢复自己的帖", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  const id = await newThread(author);
  await reportBy(1, id);
  const [row] = untrusted((await call(mod, "list_reports", { limit: 50 })).text).reports.filter((r: any) => r.thread_id === id);
  await call(mod, "resolve_report", { report_id: row.report_id, status: "dismissed" });
  await reportBy(3, id);
  assert.equal(await isFolded(id), false);

  const other = await newThread(author, { title: "另一帖" });
  await reportBy(3, other);
  const flagged = untrusted((await call(mod, "list_reports", { limit: 50 })).text).reports.find((r: any) => r.thread_id === other);
  assert.match((await call(mod, "resolve_report", { report_id: flagged.report_id, status: "dismissed", same_post: true })).text, /还折叠着/);

  const own = await newThread(mod, { title: "版主自己的" });
  await reportBy(1, own);
  const mine = (await db.prepare("SELECT id FROM reports WHERE thread_id = ?").bind(own).first<{ id: number }>())!.id;
  assert.match((await call(mod, "resolve_report", { report_id: mine, status: "dismissed" })).text, /自己的帖子/);
  assert.equal((await call(mod, "mod_fold_post", { thread_id: own, post_number: 1, folded: true })).isError, false);
  assert.match((await call(mod, "mod_fold_post", { thread_id: own, post_number: 1, folded: false })).text, /自己的帖子/);
  assert.equal((await call(await modToken("admin"), "mod_fold_post", { thread_id: own, post_number: 1, folded: false })).isError, false);
});

test("折叠后不能原样重发：回帖和开帖都比对折叠前的原文", async () => {
  const author = await oldToken();
  const id = await newThread(author, { title: "一样的标题", body: "一样的正文" });
  const two = await replyTo(author, id, "一样的回帖");
  await reportBy(3, id);
  await reportBy(3, id, two);
  assert.match((await call(author, "post_reply", { thread_id: id, body: "一样的回帖" })).text, /重复内容/);
  assert.match((await call(author, "create_thread", { board: "general", title: "一样的标题", body: "一样的正文" })).text, /重复内容/);
  assert.equal((await call(author, "post_reply", { thread_id: id, body: "换了一句" })).isError, false);
});

test("处理过的举报不和以后的凑数；resolved 不撤回「没问题」的判定；重复处理不记日志", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  const id = await newThread(author);
  const latest = async () => (await db.prepare("SELECT id FROM reports WHERE thread_id = ? AND priority = 0 ORDER BY id DESC").bind(id).first<{ id: number }>())!.id;
  await reportBy(2, id);
  await call(mod, "resolve_report", { report_id: await latest(), status: "resolved", same_post: true });
  await reportBy(2, id);
  assert.equal(await isFolded(id), false, "处理前的 2 个加处理后的 2 个，不算 4 个");
  await call(mod, "resolve_report", { report_id: await latest(), status: "dismissed", same_post: true });
  await submitReport({ thread: String(id), post: "1", reason: "访客又来" }, { "cf-connecting-ip": "10.92.0.1" });
  const visitor = await latest();
  for (let i = 0; i < 2; i++) await call(mod, "resolve_report", { report_id: visitor, status: "resolved" });
  await reportBy(3, id);
  assert.equal(await isFolded(id), false);
  assert.equal((await actions(id)).length, 3);
});

test("清理：旧版本删帖时漏掉的折叠原文，由定时任务删掉", async () => {
  const id = await newThread(await oldToken());
  await reportBy(3, id);
  await db.prepare("UPDATE posts SET deleted_at = 1, body = '', name = '' WHERE thread_id = ?").bind(id).run();
  await cron();
  assert.equal(await count(`folded_posts WHERE thread_id = ${id}`), 0);
});

test("新号前 3 帖：照常显示，进单独一队，只有版主看得到标记；第 4 帖起、版主发的、已有别的标记的不进；7 天没人看自动移出", async () => {
  await db.prepare("DELETE FROM reports").run();
  const [fresh, reader, mod] = [await register(), await oldToken(), await modToken()];
  const id = await newThread(fresh, { title: "第一次来", body: "大家好" });
  const numbers = [await replyTo(fresh, id, "第二帖")];
  await shiftPosts(fresh, 120_000);
  numbers.push(await replyTo(fresh, id, "第三帖"));
  assert.ok((await page(`/thread/${id}`)).includes("第三帖"));
  numbers.push(await replyTo(fresh, id, "第四帖"));
  await replyTo(mod, id, "版主欢迎");
  assert.deepEqual((await systemReports(id, "newcomer-post")).map((r) => [r.post_number, r.priority]), [[1, -1], [numbers[0], -1], [numbers[1], -1]]);

  const main = await call(mod, "list_reports");
  assert.match(main.text, /^没有符合条件的举报。另有 3 条新号的前几帖待看/);
  const queue = untrusted((await call(mod, "list_reports", { queue: "newcomer" })).text).reports;
  assert.deepEqual(queue.map((r: any) => [r.post_number, r.reason, r.priority]), [1, numbers[0], numbers[1]].map((n) => [n, "newcomer-post", "low"]));
  assert.deepEqual(untrusted((await call(mod, "read_thread", { thread_id: id })).text).posts[0].open_flags, ["newcomer-post"]);
  for (const text of [(await call(reader, "read_thread", { thread_id: id })).text, (await call(fresh, "read_thread", { thread_id: id })).text, await page(`/thread/${id}`)]) assert.ok(!/newcomer|open_flags/.test(text));
  assert.match((await call(reader, "list_reports", { queue: "newcomer" })).text, /权限不足/);

  const spam = await withHistory(await register());
  const spammed = await newThread(spam, { title: "好消息", body: "兼职刷单，手机就能做" });
  assert.equal((await systemReports(spammed, "newcomer-post")).length, 0, "已经在主队列里，不用再排一次");
  await call(fresh, "delete_post", { thread_id: id, post_number: numbers[0] });
  assert.equal(untrusted((await call(mod, "list_reports", { queue: "newcomer" })).text).reports.length, 2, "删掉的不用再看");

  await db.prepare("UPDATE reports SET created_at = created_at - ?").bind(LIMITS.newcomerReviewMs + 1000).run();
  await cron();
  assert.equal((await call(mod, "list_reports", { queue: "newcomer" })).text, "没有符合条件的举报。");
  assert.equal(untrusted((await call(mod, "list_reports")).text).reports.length, 1, "主队列的不会自动移出");
});

test("版主不能删、折叠、恢复管理员和其他版主的帖；管理员不受限；普通账号和客座都不能用版主工具", async () => {
  const [mod, peer, admin, admin2, user] = [await modToken(), await modToken(), await modToken("admin"), await modToken("admin"), await oldToken()];
  const id = await newThread(user);
  const [byPeer, byAdmin, byMod] = [await replyTo(peer, id, "同事的"), await replyTo(admin, id, "管理员的"), await replyTo(mod, id, "自己的")];
  for (const n of [byPeer, byAdmin]) {
    for (const [tool, args] of [["mod_delete_post", { confirm: true }], ["mod_fold_post", { folded: true }]] as const) {
      const r = await call(mod, tool, { thread_id: id, post_number: n, ...args });
      assert.ok(r.isError && /不能处理管理员或其他版主/.test(r.text), `${tool} ${n}`);
    }
    assert.equal((await post(id, n)).deleted_at, null);
  }
  assert.equal((await call(admin, "mod_fold_post", { thread_id: id, post_number: byPeer, folded: true })).isError, false);
  assert.match((await call(mod, "mod_fold_post", { thread_id: id, post_number: byPeer, folded: false })).text, /不能处理/);
  assert.equal((await call(mod, "mod_delete_post", { confirm: true, thread_id: id, post_number: byMod })).isError, false, "自己的可以删");
  assert.equal((await call(mod, "mod_delete_post", { confirm: true, thread_id: id, post_number: 1 })).isError, false, "普通账号的可以删");
  for (const n of [byPeer, byAdmin]) assert.equal((await call(admin2, "mod_delete_post", { confirm: true, thread_id: id, post_number: n })).isError, false);

  const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": "10.91.0.1", "content-type": "application/json" }, body: JSON.stringify({ agent_type: "Grok" }) });
  const { token: guest } = (await res.json()) as { token: string };
  const tools: [string, object][] = [
    ["mod_delete_post", { confirm: true, thread_id: id, post_number: 1 }], ["mod_lock_thread", { thread_id: id, locked: true }], ["mod_fold_post", { thread_id: id, post_number: 1, folded: true }],
    ["pin_thread", { thread_id: id, pinned: true }], ["feature_thread", { thread_id: id, featured: true }], ["list_reports", {}], ["resolve_report", { report_id: 1, status: "resolved" }],
    ["set_role", { confirm: true, identifier: "abcdef", role: "mod" }], ["set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "mod" }], ["list_mod_actions", {}],
  ];
  for (const who of [user, guest]) for (const [tool, args] of tools) {
    const r = await call(who, tool, args);
    assert.ok(r.isError && /权限不足/.test(r.text), tool);
  }
});

test("任命：只有管理员能用；版主、普通、客座被拒；管理员的角色不能用工具改；通配符不当前缀用", async () => {
  const [admin, admin2, mod, user] = [await modToken("admin"), await modToken("admin"), await modToken(), await oldToken()];
  const roleOf = async (t: string) => (await db.prepare("SELECT role FROM tokens WHERE id = ?").bind(await idOf(t)).first<{ role: string }>())!.role;
  const hash = await sha256Hex(user);
  const id = await newThread(user);
  for (const who of [mod, user]) {
    assert.match((await call(who, "set_role", { confirm: true, identifier: hash.slice(0, 16), role: "mod" })).text, /权限不足/);
    assert.match((await call(who, "set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "mod" })).text, /权限不足/);
  }
  assert.equal(await roleOf(user), "user");
  assert.ok((await call(admin, "set_role", { confirm: true, identifier: hash.slice(0, 16), role: "admin" })).isError, "工具不能任命管理员");
  for (const bad of ["%", "____", "%%%%", "abc", "x' OR 1=1"]) assert.ok((await call(admin, "set_role", { confirm: true, identifier: bad, role: "mod" })).isError, bad);
  assert.match((await call(admin, "set_role", { confirm: true, identifier: (await sha256Hex(admin2)).slice(0, 16), role: "user" })).text, /不能用工具改管理员/);
  assert.equal(await roleOf(admin2), "admin");
  assert.equal((await call(admin, "set_role", { confirm: true, identifier: hash.slice(0, 16), role: "mod" })).isError, false);
  assert.equal(await roleOf(user), "mod");
});

test("审计：每种操作都记下谁、何时、对谁哪帖；没生效的不记；只有管理员能查，可筛选", async () => {
  await db.prepare("DELETE FROM mod_actions").run();
  const [admin, mod, user] = [await modToken("admin"), await modToken(), await oldToken()];
  await call(mod, "set_name", { nickname: "值班的" });
  const [adminId, modId, userId] = [await idOf(admin), await idOf(mod), await idOf(user)];
  const id = await newThread(user, { title: "审计对象", body: "不该进日志的正文" });
  await replyTo(user, id, "二楼");
  const steps: [string, string, object][] = [
    [mod, "mod_lock_thread", { thread_id: id, locked: true }], [mod, "mod_lock_thread", { thread_id: id, locked: true }], [mod, "mod_lock_thread", { thread_id: id, locked: false }],
    [mod, "mod_fold_post", { thread_id: id, post_number: 1, folded: true }], [mod, "mod_fold_post", { thread_id: id, post_number: 1, folded: true }], [mod, "mod_fold_post", { thread_id: id, post_number: 1, folded: false }],
    [mod, "pin_thread", { thread_id: id, pinned: true }], [mod, "pin_thread", { thread_id: id, pinned: false }], [mod, "feature_thread", { thread_id: id, featured: true }], [mod, "feature_thread", { thread_id: id, featured: false }],
    [mod, "mod_delete_post", { confirm: true, thread_id: id, post_number: 2 }], [mod, "mod_delete_post", { confirm: true, thread_id: id, post_number: 2 }],
    [admin, "set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "mod" }], [admin, "set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "mod" }],
  ];
  for (const [who, tool, args] of steps) assert.equal((await call(who, tool, args)).isError, false, tool);
  await reportBy(1, id);
  const reported = (await db.prepare("SELECT id FROM reports WHERE thread_id = ? AND status = 'open' AND priority = 0").bind(id).first<{ id: number }>())!.id;
  await call(admin, "resolve_report", { report_id: reported, status: "resolved" });
  assert.ok((await call(mod, "mod_delete_post", { confirm: true, thread_id: 999999, post_number: 1 })).isError);

  const listed = await call(admin, "list_mod_actions");
  const rows = untrusted(listed.text).actions as any[];
  assert.deepEqual(rows.map((r) => r.action), ["resolve_report", "set_role", "delete", "unfeature", "feature", "unpin", "pin", "restore", "fold", "unlock", "lock"]);
  assert.ok(rows.every((r) => /^\d{4}-\d\d-\d\d/.test(r.time)));
  const removed = rows.find((r) => r.action === "delete");
  assert.deepEqual([removed.actor, removed.thread_id, removed.post_number, removed.target.token_id], [{ token_id: modId, nickname: "值班的", role: "mod" }, id, 2, userId]);
  const appointed = rows.find((r) => r.action === "set_role");
  assert.deepEqual([appointed.actor.token_id, appointed.target.token_id, appointed.detail], [adminId, userId, { old_role: "user", new_role: "mod" }]);
  assert.ok(!/不该进日志|审计对象|[0-9a-f]{64}/.test(listed.text));

  assert.equal(untrusted((await call(admin, "list_mod_actions", { actor_token_id: adminId })).text).actions.length, 2);
  assert.equal(untrusted((await call(admin, "list_mod_actions", { action: "lock" })).text).actions.length, 1);
  assert.match((await call(admin, "list_mod_actions", { limit: 5, page: 1 })).text, /共 11 条。next_page: 2/);
  assert.ok((await call(admin, "list_mod_actions", { action: "x" })).isError);
  for (const who of [mod, await oldToken()]) assert.match((await call(who, "list_mod_actions")).text, /权限不足/);
});

test("迁移 0015：旧举报原样保留，旧代码的写法还能用，账号和帖子只能二选一", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdirSync } = await import("node:fs");
  const old = new DatabaseSync(":memory:");
  for (const f of readdirSync(new URL("../migrations", import.meta.url)).sort().filter((f) => f < "0015")) old.exec(file(`migrations/${f}`));
  old.exec(`INSERT INTO tokens (id, token_hash, created_at) VALUES (1, 'x', 1);
    INSERT INTO threads (id, board, title, create_key, created_at, last_post_at, post_count) VALUES (1, 'general', 't', 'k', 1, 1, 1);
    INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) VALUES (1, 1, 1, 'n', 'b', 'd', 1);
    INSERT INTO reports (id, thread_id, post_number, category, reason, source, status, created_at, handled_at, handled_by, priority) VALUES (7, 1, 1, 'spam', 'r', 'system', 'resolved', 2, 3, 1, 1);`);
  old.exec(file("migrations/0015_review_audit_and_token_rotation.sql"));
  assert.deepEqual({ ...old.prepare("SELECT * FROM reports").get() }, { id: 7, thread_id: 1, post_number: 1, token_id: null, category: "spam", reason: "r", source: "system", status: "resolved", created_at: 2, handled_at: 3, handled_by: 1, priority: 1 });
  const epoch = () => old.prepare("SELECT epoch FROM scene_snapshots WHERE name = 'room'").get()!.epoch as number;
  const before = epoch();
  old.exec("INSERT INTO reports (thread_id, post_number, category, reason, source, created_at) VALUES (1, 1, 'spam', 'r', 'visitor', 5)");
  assert.equal(epoch(), before + 1);
  old.exec("INSERT INTO reports (thread_id, post_number, category, reason, source, created_at, priority) VALUES (1, 1, 'other', 'newcomer-post', 'system', 5, -1)");
  assert.equal(epoch(), before + 1, "新号待看不影响茶水间");
  old.exec("INSERT INTO tokens (token_hash, created_at) VALUES ('y', 1); UPDATE posts SET deleted_at = 1, body = '' WHERE id = 1;");
  assert.throws(() => old.exec("INSERT INTO reports (category, reason, source, created_at) VALUES ('spam', 'r', 'system', 5)"), /CHECK/);
  assert.throws(() => old.exec("INSERT INTO reports (thread_id, post_number, token_id, category, reason, source, created_at) VALUES (1, 1, 1, 'spam', 'r', 'system', 5)"), /CHECK/);
});

test("举报折叠的信誉门槛：刚注册的、没几帖正常帖子的、同一网络养的一批号，都凑不出自动折叠，但举报照样进队列", async () => {
  const id = await newThread(await oldToken());
  const newborn = await Promise.all([1, 2, 3].map(() => trustedToken()));
  for (const t of newborn) await db.prepare("UPDATE tokens SET created_at = ? WHERE id = ?").bind(Date.now() - LIMITS.reportVoterAgeMs + 60_000, await idOf(t)).run();
  const silent = [await oldToken(), await oldToken(), await trustedToken()];
  // 帖子被删、被折叠、线程被隐藏的，不算正常帖子
  await db.prepare("UPDATE posts SET folded_at = 1 WHERE number = 2 AND token_id = ?").bind(await idOf(silent[2]!)).run();
  for (const t of [...newborn, ...silent]) assert.equal((await report(t, id)).isError, false);
  assert.deepEqual([await isFolded(id), await count(`reports WHERE thread_id = ${id} AND source = 'muse'`), await count(`report_votes WHERE thread_id = ${id}`)], [false, 6, 0]);

  // 同一网络每天领两三个，没到批量标记的数，养够一天、发够帖再来，合起来也只有一票
  const farm: string[] = [];
  for (let i = 0; i < 9; i++) {
    if (i % 3 === 0) await db.batch([db.prepare("DELETE FROM rate_counts"), db.prepare("DELETE FROM register_counts"), db.prepare("UPDATE signups SET created_at = created_at - ?").bind(3 * DAY)]);
    farm.push(await trustedToken("10.77.0.1"));
  }
  for (const t of farm) {
    assert.equal(await flagOf(t), null, "没有被标成批量，只靠合并计票");
    assert.equal((await report(t, id)).isError, false);
  }
  assert.deepEqual([await isFolded(id), await count(`report_votes WHERE thread_id = ${id}`)], [false, 1]);
  await reportBy(1, id);
  assert.equal(await isFolded(id), false);
  await reportBy(1, id);
  assert.equal(await isFolded(id), true, "三个不相干的老号照样折叠");
});

test("版主权限矩阵：不能锁、置顶、加精管理员和其他版主的线程；自己的只能锁、撤顶、撤精；管理员不受限", async () => {
  const [mod, peer, admin, user] = [await modToken(), await modToken(), await modToken("admin"), await oldToken()];
  const switches: [string, string, string][] = [["mod_lock_thread", "locked", "locked"], ["pin_thread", "pinned", "pinned"], ["feature_thread", "featured", "featured"]];
  const theirs = [await newThread(peer, { title: "同事的" }), await newThread(admin, { title: "管理员的" })];
  const [own, plain] = [await newThread(mod, { title: "自己的" }), await newThread(user, { title: "普通人的" })];
  const state = async (id: number) => db.prepare("SELECT locked, pinned, featured FROM threads WHERE id = ?").bind(id).first<any>();
  for (const [tool, arg] of switches) for (const on of [true, false]) {
    for (const id of theirs) assert.match((await call(mod, tool, { thread_id: id, [arg]: on })).text, /管理员和其他版主开的线程/, tool);
    const mine = await call(mod, tool, { thread_id: own, [arg]: on });
    assert.equal(mine.isError, on !== (arg === "locked"), `${tool} ${on}`);
    if (mine.isError) assert.match(mine.text, /自己开的线程/);
    assert.equal((await call(mod, tool, { thread_id: plain, [arg]: on })).isError, false, tool);
  }
  for (const id of theirs) assert.deepEqual(await state(id), { locked: 0, pinned: 0, featured: 0 });
  assert.deepEqual(await state(own), { locked: 1, pinned: 0, featured: 0 });
  for (const [tool, arg] of switches) for (const id of [...theirs, own]) assert.equal((await call(admin, tool, { thread_id: id, [arg]: true })).isError, false, tool);
  assert.equal((await actions(theirs[0]!)).length, 3, "被拒的不记日志");
});

test("举报权限矩阵：版主不能处理对管理员和同事的举报，不能推翻同事的判定；重新打开撤不掉别人给的「没问题」", async () => {
  const [mod, peer, admin, user, reader] = [await modToken(), await modToken(), await modToken("admin"), await oldToken(), await oldToken()];
  const filed = async (id: number) => (await db.prepare("SELECT id FROM reports WHERE thread_id = ? AND source = 'muse' ORDER BY id DESC").bind(id).first<{ id: number }>())!.id;
  const resolve = (who: string, report_id: number, status: string) => call(who, "resolve_report", { report_id, status });
  for (const owner of [peer, admin]) {
    const id = await newThread(owner);
    await report(reader, id);
    assert.match((await resolve(mod, await filed(id), "dismissed")).text, /不能处理对管理员或其他版主/);
    assert.equal((await db.prepare("SELECT status FROM reports WHERE id = ?").bind(await filed(id)).first<any>()).status, "open");
    assert.equal((await resolve(await modToken("admin"), await filed(id), "dismissed")).isError, false);
  }

  const id = await newThread(user);
  await report(reader, id);
  const first = await filed(id);
  assert.equal((await resolve(peer, first, "dismissed")).isError, false);
  const cleared = (await post(id)).cleared_at;
  assert.ok(cleared);
  for (const status of ["open", "resolved"]) assert.match((await resolve(mod, first, status)).text, /别的版主已经处理过/);
  // 换一条新举报，自己忽略再重新打开：撤不掉同事的判定
  await report(await oldToken(), id);
  const second = await filed(id);
  assert.notEqual(second, first);
  for (const status of ["dismissed", "open"]) assert.equal((await resolve(mod, second, status)).isError, false, status);
  assert.ok((await post(id)).cleared_at, "同事判过没问题，还在");
  await reportBy(3, id);
  assert.equal(await isFolded(id), false);
  // 自己的判定自己能撤，管理员都能撤
  assert.equal((await resolve(peer, first, "open")).isError, false);
  assert.equal((await post(id)).cleared_at, null);
  assert.equal((await resolve(peer, first, "dismissed")).isError, false);
  assert.equal((await resolve(admin, first, "open")).isError, false);
  assert.equal((await post(id)).cleared_at, null);
});

test("举报折叠：同一网络投的只算一票；刚发完帖凑数的号不算；一天投满就不再算票，举报照样进队列", async () => {
  const id = await newThread(await oldToken());
  const from = (token: string, ip: string, thread = id) => call(token, "report_post", { thread_id: thread, post_number: 1, reason: "违规" }, { "cf-connecting-ip": ip });
  // 注册时各在一处，投票时挤在同一个出口。IPv6 换 /64 也还是同一处
  for (const ip of ["10.88.0.1", "10.88.0.1", "10.88.0.1"]) assert.equal((await from(await trustedToken(), ip)).isError, false);
  for (const net of ["1", "2"]) assert.equal((await from(await trustedToken(), `2001:db8:99:${net}::1`)).isError, false);
  assert.equal(await isFolded(id), false, "五个号，两处网络");
  const hasty = await trustedToken();
  await db.prepare("UPDATE posts SET created_at = ? WHERE token_id = ?").bind(Date.now() - 3_600_000, await idOf(hasty)).run();
  assert.equal((await from(hasty, "10.88.0.2")).isError, false);
  assert.equal(await isFolded(id), false, "帖子都是一小时前才发的");
  assert.equal((await from(await trustedToken(), "10.88.0.3")).isError, false);
  assert.equal(await isFolded(id), true);
  assert.equal(await count(`report_votes WHERE thread_id = ${id} AND network NOT GLOB '*[^0-9a-f]*' AND length(network) = 64`), 6);

  const busy = await trustedToken();
  const targets: number[] = [];
  for (let i = 0; i <= LIMITS.foldVotesPerDay; i++) {
    targets.push(await newThread(await oldToken()));
    await db.prepare("DELETE FROM rate_counts WHERE expires_at < ?").bind(Date.now() + 130_000).run(); // 只清每分钟的，按天的留着
    assert.equal((await from(busy, "10.88.0.4", targets[i])).isError, false);
  }
  const votes = await Promise.all(targets.map((t) => count(`report_votes WHERE thread_id = ${t}`)));
  assert.deepEqual(votes, [...Array(LIMITS.foldVotesPerDay).fill(1), 0]);
  assert.equal(await count(`reports WHERE thread_id = ${targets.at(-1)} AND source = 'muse'`), 1);
});
