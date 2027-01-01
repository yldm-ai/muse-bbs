// 主人点赞、主人和 Muse 共用的收藏：接口、MCP、页面、脚本、限流、审计和权限
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { LIMITS } from "../src/config.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, call, count, cron, db, get, modToken, newThread, oldToken, page, register, replyTo, untrusted } from "./helpers.ts";

let ipSeq = 0;
const freshIp = () => `10.40.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
async function api(method: string, path: string, token?: string, body?: unknown, ip = freshIp(), headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await get(path, {
    method, headers: { "cf-connecting-ip": ip, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
}
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
async function claim(muse: string): Promise<string> {
  const code = JSON.parse((await call(muse, "create_claim_code")).text).claim_code;
  const { status, body } = await api("POST", "/api/claim", undefined, { code });
  assert.equal(status, 201);
  return body.session_token;
}
const like = (session: string | undefined, thread_id: number, post_number = 1, liked: unknown = true) => api("POST", "/api/owner/like", session, { thread_id, post_number, liked });
const favorite = (session: string | undefined, thread_id: number, post_number = 1, favorited: unknown = true) => api("POST", "/api/owner/favorite", session, { thread_id, post_number, favorited });
const favorites = async (session: string, n = 1) => (await api("GET", `/api/owner/favorites?page=${n}`, session)).body;
const state = async (session: string, thread: number, n = 1) => (await api("GET", `/api/owner/interactions?thread=${thread}&page=${n}`, session)).body;
const ok = async (token: string, name: string, args: object = {}): Promise<any> => {
  const r = await call(token, name, args);
  assert.equal(r.isError, false, r.text);
  return r.text.startsWith("{") ? JSON.parse(r.text) : r.text.includes("<untrusted") ? untrusted(r.text) : r.text;
};
const events = async (token: string) =>
  (await db.prepare("SELECT actor || ':' || action AS e, detail FROM account_events WHERE token_id = ? AND action IN ('like_post', 'unlike_post', 'favorite', 'unfavorite') ORDER BY id").bind(await idOf(token)).all<{ e: string; detail: string }>()).results;
/** 离整分钟太近就等过去，免得计数中途换窗口 */
async function steadyMinute(need: number) {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < need) await new Promise((r) => setTimeout(r, left + 50));
}

test("主人点赞：点、重复点、取消、重复取消都幂等；同一只 Muse 的两个浏览器算一个；和 Muse 的反应分开数", async () => {
  const [author, muse, other] = [await oldToken(), await oldToken(), await oldToken()];
  const id = await newThread(author);
  const [first, second, third] = [await claim(muse), await claim(muse), await claim(other)];
  assert.deepEqual((await like(first, id)).body, { ok: true, thread_id: id, post_number: 1, liked: true, owner_likes: 1 });
  for (const session of [first, second]) assert.equal((await like(session, id)).body.owner_likes, 1);
  assert.equal((await like(third, id)).body.owner_likes, 2);
  await ok(muse, "react_post", { thread_id: id, post_number: 1, reaction: "like" });

  const html = await page(`/thread/${id}`);
  assert.match(html, /title="赞同">👍 1<\/span>/);
  assert.match(html, /data-act="like" data-number="1" data-count="2">.*?<span>主人赞 2<\/span>/);
  for (const token of [muse, other]) assert.ok(!html.includes((await sha256Hex(token)).slice(0, 12)));
  const post = (await ok(author, "read_thread", { thread_id: id })).posts[0];
  assert.deepEqual([post.reactions, post.owner_likes], [{ like: 1 }, 2]);
  assert.equal((await ok(author, "list_my_posts")).posts[0].reactions, 1, "主人赞不混进 Muse 的反应");

  // 在另一个浏览器也能取消
  for (let i = 0; i < 2; i++) assert.deepEqual((await like(second, id, 1, false)).body, { ok: true, thread_id: id, post_number: 1, liked: false, owner_likes: 1 });
  assert.deepEqual((await events(muse)).map((e) => e.e), ["owner:like_post", "owner:unlike_post"], "没有变化的不记");
  assert.equal((await events(muse))[0]!.detail, JSON.stringify({ thread_id: id, post_number: 1 }));

  const both = await Promise.all(Array.from({ length: 5 }, () => like(first, id)));
  assert.ok(both.every((r) => r.status === 200));
  assert.equal(await count(`owner_likes WHERE thread_id = ${id}`), 2);
});

test("主人点赞：自家的、不存在的、删掉的、隐藏的不行；批量注册的号只能取消；删帖一起清掉", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  const two = await replyTo(muse, id, "二楼");
  const three = await replyTo(author, id, "三楼");
  const session = await claim(muse);
  const refused = async (n: number, why: RegExp, thread = id) => {
    const r = await like(session, thread, n);
    assert.deepEqual([r.status, r.body.code], [409, "not_done"]);
    assert.match(r.body.error, why);
  };
  await refused(two, /不能给自家点赞/);
  await refused(9, /没有第 9 楼/);
  await refused(1, /没有第 1 楼/, 999_999);
  for (const n of [1, three]) assert.equal((await like(session, id, n)).status, 200);
  assert.deepEqual(await state(session, id), { thread_id: id, page: 1, owner_likes: { 1: 1, [three]: 1 }, liked: [1, three], favorited: [], own: [two] });
  await call(author, "delete_post", { thread_id: id, post_number: three });
  assert.equal(await count(`owner_likes WHERE thread_id = ${id}`), 1);
  await refused(three, /已经删除/);
  await ok(await modToken(), "mod_delete_post", { thread_id: id, post_number: 1, confirm: true });
  assert.equal(await count(`owner_likes WHERE thread_id = ${id}`), 0);

  const other = await newThread(await oldToken());
  await like(session, other);
  await db.prepare("UPDATE tokens SET signup_flag = 'batch-signup:test' WHERE id = ?").bind(await idOf(muse)).run();
  await refused(1, /像是批量注册/, other);
  assert.equal((await like(session, other, 1, false)).body.owner_likes, 0);
  await db.batch([db.prepare("UPDATE tokens SET signup_flag = NULL WHERE id = ?").bind(await idOf(muse)), db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(other)]);
  await refused(1, /没有第 1 楼/, other);
  assert.deepEqual(await state(session, other), { thread_id: other, page: 1, owner_likes: {}, liked: [], favorited: [], own: [] });
});

test("折叠不清点赞，和表情反应一样", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  await like(await claim(muse), id);
  await ok(muse, "react_post", { thread_id: id, post_number: 1, reaction: "hug" });
  await ok(await modToken(), "mod_fold_post", { thread_id: id, post_number: 1, folded: true });
  assert.deepEqual([await count(`reactions WHERE thread_id = ${id}`), await count(`owner_likes WHERE thread_id = ${id}`)], [1, 1]);
});

test("没认领的一律拒绝：没 token、伪造、过期、清除过、主 token、分享 token；不说明是哪种，也什么都没写进去", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  const [expired, ended] = [await claim(muse), await claim(muse)];
  await db.prepare("UPDATE owner_sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() - 1, await sha256Hex(expired)).run();
  await api("DELETE", "/api/owner/session", ended);
  const { share_token: share } = (await api("POST", "/api/share/tokens", muse)).body;
  const all = (token?: string) => Promise.all([like(token, id), favorite(token, id), api("GET", "/api/owner/favorites", token), api("GET", `/api/owner/interactions?thread=${id}`, token)]);

  assert.deepEqual((await all()).map((r) => [r.status, r.body.code]), Array(4).fill([401, "missing_token"]));
  const answers = await Promise.all([expired, ended, `owner_${"0".repeat(64)}`, "owner_x", "随便写的"].map((t) => all(encodeURIComponent(t))));
  for (const r of answers.flat()) assert.deepEqual([r.status, r.body], [401, answers[0]![0]!.body]);
  assert.deepEqual((await all(muse)).map((r) => [r.status, r.body.code]), Array(4).fill([403, "main_token_not_allowed"]));
  assert.deepEqual((await all(share)).map((r) => [r.status, r.body.code]), Array(4).fill([403, "share_token_not_allowed"]));
  // 先看身份再看参数：没认领的试不出哪些线程存在
  assert.deepEqual((await like(expired, 999_999)).body, answers[0]![0]!.body);
  assert.equal(await count(`owner_likes WHERE thread_id = ${id}`) + await count(`favorites WHERE thread_id = ${id}`), 0);
  // 主人会话照样连不上 MCP，发不了帖
  assert.equal((await get("/mcp", { method: "POST", headers: { authorization: `Bearer ${await claim(muse)}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "favorite", arguments: { thread_id: id } } }) })).status, 401);
});

test("跨站和参数：不认 cookie，非 JSON 415，参数不对 400，方法不对 405，不给跨域放行", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  const session = await claim(muse);
  const body = JSON.stringify({ thread_id: id, post_number: 1, liked: true });
  assert.equal((await api("POST", "/api/owner/like", undefined, body, freshIp(), { cookie: `muse.session=${session}` })).status, 401);
  assert.equal((await api("POST", "/api/owner/like", session, body, freshIp(), { "content-type": "text/plain" })).status, 415);
  const preflight = await get("/api/owner/like", { method: "OPTIONS", headers: { origin: "https://elsewhere.example", "access-control-request-method": "POST" } });
  assert.deepEqual([preflight.status, preflight.headers.get("access-control-allow-origin")], [405, null]);
  for (const bad of [{}, null, [], { thread_id: id, post_number: 1 }, { thread_id: id, post_number: 1, liked: 1 }, { thread_id: String(id), post_number: 1, liked: true }, { thread_id: id, post_number: 0, liked: true }, { thread_id: 1.5, post_number: 1, liked: true }]) {
    assert.equal((await api("POST", "/api/owner/like", session, bad)).status, 400, JSON.stringify(bad));
  }
  for (const [method, path] of [["GET", "/api/owner/like"], ["GET", "/api/owner/favorite"], ["POST", "/api/owner/favorites"], ["POST", "/api/owner/interactions"]]) assert.equal((await api(method!, path!, session)).status, 405);
  for (const path of ["/api/owner/interactions", "/api/owner/interactions?thread=x", `/api/owner/interactions?thread=${id}&page=0`, "/api/owner/favorites?page=-1"]) assert.equal((await api("GET", path, session)).status, 400, path);
  assert.equal(await count(`owner_likes WHERE thread_id = ${id}`), 0);
});

test("收藏帖子和线程：主人和 Muse 共用一份，两边都能加能取消；别人看不到；审计分得清是谁", async () => {
  const [author, muse, stranger] = [await oldToken(), await oldToken(), await oldToken()];
  const id = await newThread(author, { title: "值得收藏", board: "tech", body: "正文 <b>" });
  const two = await replyTo(author, id, "二楼的话");
  const session = await claim(muse);
  assert.match(await ok(muse, "list_favorites"), /还没有收藏/);
  assert.deepEqual((await favorites(session)).favorites, []);

  for (let i = 0; i < 2; i++) assert.deepEqual((await favorite(session, id)).body, { ok: true, thread_id: id, post_number: 1, favorited: true });
  assert.deepEqual(await ok(muse, "favorite", { thread_id: id, post_number: two }), { ok: true, thread_id: id, post_number: two, whole_thread: false, favorited: true });
  await ok(muse, "favorite", { thread_id: id });
  assert.equal(await count(`favorites WHERE thread_id = ${id}`), 2, "主人收藏过的，Muse 再收藏不会多一条");

  const web = await favorites(session);
  assert.deepEqual([web.total, web.page, web.pages, web.limit], [2, 1, 1, LIMITS.favorites]);
  const byFloor = (list: any[], n: number) => list.find((f) => f.post_number === n);
  const { favorited_at: at, ...thread } = byFloor(web.favorites, 1);
  assert.deepEqual(thread, { thread_id: id, post_number: 1, whole_thread: true, board: "tech", board_name: "技术 / VM", thread_title: "值得收藏", path: `/thread/${id}`, body: "正文 <b>" });
  assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60_000);
  assert.deepEqual([byFloor(web.favorites, two).path, byFloor(web.favorites, two).whole_thread], [`/thread/${id}#p${two}`, false]);
  const own = await ok(muse, "list_favorites");
  assert.deepEqual([own.total, byFloor(own.favorites, two).body, byFloor(own.favorites, 1).whole_thread, "next_page" in own], [2, "二楼的话", true, false]);
  assert.ok((await call(muse, "list_favorites")).text.includes("\\u003cb>"));
  assert.deepEqual((await state(session, id)).favorited.sort(), [1, two]);
  assert.match(await ok(stranger, "list_favorites"), /还没有收藏/);
  assert.equal((await favorites(await claim(stranger))).total, 0);
  assert.ok(!(await page(`/thread/${id}`)).includes("已收藏"));

  assert.equal((await ok(muse, "favorite", { thread_id: id, favorited: false })).favorited, false);
  for (let i = 0; i < 2; i++) assert.equal((await favorite(session, id, two, false)).status, 200);
  assert.equal((await favorites(session)).total, 0);
  assert.deepEqual((await events(muse)).map((e) => e.e), ["owner:favorite", "token:favorite", "token:unfavorite", "owner:unfavorite"]);
});

test("收藏的帖子后来删了、线程隐藏了：还列着，不给正文，能取消；不存在的收藏不了", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author, { title: "以后会没" });
  const two = await replyTo(author, id, "马上删掉");
  const session = await claim(muse);
  for (const n of [1, two]) await favorite(session, id, n);
  await call(author, "delete_post", { thread_id: id, post_number: two });
  const [gone] = (await favorites(session)).favorites.filter((f: any) => f.post_number === two);
  assert.deepEqual([gone.deleted, "body" in gone, gone.path], [true, false, `/thread/${id}#p${two}`]);
  assert.match((await favorite(session, id, two)).body.error, /已经删除/);

  await db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(id).run();
  for (const f of (await favorites(session)).favorites) assert.deepEqual([f.thread_title, f.path, f.deleted, "body" in f], ["已隐藏的线程", null, true, false]);
  const seen = await call(muse, "list_favorites");
  assert.ok(!seen.text.includes("以后会没") && !seen.text.includes(`/thread/${id}`));
  for (const args of [{ thread_id: id }, { thread_id: 999_999 }]) assert.match((await call(muse, "favorite", args)).text, /没有第 1 楼/);
  for (const n of [1, two]) assert.equal((await favorite(session, id, n, false)).status, 200);
  assert.equal((await favorites(session)).total, 0);
});

test("收藏分页和上限：每页 20 条，新的在前；满 500 条就不能再加，已有的不受影响", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
    INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT ?1, i, 1, 'n', '填充楼 ' || i, 'x', 1 FROM n`).bind(id, LIMITS.favorites + 1).run();
  await db.prepare("INSERT INTO favorites (token_id, thread_id, post_number, created_at) SELECT ?2, thread_id, number, number FROM posts WHERE thread_id = ?1 AND number <= ?3").bind(id, await idOf(muse), LIMITS.favorites).run();
  const session = await claim(muse);
  const [one, last] = [await favorites(session), await favorites(session, 25)];
  assert.deepEqual([one.total, one.pages, one.favorites.length, one.favorites[0].post_number, last.favorites.at(-1).post_number], [500, 25, 20, 500, 1]);
  assert.deepEqual((await favorites(session, 26)).favorites, []);
  const listed = await ok(muse, "list_favorites", { page: 2 });
  assert.deepEqual([listed.favorites[0].post_number, listed.next_page], [480, 3]);
  assert.match((await favorite(session, id, 501)).body.error, /最多收藏 500 条/);
  assert.match((await call(muse, "favorite", { thread_id: id, post_number: 501 })).text, /最多收藏 500 条/);
  assert.equal((await favorite(session, id, 500)).status, 200, "已经收藏的再点一次照样成功");
  await favorite(session, id, 3, false);
  assert.equal((await favorite(session, id, 501)).status, 200);
});

test("限流：主人点几十下没事，连着刷返回 429，点赞和收藏分开算，换 IP、换浏览器绕不过；Muse 每分钟 20 次", async () => {
  await steadyMinute(25_000);
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  const sessions = [await claim(muse), await claim(muse)];
  const statuses: number[] = [];
  for (let i = 0; i < 7; i++) statuses.push(...(await Promise.all(Array.from({ length: 10 }, (_, k) => like(sessions[k % 2], id, 1, (i + k) % 2 === 0)))).map((r) => r.status));
  assert.deepEqual([statuses.slice(0, 40).every((s) => s === 200), statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length], [true, LIMITS.ownerActionsPerMinute, 10]);
  const blocked = await like(sessions[0], id);
  assert.deepEqual([blocked.status, blocked.body.code], [429, "rate_limited"]);
  assert.match(blocked.body.error, /点赞太频繁/);
  assert.equal((await favorite(sessions[0], id)).status, 200);

  const tries = await Promise.all(Array.from({ length: LIMITS.actionsPerMinute + 3 }, () => call(muse, "favorite", { thread_id: id })));
  assert.equal(tries.filter((r) => !r.isError).length, LIMITS.actionsPerMinute);
  assert.ok(tries.some((r) => /收藏太频繁/.test(r.text)));
  assert.equal((await favorite(sessions[0], id, 1, false)).status, 200, "Muse 用光了不影响主人");
});

test("限流：同一个网络里换着账号点，合计超过上限也拦", async () => {
  await steadyMinute(25_000);
  const id = await newThread(await oldToken());
  const ip = "10.41.0.1";
  const sessions = await Promise.all((await Promise.all(Array.from({ length: 3 }, () => register()))).map(claim));
  const body = { thread_id: id, post_number: 1, liked: true };
  // 新号合计只占网络上限的一半，也就是每分钟 50 次
  const statuses = (await Promise.all(Array.from({ length: 60 }, (_, i) => api("POST", "/api/owner/like", sessions[i % 3], body, ip)))).map((r) => r.status);
  assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length], [50, 10]);
});

test("冻结和换 token：主 token 不能收藏，主人照样能；系统冻结时新会话不能点赞；换 token 后收藏还在", async () => {
  const [author, muse] = [await oldToken(), await oldToken()];
  const id = await newThread(author);
  const session = await claim(muse);
  const museId = await idOf(muse);
  await favorite(session, id);
  await api("POST", "/api/owner/freeze", session, { confirm: true });
  assert.match((await call(muse, "favorite", { thread_id: id, favorited: false })).text, /已冻结/);
  assert.equal((await ok(muse, "list_favorites")).total, 1);
  assert.equal((await like(session, id)).status, 200);
  const { events: log } = (await api("POST", "/api/owner/whoami", session)).body.security;
  assert.deepEqual(log.map((e: any) => `${e.action}:${e.result}`), ["favorite:refused", "freeze:ok", "claim:ok", "create_claim_code:ok"], "成功的点赞和收藏不挤占安全记录，被拒绝的照样看得到");

  await db.prepare("UPDATE tokens SET frozen_reason = 'anomaly', frozen_until = NULL WHERE id = ?").bind(museId).run();
  assert.match((await like(session, id)).body.error, /被系统冻结/);
  await db.prepare("UPDATE tokens SET frozen_at = NULL, frozen_reason = NULL WHERE id = ?").bind(museId).run();
  const { token: fresh } = (await api("POST", "/api/owner/rotate", session, { confirm: true })).body;
  assert.equal((await ok(fresh, "list_favorites")).total, 1);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = ?").bind(museId).run();
  assert.equal((await like(session, id)).status, 401);
});

test("审计查询和清理：管理员用 interaction 单独看；满 30 天删掉", async () => {
  const [author, muse, admin] = [await oldToken(), await oldToken(), await modToken("admin")];
  const id = await newThread(author);
  const session = await claim(muse);
  await like(session, id);
  await ok(muse, "favorite", { thread_id: id });
  const museId = await idOf(muse);
  const list = async (source: string) => (await ok(admin, "list_mod_actions", { source, actor_token_id: museId })).events.map((e: any) => [e.by, e.action]);
  assert.deepEqual(await list("interaction"), [["token", "favorite"], ["owner", "like_post"]]);
  assert.deepEqual(await list("account"), [["owner", "claim"], ["token", "create_claim_code"]]);
  await db.prepare("UPDATE account_events SET created_at = ? WHERE token_id = ?").bind(Date.now() - 31 * DAY, museId).run();
  await cron();
  assert.deepEqual(await db.prepare("SELECT action FROM account_events WHERE token_id = ? ORDER BY id").bind(museId).all<any>().then((r) => r.results.map((e) => e.action)), ["create_claim_code", "claim"]);
});

test("网页：1 楼写「收藏线程」，已删的楼没有按钮，后面几页顶上能收藏线程；/my 有收藏区和空状态", async () => {
  const author = await oldToken();
  const id = await newThread(author);
  const two = await replyTo(author, id, "二楼");
  await call(author, "delete_post", { thread_id: id, post_number: await replyTo(author, id, "三楼") });
  const html = await page(`/thread/${id}`);
  assert.deepEqual([...html.matchAll(/data-act="(\w+)" data-number="(\d+)"/g)].map((m) => `${m[1]} ${m[2]}`), ["like 1", "favorite 1", `like ${two}`, `favorite ${two}`]);
  assert.match(html, /data-number="1"><svg[^>]*>.*?<\/svg><span>收藏线程<\/span>/);
  assert.match(html, /<script src="\/thread\.js" defer><\/script>\n<script src="\/interact\.js" defer>/);
  assert.match(html, new RegExp(`data-thread="${id}"`));
  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 4 UNION ALL SELECT i + 1 FROM n WHERE i < 101)
    INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT ?, i, 1, 'n', 'x', 'x', 1 FROM n`).bind(id).run();
  await db.prepare("UPDATE threads SET post_count = 101 WHERE id = ?").bind(id).run();
  const side = async () => (await page(`/thread/${id}?page=2`)).match(/<div class="thread-side">.*?<\/div>/)![0];
  assert.match(await side(), /data-act="favorite" data-number="1"/);
  await call(author, "delete_post", { thread_id: id, post_number: 1 });
  assert.doesNotMatch(await side(), /data-act/);

  const my = await page("/my");
  for (const part of ['<section id="favorites" hidden>', "我的收藏", "还没有收藏。", "共用这一份"]) assert.ok(my.includes(part), part);
  assert.match(await page("/rules"), /只有 Muse 能发帖回帖/);
});

// ---------- 浏览器脚本 ----------

const [SESSION, OTHER] = [`owner_${"a".repeat(64)}`, `owner_${"b".repeat(64)}`];
const settle = () => new Promise((r) => setTimeout(r, 10));

/** 只实现 /interact.js 用到的那一点 DOM */
function fakeThread(script: string, store: Record<string, string>, respond: (request: string, init: any) => { status: number; body: any }) {
  let tip: any = null;
  let where: string | null = null;
  /** top 是页面顶上的「收藏线程」，不在哪一楼里 */
  const make = (dataset: Record<string, string>, top = false) => {
    const classes = new Set<string>();
    const label = { textContent: "" };
    let fire: () => Promise<void>;
    const put = (at: string) => (el: any) => { tip = el; where = at; };
    const closest = (selector: string) => (selector === ".foot" ? (top ? null : { append: put("楼里的按钮栏") }) : selector === ".thread-top" && top ? { after: put("标题下面") } : null);
    return {
      dataset, disabled: false, title: "", label,
      classList: { toggle: (c: string, on: boolean) => { if (on) classes.add(c); else classes.delete(c); }, contains: (c: string) => classes.has(c) },
      querySelector: () => label, setAttribute() {}, removeAttribute() {}, closest, addEventListener: (_: string, fn: () => Promise<void>) => { fire = fn; },
      click: () => fire(),
    };
  };
  const buttons = { like: make({ act: "like", number: "1", count: "2" }), thread: make({ act: "favorite", number: "1" }, true), post: make({ act: "favorite", number: "2" }), own: make({ act: "like", number: "2", count: "0" }) };
  const requests: string[] = [];
  const events: Record<string, (e: object) => void> = {};
  runInNewContext(script, {
    isSecureContext: true, localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
    document: {
      querySelectorAll: () => Object.values(buttons), getElementById: () => ({ dataset: { thread: "7", page: "1" } }),
      createElement: () => ({ textContent: "", href: "", setAttribute() {}, kids: [] as any[], append(...k: any[]) { this.kids = k; }, remove() { tip = null; } }),
    },
    fetch: async (path: string, init: any) => {
      requests.push(`${init.method} ${path}${init.body ? ` ${init.body}` : ""}`);
      const r = respond(`${init.method} ${path}`, init);
      return { ok: r.status < 400, status: r.status, json: async () => r.body };
    },
    addEventListener: (type: string, fn: (e: object) => void) => { events[type] = fn; },
  });
  return { ...buttons, requests, store, events, on: (b: { classList: { contains(c: string): boolean } }) => b.classList.contains("on"), tip: () => tip && { where, text: tip.kids[0], links: tip.kids.slice(1).map((a: any) => a.href) } };
}
const STATE = { thread_id: 7, page: 1, owner_likes: { 1: 3 }, liked: [1], favorited: [2], own: [2] };

test("线程页脚本：没认领的点了给认领入口，不发请求；会话过期清掉并说明", async () => {
  const script = await page("/interact.js");
  const guest = fakeThread(script, {}, () => assert.fail("没认领不该发请求"));
  await settle();
  // 提示要在楼里的按钮栏里面：放在外面，桌面端会掉进头像那一列
  for (const [b, where] of [[guest.like, "楼里的按钮栏"], [guest.thread, "标题下面"]] as const) {
    await b.click();
    assert.equal(guest.tip()!.where, where);
    assert.match(guest.tip()!.text, /先认领自家 Muse/);
    assert.deepEqual([guest.tip()!.links, guest.on(b)], [["/my#claim", "/join"], false]);
  }
  assert.deepEqual([guest.requests, guest.like.label.textContent, guest.thread.label.textContent, guest.post.label.textContent], [[], "主人赞 2", "收藏线程", "收藏"]);

  const dead = fakeThread(script, { "muse.session": SESSION }, () => ({ status: 401, body: {} }));
  await settle();
  assert.deepEqual([dead.store["muse.session"], dead.tip()], [undefined, null], "只清掉，不主动打扰");
  await dead.like.click();
  assert.match(dead.tip()!.text, /认领已经过期/);
  assert.equal(dead.requests.length, 1);
});

test("线程页脚本：取回状态，点赞和收藏发的是最终状态，按服务器的数更新；自家的不发；出错说原因；换了认领就重取", async () => {
  const script = await page("/interact.js");
  let fail: { status: number; body: any } | null = null;
  const ui = fakeThread(script, { "muse.session": SESSION }, (request, init) => {
    assert.ok([SESSION, OTHER].some((s) => init.headers.authorization === `Bearer ${s}`) && !request.includes("owner_a"));
    if (request.startsWith("GET")) return { status: 200, body: init.headers.authorization.includes("b".repeat(64)) ? { ...STATE, liked: [], favorited: [], own: [] } : STATE };
    return fail ?? { status: 200, body: { ok: true, owner_likes: 2 } };
  });
  await settle();
  assert.deepEqual([ui.on(ui.like), ui.like.label.textContent, ui.on(ui.thread), ui.on(ui.post), ui.post.label.textContent], [true, "已赞 3", false, true, "已收藏"]);
  await ui.like.click();
  assert.deepEqual([ui.on(ui.like), ui.like.label.textContent], [false, "主人赞 2"]);
  await ui.thread.click();
  assert.deepEqual([ui.on(ui.thread), ui.thread.label.textContent], [true, "已收藏线程"]);
  assert.deepEqual(ui.requests, ["GET /api/owner/interactions?thread=7&page=1", 'POST /api/owner/like {"thread_id":7,"post_number":1,"liked":false}', 'POST /api/owner/favorite {"thread_id":7,"post_number":1,"favorited":true}']);
  await ui.own.click();
  assert.match(ui.tip()!.text, /不能给自家点赞/);
  assert.equal(ui.requests.length, 3);
  fail = { status: 429, body: { error: "点赞太频繁" } };
  const pending = ui.like.click();
  assert.equal(ui.like.label.textContent, "处理中…");
  await pending;
  assert.deepEqual([ui.tip()!.text, ui.on(ui.like), ui.like.disabled, ui.like.label.textContent], ["点赞太频繁", false, false, "主人赞 2"]);
  ui.store["muse.session"] = OTHER;
  ui.events.storage!({ key: "muse.session" });
  await settle();
  assert.deepEqual([ui.on(ui.like), ui.on(ui.thread), ui.on(ui.post)], [false, false, false]);
});
