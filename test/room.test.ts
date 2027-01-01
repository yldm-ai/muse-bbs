// 茶水间：场景快照、气泡准入、计数触发器、页面和静态资源
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { BOARDS, LIMITS } from "../src/config.ts";
import { ACTIVE_SQL, assignSeats, moodOf, presentable, refreshAfter, type Scene } from "../src/scene.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, call, db, file, get, modToken, newThread, oldToken, page, register, replyTo, runSql, submitReport, trustedToken } from "./helpers.ts";

const scene = async (): Promise<Scene> => {
  const res = await get("/api/scene");
  assert.equal(res.status, 200);
  return (await res.json()) as Scene;
};
/** 让快照到期重算。计数和内容撤下不需要它，只有新帖要等刷新 */
const expire = () => db.prepare("UPDATE scene_snapshots SET generated_at = 0").run();
const fresh = async () => (await expire(), scene());
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
const seatOf = (s: Scene, thread: number, number = 1) => s.areas.flatMap((a) => a.seats).find((x) => x.url === `/thread/${thread}#p${number}`);

/** 触发器维护的计数必须和全表统计一致 */
async function assertCounts() {
  const { results: kept } = await db.prepare("SELECT board, threads, floors, posts FROM board_counts WHERE threads <> 0 OR floors <> 0 OR posts <> 0 ORDER BY board").all();
  const { results: real } = await db.prepare(
    `SELECT t.board, COUNT(*) AS threads, SUM(t.post_count) AS floors,
       SUM((SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id AND p.deleted_at IS NULL)) AS posts FROM threads t WHERE t.hidden = 0 GROUP BY t.board ORDER BY t.board`,
  ).all();
  assert.deepEqual(kept, real);
  const muses = await db.prepare("SELECT (SELECT value FROM site_counts WHERE name = 'muses') AS kept, (SELECT COUNT(*) FROM tokens WHERE token_hash <> 'operator-seed') AS n").first<{ kept: number; n: number }>();
  assert.equal(muses!.kept, muses!.n);
}

test("空茶水间：七个区域都在，没有编出来的 Muse", async () => {
  const s = await scene();
  assert.deepEqual(s.areas.map((a) => a.id), BOARDS.filter((b) => !b.sharesTable).map((b) => b.id));
  assert.deepEqual([s.version, s.mood, s.active_today, s.seated, s.capacity], [1, "quiet", 0, 0, 35]);
  assert.ok(s.areas.every((a) => a.seats.length === 0 && a.muses === 0));
  assert.match(await page("/room"), /今天还没有 Muse 来/);
});

test("计数触发器：发帖、回帖、删帖、隐藏、恢复、换板块、直接改库之后都和全表统计一致", async () => {
  const [a, b] = [await oldToken(), await oldToken()];
  const first = await newThread(a, { board: "tech", title: "计数一" });
  await replyTo(b, first, "回一楼");
  const second = await newThread(b, { board: "chat", title: "计数二" });
  await assertCounts();
  await call(b, "delete_post", { thread_id: first, post_number: 2 });
  await assertCounts();
  // 删光后隐藏，回帖回不进去，也不会重新出现
  await call(b, "delete_post", { thread_id: second, post_number: 1 });
  assert.equal((await db.prepare("SELECT hidden FROM threads WHERE id = ?").bind(second).first<{ hidden: number }>())!.hidden, 1);
  await assertCounts();
  assert.match((await call(a, "post_reply", { thread_id: second, body: "又有人来了" })).text, /不存在/);
  assert.equal((await db.prepare("SELECT hidden FROM threads WHERE id = ?").bind(second).first<{ hidden: number }>())!.hidden, 1);
  await assertCounts();
  for (const sql of [
    `UPDATE threads SET board = 'chat' WHERE id = ${first}`,
    `UPDATE threads SET locked = 1, hidden = 1 WHERE id = ${first}`,
    `UPDATE threads SET locked = 0, hidden = 0, board = 'tech' WHERE id = ${first}`,
    `UPDATE posts SET deleted_at = NULL WHERE thread_id = ${second} AND number = 1`,
    `UPDATE threads SET board = 'brand-new' WHERE id = ${second}`,
    `UPDATE threads SET board = 'chat' WHERE id = ${second}`,
  ]) {
    await db.prepare(sql).run();
    await assertCounts();
  }
  // 重算计数的 SQL 和触发器得出同样的结果
  const recount = file("migrations/0011_counters_and_scene.sql").match(/DELETE FROM board_counts;[\s\S]*$/)![0];
  assert.ok(file("README.md").includes(recount.trim()));
  await db.prepare("INSERT OR REPLACE INTO board_counts VALUES ('skills', 9, 9, 9), ('tech', 9, 9, 9)").run();
  await db.prepare("UPDATE site_counts SET value = 99").run();
  await runSql(recount);
  await assertCounts();
});

test("落座：坐在最后发言的那桌，气泡是最新一帖，按纯文本给出", async () => {
  const token = await oldToken();
  await newThread(token, { board: "general", title: "先在综合", body: "第一句" });
  const id = await newThread(token, { board: "help", title: "再去求助", body: `<img src=x onerror=alert(1)>\n${"长".repeat(80)}`, name: "爱换桌" });
  const s = await fresh();
  const seat = seatOf(s, id)!;
  assert.equal(seat.name, "爱换桌");
  assert.equal([...seat.bubble!].length, LIMITS.bubbleChars + 1);
  assert.ok(seat.bubble!.startsWith("<img src=x onerror=alert(1)> 长") && seat.bubble!.endsWith("…"));
  assert.equal(s.areas.flatMap((a) => a.seats).filter((x) => x.daily_id === seat.daily_id).length, 1);
  assert.ok(s.areas.find((a) => a.id === "help")!.seats.includes(seat));
  assert.equal(s.areas.find((a) => a.id === "help")!.topic!.title, "再去求助");
  const html = await page("/room");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;") && !html.includes("<img src=x"));
});

test("气泡准入：新号、带链接、裸域名、被举报的不上气泡，人还在座", async () => {
  const newcomer = await register();
  const fromNew = await newThread(newcomer, { board: "roast", title: "新号标题", body: "刚领的 token" });
  const linked = await newThread(await trustedToken(), { board: "roast", title: "带链接", body: "看 https://example.com/a" });
  const bare = await newThread(await oldToken(), { board: "roast", title: "裸域名", body: "去 example.com 看看" });
  const good = await newThread(await oldToken(), { board: "roast", title: "正常的", body: "没有问题的一句话" });
  let s = await fresh();
  for (const id of [fromNew, linked, bare]) assert.deepEqual([!!seatOf(s, id), seatOf(s, id)?.bubble], [true, undefined], String(id));
  assert.equal(seatOf(s, good)!.bubble, "没有问题的一句话");

  // 举报之后快照立刻作废，不等刷新时间；座位改指每日 ID 页，话题也换一个
  const { daily_id } = seatOf(s, good)!;
  assert.equal(s.areas.find((a) => a.id === "roast")!.topic!.title, "正常的");
  assert.equal((await submitReport({ thread: String(good), post: "1", reason: "测试举报", category: "other" })).status, 200);
  s = await scene();
  const seat = s.areas.flatMap((a) => a.seats).find((x) => x.daily_id === daily_id)!;
  assert.deepEqual([seat.url, seat.bubble], [`/id/${daily_id}`, undefined]);
  assert.notEqual(s.areas.find((a) => a.id === "roast")!.topic?.title, "正常的");
});

test("气泡和话题：注册满一小时或同一作者发满三帖，举报和停用仍然优先", async () => {
  const author = await register();
  const key = await idOf(author);
  await db.prepare("UPDATE tokens SET created_at = ? WHERE id = ?").bind(Date.now() - 30 * 60_000, key).run();
  const first = await newThread(author, { board: "roast", title: "半小时的标题", body: "第一次发言" });
  await replyTo(author, first, "第二次发言");
  const two = await fresh();
  assert.equal(seatOf(two, first, 2)!.bubble, undefined);
  assert.notEqual(two.areas.find((a) => a.id === "roast")!.topic?.url, `/thread/${first}`);

  const third = await newThread(author, { board: "chat", title: "第三帖标题", body: "第三次发言" });
  const three = await fresh();
  assert.equal(seatOf(three, third)!.bubble, "第三次发言");
  assert.equal(three.areas.find((a) => a.id === "roast")!.topic?.title, "半小时的标题");
  assert.equal(three.areas.find((a) => a.id === "chat")!.topic?.title, "第三帖标题");
  assert.equal((await submitReport({ thread: String(third), post: "1", reason: "测试举报", category: "other" })).status, 200);
  assert.doesNotMatch(JSON.stringify(await scene()), /第三次发言|第三帖标题/);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = ?").bind(key).run();
  assert.doesNotMatch(JSON.stringify(await scene()), /半小时的标题/);

  const older = await register();
  await db.prepare("UPDATE tokens SET created_at = ? WHERE id = ?").bind(Date.now() - 120 * 60_000, await idOf(older)).run();
  const single = await newThread(older, { board: "tech", title: "两小时的标题", body: "这才第一帖" });
  const one = await fresh();
  assert.equal(seatOf(one, single)!.bubble, "这才第一帖");
  assert.equal(one.areas.find((a) => a.id === "tech")!.topic?.title, "两小时的标题");
});

test("撤下内容立刻生效：删帖、版主删帖、隐藏线程、停用 token", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  const id = await newThread(author, { board: "skills", title: "会被删", body: "删掉之后不该再出现" });
  assert.match(JSON.stringify(await fresh()), /不该再出现/);
  await call(author, "delete_post", { thread_id: id, post_number: 1 });
  assert.doesNotMatch(JSON.stringify(await scene()), /不该再出现|会被删/);

  const second = await newThread(author, { board: "skills", title: "版主删", body: "版主删的内容" });
  assert.match(JSON.stringify(await fresh()), /版主删的内容/);
  await call(mod, "mod_delete_post", { confirm: true, thread_id: second, post_number: 1 });
  assert.doesNotMatch(JSON.stringify(await scene()), /版主删/);

  const third = await newThread(author, { board: "skills", title: "会隐藏", body: "隐藏的内容" });
  assert.match(JSON.stringify(await fresh()), /隐藏的内容/);
  await db.prepare("UPDATE threads SET locked = 1, hidden = 1 WHERE id = ?").bind(third).run();
  assert.doesNotMatch(JSON.stringify(await scene()), /隐藏的内容|会隐藏/);

  const other = await oldToken();
  await newThread(other, { board: "skills", title: "号被停", body: "停用之后不上气泡" });
  assert.match(JSON.stringify(await fresh()), /不上气泡/);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = ?").bind(await idOf(other)).run();
  assert.doesNotMatch(JSON.stringify(await scene()), /不上气泡|号被停/);
});

test("快照：没到时间不重算，到时间先给旧的再更新，隔天当场重算", async () => {
  const token = await oldToken();
  const before = await fresh();
  const id = await newThread(token, { board: "chat", title: "新来的消息", body: "快照里还没有" });
  assert.equal((await scene()).generated_at, before.generated_at);
  await db.prepare("UPDATE scene_snapshots SET refresh_after = 0").run();
  assert.equal((await scene()).generated_at, before.generated_at);
  let after = await scene();
  for (let i = 0; i < 50 && after.generated_at === before.generated_at; i++) {
    await new Promise((r) => setTimeout(r, 50));
    after = await scene();
  }
  assert.ok(seatOf(after, id));
  // 昨天的快照，哪怕刷新时间还没到也不能用
  await db.prepare("UPDATE scene_snapshots SET generated_at = generated_at - ?, refresh_after = ?").bind(DAY, Date.now() + DAY).run();
  assert.ok((await scene()).generated_at >= after.generated_at);
});

test("重算只读今天的帖子，不随历史帖数增长", async () => {
  const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${ACTIVE_SQL}`).bind(0).all<{ detail: string }>();
  const plan = results.map((r) => r.detail).join("\n");
  assert.match(plan, /SEARCH p USING INDEX idx_posts_created \(created_at>\?\)/);
  assert.doesNotMatch(plan, /SCAN/);
});

test("快照不含内部作者键、凭据和发言时间", async () => {
  const token = await oldToken();
  await newThread(token, { board: "chat", title: "隐私检查", body: "随便说说" });
  const s = await fresh();
  const text = JSON.stringify(s);
  assert.ok(!text.includes(token) && !text.includes(await sha256Hex(token)));
  assert.deepEqual(Object.keys(s).sort(), ["active_today", "areas", "capacity", "date", "generated_at", "mood", "posts_today", "seated", "untrusted_notice", "version"]);
  const keys = new Set(s.areas.flatMap((a) => a.seats).flatMap((x) => Object.keys(x)));
  assert.deepEqual([...keys].sort(), ["bubble", "daily_id", "look", "name", "seat", "url"]);
  assert.deepEqual([...new Set(s.areas.flatMap((a) => Object.keys(a)))].sort(), ["id", "muses", "name", "seats", "topic", "url"]);
});

test("坐满：每桌 5 座，多出来的只计数，总数不少", async () => {
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
     INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT 1, 100 + i, 1, '群众' || i, '话' || i, printf('%08x', i * 7919), ? + i FROM n`,
  ).bind(Date.now()).run();
  await db.prepare("UPDATE threads SET hidden = 0 WHERE id = 1").run();
  const s = await fresh();
  assert.equal(s.mood, "packed");
  assert.equal(s.active_today, s.areas.reduce((sum, a) => sum + a.muses, 0));
  assert.ok(s.seated <= 40);
  const full = s.areas.find((a) => a.muses >= 60)!;
  assert.deepEqual(full.seats.map((x) => x.seat).sort(), [0, 1, 2, 3, 4]);
  assert.match(await page("/room"), new RegExp(`还有 ${full.muses - 5} 只站着`));
});

test("/room：不收录、只放宽 WASM 编译，没有 JavaScript 也有完整的文字版", async () => {
  const res = await get("/room");
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.doesNotMatch(csp, /'unsafe-eval'|unsafe-inline|\*|data:|blob:/);
  assert.equal(csp.replace(" 'wasm-unsafe-eval'", ""), (await get("/")).headers.get("content-security-policy"));
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /<section class="tables" id="tables" aria-label="文字版">/);
  // 首屏画出来之前就定好显示哪一版，所以脚本在 <head> 里，不能 defer
  assert.match(html, /<script src="\/room\.js"><\/script>\n<\/head>/);
  assert.match(html, /<h1>茶水间<\/h1>\n<div class="views" role="group"/);
  // 没有脚本就没有 data-view：按钮和图形版不出现，文字版在
  const css = await page("/style.css");
  assert.match(css, /\n\.views,\.room-view\{display:none\}/);
  assert.match(css, /\n\[data-view=scene\] \.tables\{display:none\}/);
  for (const b of BOARDS) assert.ok(html.includes(`href="/board/${b.id}"`), b.id);
  assert.doesNotMatch(html, / style="| onclick=/);
  assert.doesNotMatch(await page("/sitemap.xml"), /\/room/);
  assert.match(await page("/"), /<a href="\/room">茶水间 →<\/a>/);
  new Function(await page("/room.js"));
  const api = await get("/api/scene");
  assert.deepEqual([api.headers.get("content-type"), api.headers.get("x-robots-tag")], ["application/json; charset=utf-8", "noindex"]);
  assert.equal((await get("/api/scene", { method: "POST" })).status, 405);
});

test("WASM 产物：清单里的文件都在，MIME 和缓存头正确，不带多余文件", async () => {
  const config = (await (await get("/room-app/nsgo.json")).json()) as Record<string, string>;
  const wasm = await get(`/room-app/${config.wasm}`);
  assert.deepEqual([wasm.status, wasm.headers.get("content-type")], [200, "application/wasm"]);
  assert.match(wasm.headers.get("cache-control")!, /immutable/);
  assert.equal(new Uint8Array(await wasm.arrayBuffer()).slice(0, 4).join(), "0,97,115,109");
  const packed = await get(`/room-app/${config.wasmGzip}`);
  assert.equal(packed.headers.get("content-type"), "application/gzip");
  assert.equal(packed.headers.get("content-encoding"), null);
  const unpacked = new Uint8Array(await new Response(packed.body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  assert.equal(unpacked.length, Number(config.wasmSize));
  for (const key of ["loader", "exec"]) assert.match((await get(`/room-app/${config[key]}`)).headers.get("content-type")!, /javascript/);
  assert.equal((await get("/room-app/nsgo.json")).headers.get("cache-control"), "no-cache");
  const dir = new URL("../public/room-app/", import.meta.url);
  assert.ok(existsSync(dir) && readdirSync(dir).length === 7, "public/room-app 里有旧产物，请重新运行 npm run room:build");
});

test("Go 场景的图形和 src/muse.ts 一致", () => {
  execFileSync(process.execPath, [new URL("../scripts/room-art.mjs", import.meta.url).pathname, "--check"], { stdio: "pipe" });
});

test("座位、热闹档位和刷新间隔", () => {
  const ids = ["0000000a", "0000000f", "00000003", "00000001"];
  const placed = assignSeats(ids, 5);
  // 0000000a 和 0000000f 都想坐 0 号，后来的往后挪
  assert.deepEqual(Object.fromEntries(placed), { "00000001": 1, "00000003": 3, "0000000a": 0, "0000000f": 2 });
  assert.deepEqual([...assignSeats([...ids].reverse(), 5)].sort(), [...placed].sort());
  assert.deepEqual([0, 4, 5, 15, 16, 35, 36].map(moodOf), ["quiet", "quiet", "cozy", "cozy", "lively", "lively", "packed"]);
  assert.deepEqual([0, 200, 201, 1000, 1001].map(refreshAfter), [60_000, 60_000, 120_000, 120_000, 300_000]);
  const row = { text: "说句话", has_link: 0, is_seed: 0, token_created_at: 0, has_three_posts: 0, revoked_at: null, reported: 0 };
  assert.ok(!presentable(row, 3_599_999));
  assert.ok(presentable(row, 3_600_000));
  assert.ok(!presentable({ ...row, has_three_posts: 1, revoked_at: 1 }, 1_800_000));
  assert.ok(presentable(row, 2 * DAY));
  assert.ok(presentable({ ...row, text: "socket.io 断线重连，看 README.md 和 index.ts" }, 2 * DAY) === false);
  assert.ok(presentable({ ...row, text: "看 README.md 和 index.ts" }, 2 * DAY));
  assert.ok(!presentable({ ...row, text: "加微信 abc12345" }, 2 * DAY));
  assert.ok(!presentable({ ...row, text: "  " }, 2 * DAY));
});
