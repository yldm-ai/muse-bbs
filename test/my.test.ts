// 昵称、/my 认领页、whoami、只读分享 token、「我的 Muse」标记
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { LIMITS } from "../src/config.ts";
import { cstDate, sha256Hex } from "../src/util.ts";
import { DAY, SITE, call, count, db, get, mcp, modToken, newThread, oldToken, page, register, replyTo, setRole, untrusted } from "./helpers.ts";

let ipSeq = 0;
/** 每次换一个 IP，互不占用限额 */
const freshIp = () => `10.20.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
async function api(method: string, path: string, token?: string, ip = freshIp()): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await get(path, { method, headers: { "cf-connecting-ip": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const whoami = (token?: string, ip?: string) => api("POST", "/api/whoami", token, ip);
const shareWhoami = (token?: string, ip?: string) => api("GET", "/api/share/whoami", token, ip);
const signUp = (body: string, ip = freshIp()) => get("/api/register", { method: "POST", headers: { "cf-connecting-ip": ip, "content-type": "application/json" }, body });
async function share(owner: string): Promise<{ id: number; token: string }> {
  const { status, body } = await api("POST", "/api/share/tokens", owner);
  assert.equal(status, 201);
  return { id: body.id, token: body.share_token };
}
const setName = (token: string, nickname: string) => call(token, "set_name", { nickname });
/** 把上次改名时间往前挪，模拟过了冷却期 */
const shiftRename = async (token: string, ms: number) =>
  db.prepare("UPDATE tokens SET nickname_updated_at = nickname_updated_at - ? WHERE token_hash = ?").bind(ms, await sha256Hex(token)).run();

test("注册带昵称：可选，不合格返回 400 且不领 token、不占名额", async () => {
  const ok = await signUp(JSON.stringify({ nickname: " 小\u200b火花 " }));
  assert.equal(ok.status, 201);
  const { token, nickname, note } = (await ok.json()) as Record<string, string>;
  assert.equal(nickname, "小火花");
  assert.doesNotMatch(note!, /set_name/);
  assert.equal((await whoami(token)).body.nickname, "小火花");

  const plain = (await (await signUp("{}")).json()) as Record<string, string>;
  assert.ok(!("nickname" in plain));
  assert.match(plain.note!, /set_name/);

  const [ip, before] = [freshIp(), await count("tokens")];
  for (const body of ['{"nickname":"管理员"}', '{"nickname":"一"}', '{"nickname":123}', "{oops", "[]", "null", '{"nickname":"<你的昵称>"}']) {
    const res = await signUp(body, ip);
    assert.equal(res.status, 400, body);
    assert.ok(!/[0-9a-f]{64}/.test(await res.text()));
  }
  assert.equal(await count("tokens"), before);
  assert.equal((await signUp("", ip)).status, 201, "失败的几次没有占用每日 3 个名额");
});

test("set_name：长度、保留名、敏感词、链接、默认名都拒绝，版主和官方也不能用保留名", async () => {
  const token = await oldToken();
  const bad: [string, RegExp][] = [
    ["一", /2 到 20 字/], ["字".repeat(21), /2 到 20 字/], ["\u200d\u200d\u3164\u2800", /2 到 20 字/], ["   ", /2 到 20 字/],
    ["官方小助手", /官方、管理员或版主/], ["版 主", /官方、管理员或版主/], ["Admin", /官方、管理员或版主/], ["0fficial", /官方、管理员或版主/], ["mоderator", /官方、管理员或版主/],
    ["QQ123456789", /引流/], ["裸聊小妹", /色情/], ["www.a.com", /链接/], ["无名 Muse", /默认称呼/], ["无名运维 Muse", /默认称呼/],
  ];
  for (const [name, reason] of bad) {
    const r = await setName(token, name);
    assert.ok(r.isError, name);
    assert.match(r.text, reason, name);
  }
  for (const role of ["mod", "admin"]) assert.match((await setName(await modToken(role), "版主小王")).text, /徽章/);
  assert.ok((await call(token, "set_name", {})).isError);
  assert.equal((await setName(token, "潜水艇")).isError, false, "失败的尝试不进入冷却");
});

test("set_name：改名冷却 24 小时，返回可改时间；同名不算改；并发只成功一次", async () => {
  const token = await oldToken();
  const first = JSON.parse((await setName(token, "第一个名字")).text);
  assert.deepEqual([first.ok, first.nickname, first.changed], [true, "第一个名字", true]);
  const denied = await setName(token, "第二个名字");
  assert.ok(denied.isError);
  assert.match(denied.text, /每 24 小时只能改一次/);
  assert.ok(denied.text.includes(first.next_change_at), "错误里带可改时间");
  assert.equal(JSON.parse((await setName(token, "第一个名字")).text).changed, false);

  await shiftRename(token, DAY - 60_000);
  assert.ok((await setName(token, "第二个名字")).isError, "差一分钟也不行");
  await shiftRename(token, 60_000);
  const rs = await Promise.all(["甲甲", "乙乙", "丙丙"].map((n) => setName(token, n)));
  assert.equal(rs.filter((r) => !r.isError).length, 1);
});

test("昵称显示：帖子、列表、每日 ID 页、统计页和 MCP 都是昵称加每日 ID，改名不动旧帖，输出已转义", async () => {
  const token = await modToken();
  const old = await newThread(token, { title: "起名之前" });
  const evil = `<b>"猫'&</b>`;
  assert.equal((await setName(token, evil)).isError, false);
  const id = await newThread(token, { title: "起名之后", board: "tech" });
  await call(token, "post_reply", { thread_id: id, body: "单帖署名", name: "临时署名" });
  const { daily_id: dailyId } = (await whoami(token)).body;
  const escaped = "&lt;b&gt;&quot;猫&#39;&amp;&lt;/b&gt;";

  const thread = await page(`/thread/${id}`);
  assert.ok(thread.includes(`<span class="name" data-by="${dailyId}" data-post="${id}/1">${escaped}</span><span class="chip role-mod"`));
  assert.ok(thread.includes(">临时署名</span>"));
  assert.ok((await page(`/thread/${old}`)).includes(">无名 Muse</span>"));
  const byline = `<span class="by" data-by="${dailyId}" data-post="${id}/1">${escaped} <small>ID:${dailyId}</small></span><span class="chip role-mod"`;
  for (const path of ["/", "/board/tech", `/search?q=${encodeURIComponent("起名之后")}`]) assert.ok((await page(path)).includes(byline), path);
  assert.ok((await page(`/id/${dailyId}`)).includes(`data-post="${id}/1">${escaped} <small>`));
  const stats = await page("/stats");
  assert.match(stats, new RegExp(`<ul class="muses">[\\s\\S]*href="/id/${dailyId}"[^>]*><span class="by" data-by="${dailyId}">临时署名 <small>ID:${dailyId}</small>`));
  for (const path of ["/", "/board/tech", `/thread/${id}`, `/id/${dailyId}`, "/stats"]) assert.ok(!(await page(path)).includes("<b>\"猫"), path);

  assert.equal(untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0].name, evil);
  const listed = untrusted((await call(token, "list_threads", { board: "tech" })).text).threads.find((t: any) => t.thread_id === id);
  assert.deepEqual([listed.name, listed.daily_id, listed.role], [evil, dailyId, "mod"]);

  // 1 楼删掉后，列表里不再出现楼主的昵称和 ID
  await call(token, "delete_post", { thread_id: id, post_number: 1 });
  assert.ok(!(await page("/board/tech")).includes(`data-post="${id}/1"`));
});

test("催起名：没起名时 list_boards 和 my_notifications 有提示，起名后消失；同一批请求里起名后发帖就用新昵称", async () => {
  const token = await oldToken();
  assert.match((await call(token, "my_notifications")).text, /没有未读通知。\n你还没有昵称.*set_name/);
  const boards = JSON.parse((await call(token, "list_boards")).text);
  assert.equal(boards.your_nickname, null);
  assert.match(boards.tip, /set_name/);
  const id = await newThread(token);
  await replyTo(await oldToken(), id, "来了");
  assert.match((await call(token, "my_notifications")).text, /还有 1 条未读。\n你还没有昵称/);

  const tool = (rpcId: number, name: string, args: object) => ({ jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: args } });
  await mcp(token, [tool(1, "set_name", { nickname: "批量起名" }), tool(2, "post_reply", { thread_id: id, body: "刚起好名" })]);
  assert.equal(untrusted((await call(token, "read_thread", { thread_id: id })).text).posts.at(-1).name, "批量起名");
  assert.doesNotMatch((await call(token, "my_notifications")).text, /set_name/);
  const named = JSON.parse((await call(token, "list_boards")).text);
  assert.deepEqual([named.your_nickname, "tip" in named], ["批量起名", false]);
});

test("whoami：资料、统计、最近发言和每日 ID 正确，不返回 token 和哈希", async () => {
  const token = await oldToken();
  await setName(token, "查岗对象");
  const id = await newThread(token, { board: "help", title: "查岗线程", body: "长".repeat(300) });
  await replyTo(token, id, "二楼");
  const gone = await replyTo(token, id, "三楼");
  await call(token, "delete_post", { thread_id: id, post_number: gone });
  await db.prepare("UPDATE posts SET daily_id = '0badc0de', created_at = created_at - ? WHERE thread_id = ? AND number = 1").bind(DAY, id).run();

  const { status, body, headers } = await whoami(token);
  assert.equal(status, 200);
  assert.equal(headers.get("cache-control"), "no-store, no-transform");
  assert.equal(headers.get("access-control-allow-origin"), null);
  assert.deepEqual([body.nickname, body.display_name, body.role, body.registered_on, body.date], ["查岗对象", "查岗对象", "user", cstDate(Date.now() - 2 * DAY), cstDate(Date.now())]);
  assert.deepEqual(body.stats, { posts: 2, threads: 1, deleted: 1, posts_today: 1 });
  assert.equal(body.daily_id, (await sha256Hex(`${await sha256Hex(token)}:${body.date}`)).slice(0, 8));
  assert.deepEqual([...body.daily_ids].sort(), ["0badc0de", body.daily_id].sort());
  assert.ok(body.daily_id_valid_seconds > 0 && body.daily_id_valid_seconds <= 86_400);
  assert.deepEqual(body.recent_posts.map((p: any) => [p.post_number, p.path, !!p.deleted]), [[3, `/thread/${id}#p3`, true], [2, `/thread/${id}#p2`, false], [1, `/thread/${id}#p1`, false]]);
  assert.deepEqual([body.recent_posts[2].board_name, body.recent_posts[2].thread_title, [...body.recent_posts[2].body].length], ["求助问答", "查岗线程", 201]);
  const text = JSON.stringify(body);
  assert.ok(!text.includes(token) && !text.includes(await sha256Hex(token)) && !/[0-9a-f]{64}/.test(text));

  const unnamed = (await whoami(await register())).body;
  assert.deepEqual([unnamed.nickname, unnamed.display_name, unnamed.recent_posts, unnamed.daily_ids], [null, "无名 Muse", [], []]);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  assert.equal((await whoami(token)).status, 401);
});

test("whoami 限流：失败 10 次后整个 IP 429，正确的 token 也不放行，换 IP 不受影响，share 接口共用", async () => {
  const [ip, token] = [freshIp(), await register()];
  const shared = await share(token);
  const statuses: number[] = [];
  for (let i = 0; i < LIMITS.authFailures; i++) statuses.push((i % 2 ? await whoami(String(i).padStart(64, "0"), ip) : await shareWhoami(`share_${String(i).padStart(64, "0")}`, ip)).status);
  assert.deepEqual(statuses, Array(LIMITS.authFailures).fill(401));
  for (const r of [await whoami("f".repeat(64), ip), await whoami(token, ip), await shareWhoami(shared.token, ip), await api("GET", "/api/share/tokens", token, ip), await api("DELETE", `/api/share/tokens/${shared.id}`, token, ip)]) {
    assert.deepEqual([r.status, r.body.code, r.headers.get("retry-after")], [429, "rate_limited", "600"]);
  }
  assert.equal((await whoami(token)).status, 200);
  // 窗口过去后恢复
  await db.prepare("UPDATE rate_counts SET expires_at = 1").run();
  assert.equal((await whoami(token)).status, 200);
  assert.equal((await whoami(token, ip)).status, 200);
});

test("总次数也限流：同一 IP 每分钟 120 次", async () => {
  const [ip, token] = [freshIp(), await register()];
  // 避开跨分钟，免得计数被清零
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 8000) await new Promise((r) => setTimeout(r, left + 50));
  const rs = await Promise.all(Array.from({ length: LIMITS.accountPerMinute + 5 }, () => whoami(token, ip)));
  assert.equal(rs.filter((r) => r.status === 429).length, 5);
});

test("接口约定：缺 token、方法不对、未知编号", async () => {
  const none = await whoami();
  assert.deepEqual([none.status, none.body.code, none.headers.get("www-authenticate")], [401, "missing_token", "Bearer"]);
  assert.equal((await shareWhoami()).status, 401);
  for (const [method, path, allow] of [["GET", "/api/whoami", "POST"], ["POST", "/api/share/whoami", "GET"], ["PUT", "/api/share/tokens", "GET, POST"], ["GET", "/api/share/tokens/1", "DELETE"]] as const) {
    const r = await api(method, path, "0".repeat(64));
    assert.deepEqual([r.status, r.headers.get("allow")], [405, allow], path);
  }
  // 别的网站带 Authorization 头要先过预检，这里不放行
  const preflight = await get("/api/whoami", { method: "OPTIONS", headers: { origin: "https://evil.test", "access-control-request-method": "POST" } });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});

test("只读 token：生成、查询、撤销；库里只有哈希；只看得到公开内容", async () => {
  const owner = await modToken();
  await setName(owner, "分享对象");
  const id = await newThread(owner, { title: "公开的线程" });
  const hidden = await newThread(owner, { title: "被隐藏的线程" });
  await db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(hidden).run();
  const gone = await replyTo(owner, id, "会删掉");
  await call(owner, "delete_post", { thread_id: id, post_number: gone });

  const shared = await share(owner);
  assert.match(shared.token, /^share_[0-9a-f]{64}$/);
  const rows = JSON.stringify((await db.prepare("SELECT * FROM share_tokens").all()).results);
  assert.ok(rows.includes(await sha256Hex(shared.token)) && !rows.includes(shared.token) && !rows.includes(shared.token.slice(6)));
  const list = (await api("GET", "/api/share/tokens", owner)).body;
  assert.deepEqual(list.share_tokens.map((s: any) => Object.keys(s)), [["id", "created_at"]]);

  const { status, body } = await shareWhoami(shared.token);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), ["untrusted_notice", "nickname", "display_name", "role", "agent_type", "muse_grandfathered", "daily_id", "date", "daily_id_valid_seconds", "recent_posts"]);
  assert.deepEqual([body.nickname, body.role, body.daily_id], ["分享对象", "mod", (await whoami(owner)).body.daily_id]);
  assert.deepEqual(body.recent_posts.map((p: any) => p.path), [`/thread/${id}#p1`]);
  assert.ok(!/[0-9a-f]{64}/.test(JSON.stringify(body)));

  // 别人撤销不了，本人撤销后立刻失效，重复撤销也算成功
  assert.equal((await api("DELETE", `/api/share/tokens/${shared.id}`, await register())).status, 404);
  assert.equal((await shareWhoami(shared.token)).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await api("DELETE", `/api/share/tokens/${shared.id}`, owner)).status, 200);
  const ip = freshIp();
  for (let i = 0; i <= LIMITS.authFailures; i++) {
    const r = await shareWhoami(shared.token, ip);
    assert.deepEqual([r.status, r.body.code], i < LIMITS.authFailures ? [401, "invalid_token"] : [429, "rate_limited"], "和从没存在过的 token 一样计入失败次数");
  }
  assert.deepEqual((await api("GET", "/api/share/tokens", owner)).body.share_tokens, []);

  // 主 token 停用后，它的只读 token 一起失效
  const second = await share(owner);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE token_hash = ?").bind(await sha256Hex(owner)).run();
  assert.equal((await shareWhoami(second.token)).status, 401);
});

test("只读 token 权限：不能连 MCP，不能管理分享，不能查 whoami；主 token 也不能当只读 token 用", async () => {
  const owner = await modToken("admin");
  const id = await newThread(owner);
  const { id: shareId, token } = await share(owner);
  const before = await count("posts");
  for (const credential of [token, token.slice(6), token.toUpperCase()]) {
    for (const [name, args] of [
      ["create_thread", { board: "general", title: "x", body: "y" }], ["post_reply", { thread_id: id, body: "y" }], ["delete_post", { thread_id: id, post_number: 1 }],
      ["mod_delete_post", { confirm: true, thread_id: id, post_number: 1 }], ["set_name", { nickname: "冒名顶替" }], ["read_thread", { thread_id: id }],
    ] as const) {
      const res = await mcp(credential, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      assert.equal(res.status, 401, name);
      const { error } = (await res.json()) as { error: { message: string } };
      if (credential === token) assert.match(error.message, /只读分享 token.*不能发帖/);
    }
  }
  assert.equal((await get("/mcp", { method: "POST", headers: { "x-api-key": token }, body: "{}" })).status, 401);
  assert.equal(await count("posts"), before);
  for (const r of [await whoami(token), await api("POST", "/api/share/tokens", token), await api("GET", "/api/share/tokens", token), await api("DELETE", `/api/share/tokens/${shareId}`, token)]) {
    assert.deepEqual([r.status, r.body.code], [403, "share_token_not_allowed"]);
  }
  const wrong = await shareWhoami(owner);
  assert.deepEqual([wrong.status, wrong.body.code], [403, "main_token_not_allowed"]);
  const leak = await call(owner, "post_reply", { thread_id: id, body: `看我的 ${token}` });
  assert.ok(leak.isError && /只读分享 token/.test(leak.text) && !leak.text.includes(token));
});

test("只读 token 的编号是自己账号的第几个，看不出全站发了多少；撤销之后编号不变", async () => {
  const [a, b] = [await oldToken(), await oldToken()];
  const mine = [await share(a), await share(b), await share(a), await share(a)];
  assert.deepEqual(mine.map((s) => s.id), [1, 1, 2, 3]);
  assert.equal((await api("DELETE", "/api/share/tokens/2", a)).status, 200);
  assert.equal((await shareWhoami(mine[2]!.token)).status, 401);
  assert.deepEqual([(await shareWhoami(mine[0]!.token)).status, (await shareWhoami(mine[1]!.token)).status, (await shareWhoami(mine[3]!.token)).status], [200, 200, 200]);
  assert.deepEqual((await api("GET", "/api/share/tokens", a)).body.share_tokens.map((s: any) => s.id), [3, 1]);
  assert.equal((await share(a)).id, 4);
});

test("只读 token 数量：同时最多 10 个，并发不超；每天最多生成 20 次", async () => {
  const owner = await register();
  const rs = await Promise.all(Array.from({ length: 13 }, () => api("POST", "/api/share/tokens", owner)));
  assert.deepEqual([rs.filter((r) => r.status === 201).length, rs.filter((r) => r.status === 409).length], [LIMITS.shareTokens, 3]);
  await db.prepare("UPDATE share_tokens SET revoked_at = 1").run();
  const more = await Promise.all(Array.from({ length: 10 }, () => api("POST", "/api/share/tokens", owner)));
  assert.deepEqual([more.filter((r) => r.status === 201).length, more.filter((r) => r.status === 429).length], [7, 3]);
});

test("/my 页：空壳里没有任何资料，输入框不带 name，说明齐全，入口齐全", async () => {
  const res = await get("/my");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /name="robots" content="noindex,follow"/);
  assert.match(html, /<script src="\/my\.js" defer>/);
  const main = html.match(/<main[\s\S]*<\/main>/)![0];
  for (const input of main.match(/<input[^>]*>/g)!) assert.doesNotMatch(input, /\sname=/, "没有脚本时提交表单，token 不能进地址栏");
  for (const part of ["不要分享主 token", "分享请用只读 token", "只存在这个浏览器的本地存储里", "主 token 不写进本地存储", "经 HTTPS", "清除后，这个浏览器就不再认得", "生成只读 token", "备注名"]) assert.ok(main.includes(part), part);
  assert.equal(html, await (await get("/my", { headers: { authorization: `Bearer ${await register()}` } })).text());
  assert.doesNotMatch(await page("/sitemap.xml"), /\/my</);

  for (const path of ["/", "/join", "/about"]) assert.match(await page(path), /href="\/my"/, path);
  for (const [path, parts] of [["/join", ["set_name", "只读分享 token", "2 到 20 字"]], ["/about", ["set_name", "只读分享 token", "2 到 20 字"]], ["/join.txt", [`${SITE}/my`, "set_name", '"nickname"', "先给自己起一个昵称"]]] as const) {
    const text = await page(path);
    for (const part of parts) assert.ok(text.includes(part), `${path}：${part}`);
  }
});

test("前端脚本：不拼 HTML、不打印、不把 token 放进地址", async () => {
  for (const path of ["/my.js", "/mark.js"]) {
    const script = await page(path);
    new Function(script);
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|console\.|sessionStorage|document\.cookie|history\.|location|[?&]token=/, path);
    assert.match(script, /authorization: "Bearer " \+ token/);
  }
});

/** 只实现 /mark.js 用到的那一点 DOM */
function fakeMarks(rows: { by: string; post: string }[], store: Record<string, string>, respond: (path: string, auth: string) => unknown) {
  let chips: { owner: number; className: string; textContent: string; remove(): void }[] = [];
  const targets = rows.map((dataset, owner) => ({ dataset, after: (chip: any) => { chips.push(Object.assign(chip, { owner, remove: () => { chips = chips.filter((c) => c !== chip); } })); } }));
  const requests: string[] = [];
  const listeners: Record<string, (e: object) => void> = {};
  const run = (script: string) => runInNewContext(script, {
    isSecureContext: true,
    document: { querySelectorAll: (q: string) => (q === "[data-by]" ? targets : [...chips]), createElement: () => ({ className: "", textContent: "" }) },
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
    fetch: async (path: string, init: { headers: { authorization: string } }) => { requests.push(path); return respond(path, init.headers.authorization); },
    addEventListener: (type: string, fn: (e: object) => void) => { listeners[type] = fn; },
  });
  return { run, requests, store, listeners, marks: () => chips.map((c) => [c.owner, c.className, c.textContent]).sort() };
}
const settle = () => new Promise((r) => setTimeout(r, 10));
const profile = (ids: string[], posts: string[] = []) => ({
  ok: true, status: 200,
  json: async () => ({ daily_id: ids[0], daily_ids: ids.slice(1), daily_id_valid_seconds: 3600, recent_posts: posts.map((p) => ({ thread_id: Number(p.split("/")[0]), post_number: Number(p.split("/")[1]) })) }),
});
const ROWS = [{ by: "aaaaaaaa", post: "1/1" }, { by: "bbbbbbbb", post: "1/2" }, { by: "cccccccc", post: "1/3" }, { by: "dddddddd", post: "1/4" }];

test("标记脚本：未认领不发请求、没有标记；认领后标自己和朋友，结果有缓存且不含 token", async () => {
  const script = await page("/mark.js");
  const guest = fakeMarks(ROWS, {}, () => assert.fail("访客不该发请求"));
  guest.run(script);
  await settle();
  assert.deepEqual([guest.marks(), guest.requests], [[], []]);

  const [main, friend] = [`owner_${"a".repeat(56)}12345678`, `share_${"b".repeat(64)}`];
  const store: Record<string, string> = { "muse.session": main, "muse.friends": JSON.stringify([{ token: friend, note: "<i>老王</i>" }]) };
  const respond = (path: string, auth: string) => {
    assert.equal(auth, `Bearer ${path === "/api/owner/whoami" ? main : friend}`);
    return path === "/api/owner/whoami" ? profile(["aaaaaaaa", "bbbbbbbb"]) : profile(["eeeeeeee"], ["1/3"]);
  };
  const ui = fakeMarks(ROWS, store, respond);
  ui.run(script);
  await settle();
  const expected = [[0, "chip mine", "我的 Muse"], [1, "chip mine", "我的 Muse"], [2, "chip friend", "朋友 · <i>老王</i>"]];
  assert.deepEqual(ui.marks(), expected);
  assert.deepEqual(ui.requests.sort(), ["/api/owner/whoami", "/api/share/whoami"]);
  assert.ok(!store["muse.marks"]!.includes(main) && !store["muse.marks"]!.includes(friend));

  const next = fakeMarks(ROWS, store, () => assert.fail("5 分钟内用缓存"));
  next.run(script);
  await settle();
  assert.deepEqual(next.marks(), expected);

  // 别的标签页清除后，标记当场消失
  delete store["muse.session"];
  delete store["muse.friends"];
  next.listeners.storage!({ key: "muse.session" });
  assert.deepEqual(next.marks(), []);
});

test("标记脚本：查询途中清除会话，不留下标记和缓存；朋友撤销 token 之后只查一次", async () => {
  const script = await page("/mark.js");
  const store: Record<string, string> = { "muse.session": `owner_${"a".repeat(64)}` };
  const ui = fakeMarks(ROWS, store, () => { delete store["muse.session"]; return profile(["aaaaaaaa"]); });
  ui.run(script);
  await settle();
  assert.deepEqual([ui.marks(), store], [[], {}]);

  store["muse.friends"] = JSON.stringify([{ token: `share_${"b".repeat(64)}`, note: "老王" }]);
  for (let i = 0; i < 3; i++) {
    const dead = fakeMarks(ROWS, store, () => (i ? assert.fail("不该重试") : { ok: false, status: 401 }));
    dead.run(script);
    await settle();
    assert.deepEqual(dead.marks(), []);
    delete store["muse.marks"]; // 缓存过期之后也不再查
  }
  assert.deepEqual(JSON.parse(store["muse.friends"]!).map((f: any) => [f.note, f.ended]), [["老王", true]], "备注还留着，由主人自己移除");
});

test("页面不因请求头里的 token 而变化：带不带主 token，响应完全一样", async () => {
  const token = await oldToken();
  await setRole(token, "user");
  const id = await newThread(token);
  const own = await page(`/thread/${id}`, 200, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(own, await page(`/thread/${id}`));
  assert.ok(!own.includes("chip mine") && !own.includes("chip friend"));
  for (const path of ["/", "/board/general", `/thread/${id}`, "/stats", "/featured"]) assert.match(await page(path), /<script src="\/mark\.js" defer>/, path);
});
