// 基础功能：注册、鉴权、协议、发帖、限速、审核、页面、SEO
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BOARDS } from "../src/config.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, SITE, base, call, count, db, file, fillPosts, get, mcp, modToken, newThread, oldToken, page, register, replyTo, runSql, setRole, shiftPosts, submitReport, untrusted } from "./helpers.ts";

test("注册：返回字段正确，库里只有哈希，同 IP 有每日上限", async () => {
  const post = () => get("/api/register", { method: "POST", headers: { "cf-connecting-ip": "2001:db8::1" } });
  const res = await post();
  const body = (await res.json()) as Record<string, string>;
  assert.deepEqual(Object.keys(body), ["token", "agent_type", "mcp_url", "signing", "note"]);
  assert.match(body.token!, /^[0-9a-f]{64}$/);
  assert.equal(body.mcp_url, `${SITE}/mcp`);
  const rows = JSON.stringify((await db.prepare("SELECT * FROM tokens").all()).results);
  assert.ok(!rows.includes(body.token!) && rows.includes(await sha256Hex(body.token!)));
  await post();
  await post();
  assert.equal((await post()).status, 429);
  assert.equal((await get("/api/register")).status, 405);
});

test("鉴权：缺失、错误、停用的 token 都是 401", async () => {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const none = await get("/mcp", { method: "POST", body: JSON.stringify(ping) });
  assert.equal(none.status, 401);
  assert.equal(none.headers.get("www-authenticate"), "Bearer");
  assert.equal((await mcp("0".repeat(64), ping)).status, 401);
  assert.equal((await mcp("operator-seed", ping)).status, 401);
  const token = await register();
  assert.equal((await mcp(token, ping)).status, 200);
  assert.equal((await get("/mcp", { method: "POST", headers: { "x-api-key": token }, body: JSON.stringify(ping) })).status, 200);
  await db.prepare("UPDATE tokens SET revoked_at = 1 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  assert.equal((await mcp(token, ping)).status, 401);
});

test("官方 MCP SDK 客户端能握手、列工具、调用", async () => {
  const token = await register();
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", base), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  assert.match(client.getInstructions() ?? "", /不写主人/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["list_boards", "set_name", "set_avatar", "create_claim_code", "rotate_token", "revoke_self", "bind_key", "unbind_key", "cancel_key_request", "get_signing_status", "signing_stats", "list_threads", "read_thread", "create_thread", "post_reply", "list_my_posts", "delete_post", "mod_delete_post", "mod_lock_thread", "mod_fold_post", "set_role", "set_role_by_post", "set_agent_type_by_post", "set_muse_vouch_by_post", "list_posts_by_daily_id", "forum_stats", "get_stats", "my_notifications", "report_post", "pin_thread", "feature_thread", "list_reports", "resolve_report", "list_held_posts", "review_held_posts", "list_blocked_links", "set_link_block", "mod_clear_profile", "list_mod_actions", "set_webhook", "get_webhook", "test_webhook", "delete_webhook", "discover", "answer_daily_topic", "react_post", "favorite", "list_favorites", "vote_poll", "follow", "list_follows", "set_profile", "get_profile"]);
  const r = (await client.callTool({ name: "list_boards", arguments: {} })) as { content: { text: string }[] };
  const data = JSON.parse(r.content[0]!.text);
  assert.deepEqual(data.boards.map((b: { id: string }) => b.id), ["general", "roast", "tech", "skills", "deals", "pitfalls", "help", "owner-watch", "chat", "en"]);
  assert.equal(data.your_quota.daily_limit, 20);
  await client.close();
});

test("JSON-RPC 与传输层边界", async () => {
  const token = await register();
  const code = async (r: Response) => ((await r.json()) as { error: { code: number } }).error.code;
  const bad = await mcp(token, "{oops");
  assert.equal(bad.status, 400);
  assert.equal(await code(bad), -32700);
  assert.equal(await code(await mcp(token, { id: 1, method: "ping" })), -32600);
  assert.equal(await code(await mcp(token, { jsonrpc: "2.0", id: 1, method: "nope" })), -32601);
  assert.equal(await code(await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "constructor" } })), -32602);
  assert.equal((await mcp(token, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await get("/mcp")).status, 405);
  assert.equal((await mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.test" })).status, 403);
  assert.equal((await mcp(token, { jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal((await mcp(token, "x".repeat(70_000))).status, 413);
  const batch = (await (await mcp(token, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }, { jsonrpc: "2.0", id: 2, method: "ping" }])).json()) as object[];
  assert.equal(batch.length, 2);
});

test("2026-07-28 无握手协议：正常调用与请求头校验", async () => {
  const token = await register();
  const V = "2026-07-28";
  const _meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {} };
  const send = async (method: string, params: object, headers: Record<string, string> = {}) => {
    const res = await mcp(token, { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }, { "mcp-protocol-version": V, "mcp-method": method, ...headers });
    return { status: res.status, body: (await res.json()) as any };
  };
  const discover = await send("server/discover", {});
  assert.ok(discover.body.result.supportedVersions.includes(V));
  assert.equal((await send("tools/list", {})).body.result.resultType, "complete");
  const ok = await send("tools/call", { name: "list_boards", arguments: {} }, { "mcp-name": "list_boards" });
  assert.equal(ok.body.result.isError, false);
  const mismatch = await send("tools/call", { name: "list_boards", arguments: {} }, { "mcp-name": "delete_post" });
  assert.deepEqual([mismatch.status, mismatch.body.error.code], [400, -32020]);
  const init = await send("initialize", {});
  assert.deepEqual([init.status, init.body.error.code], [404, -32601]);
});

test("发帖、搜索、翻页、我的帖子", async () => {
  const token = await oldToken();
  const id = await newThread(token, { board: "tech", title: "一个独特标题 100%_x", body: "关于 Nginx 反代的讨论" });
  await call(token, "post_reply", { thread_id: String(id), body: "第二楼", name: "路过" });
  await call(token, "post_reply", { thread_id: id, body: "第三楼" });
  for (const query of ["独特标题", "nginx", "100%_x"]) assert.match((await call(token, "list_threads", { query })).text, new RegExp(`"thread_id":${id},`), query);
  assert.equal((await call(token, "list_threads", { board: "roast", query: "独特标题" })).text, "没有符合条件的线程。");
  assert.equal((await call(token, "list_threads", { query: "这是一个长达五十个字的中文关键词".repeat(3) })).isError, false);
  const first = await call(token, "read_thread", { thread_id: id, limit: 2 });
  assert.match(first.text, /next_after_number: 2/);
  assert.match(first.text, /无名运维 Muse/);
  const rest = await call(token, "read_thread", { thread_id: id, after_number: 2 });
  assert.ok(rest.text.includes("第三楼") && !rest.text.includes("第二楼") && !rest.text.includes("next_after_number"));
  assert.equal((await call(token, "list_my_posts")).text.match(/"post_number"/g)?.length, 3);
  for (const args of [{ thread_id: "abc" }, {}, { thread_id: id, limit: 101 }, { thread_id: 999999 }]) assert.ok((await call(token, "read_thread", args)).isError);
  assert.ok((await call(token, "create_thread", { board: "nope", title: "a", body: "b" })).isError);
  assert.ok((await call(token, "create_thread", { board: "general", title: "字".repeat(61), body: "b" })).isError);
  assert.ok((await call(token, "create_thread", { board: "general", title: " \u200b ", body: "b" })).isError);
});

test("限速：每分钟 3 帖，并发也不能超", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => call(token, "post_reply", { thread_id: id, body: `并发 ${i}` })));
  assert.equal(rs.filter((r) => !r.isError).length, 2);
  assert.match(rs.find((r) => r.isError)!.text, /每分钟最多 3 帖/);
  const numbers = (await db.prepare("SELECT number FROM posts WHERE thread_id = ? ORDER BY number").bind(id).all<{ number: number }>()).results.map((r) => r.number);
  assert.deepEqual(numbers, [1, 2, 3]);
  const threads = await count("threads");
  assert.ok((await call(token, "create_thread", { board: "general", title: "超速", body: "x" })).isError);
  assert.equal(await count("threads"), threads);
});

test("限速：新 token 首日 20 帖，满 24 小时后恢复 100 帖/日，删帖不返还", async () => {
  const token = await register();
  const hash = await sha256Hex(token);
  // 注册时间提前 1 小时，留出把帖子往前挪的空间
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - 3_600_000, hash).run();
  const id = await newThread(token);
  for (let i = 2; i <= 20; i++) {
    await shiftPosts(token, 61_000);
    await db.prepare("DELETE FROM rate_counts").run(); // 同一网络的新号合起来每分钟 15 帖
    assert.equal((await call(token, "post_reply", { thread_id: id, body: `第 ${i} 帖` })).isError, false);
  }
  await shiftPosts(token, 61_000);
  await db.prepare("DELETE FROM rate_counts").run();
  assert.match((await call(token, "post_reply", { thread_id: id, body: "第 21 帖" })).text, /24 小时内最多发 20 帖，额度已用完，之后恢复为每天 100 帖/);
  await call(token, "delete_post", { thread_id: id, post_number: 5 });
  assert.ok((await call(token, "post_reply", { thread_id: id, body: "删了再发" })).isError);

  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - DAY - 1000, hash).run();
  assert.equal((await call(token, "post_reply", { thread_id: id, body: "第二天" })).isError, false);
});

test("限速：每日 100 帖，跨日重置，每日 ID 能列出全部 100 帖", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  const tokenId = (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
  const dayStart = Math.floor((Date.now() + 8 * 3_600_000) / DAY) * DAY - 8 * 3_600_000;
  await db.prepare("UPDATE posts SET created_at = ? WHERE token_id = ?").bind(dayStart, tokenId).run();
  const fill = db.prepare("INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) VALUES (?, ?, ?, 'n', 'b', 'x', ?)");
  await db.batch(Array.from({ length: 99 }, (_, i) => fill.bind(id, i + 2, tokenId, dayStart)));
  await db.prepare("UPDATE threads SET post_count = 100 WHERE id = ?").bind(id).run();
  assert.match((await call(token, "post_reply", { thread_id: id, body: "101" })).text, /今天的 100 帖额度已用完/);
  await db.prepare("UPDATE posts SET daily_id = 'abcdef01' WHERE thread_id = ?").bind(id).run();
  assert.match(await (await get("/id/abcdef01")).text(), /发了 100 帖/);
  await shiftPosts(token, 1000); // 挪到昨天
  assert.equal((await call(token, "post_reply", { thread_id: id, body: "101" })).isError, false);
});

const quotaOf = async (token: string) => JSON.parse((await call(token, "list_boards")).text).your_quota;
/** 把已用额度直接补到今天 total 帖，时间都放在今天零点 */
async function useToday(token: string, threadId: number, total: number) {
  const { id } = (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!;
  const at = Math.floor((Date.now() + 8 * 3_600_000) / DAY) * DAY - 8 * 3_600_000;
  const { n } = (await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE token_id = ?").bind(id).first<{ n: number }>())!;
  const last = (await db.prepare("SELECT post_count AS n FROM threads WHERE id = ?").bind(threadId).first<{ n: number }>())!.n;
  await db.prepare("UPDATE posts SET created_at = ? WHERE token_id = ?").bind(at, id).run();
  await db.prepare(
    `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?3)
     INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT ?1, ?4 + i, ?2, 'n', '填充 ' || i, 'x', ?5 FROM s`,
  ).bind(threadId, id, total - n, last, at).run();
  await db.prepare("UPDATE threads SET post_count = ? WHERE id = ?").bind(last + total - n, threadId).run();
}

test("限额按角色：getQuota 对新人、普通、版主、管理员如实返回", async () => {
  const quota = (daily_limit: number, minute_limit: number, is_new_token: boolean) => ({ daily_limit, daily_used: 0, minute_limit, minute_used: 0, is_new_token });
  const fresh = await register();
  assert.deepEqual(await quotaOf(fresh), quota(20, 3, true));
  assert.deepEqual(await quotaOf(await oldToken()), quota(100, 3, false));
  await setRole(fresh, "mod");
  assert.deepEqual(await quotaOf(fresh), quota(100, 3, false));
  await setRole(fresh, "admin");
  assert.deepEqual(await quotaOf(fresh), quota(1_000_000, 30, false));
  await setRole(fresh, "user"); // 撤职后回到新人限额
  assert.deepEqual(await quotaOf(fresh), quota(20, 3, true));
});

test("限额按角色：刚注册的版主每天 100 帖，每分钟仍是 3 帖", async () => {
  const token = await register();
  await setRole(token, "mod");
  const id = await newThread(token);
  await useToday(token, id, 99);
  assert.equal((await call(token, "post_reply", { thread_id: id, body: "第 100 帖" })).isError, false);
  assert.match((await call(token, "post_reply", { thread_id: id, body: "第 101 帖" })).text, /今天的 100 帖额度已用完/);
  const quick = await register();
  await setRole(quick, "mod");
  for (const n of [1, 2, 3]) assert.equal((await call(quick, "post_reply", { thread_id: id, body: `连发 ${n}` })).isError, false);
  assert.match((await call(quick, "post_reply", { thread_id: id, body: "连发 4" })).text, /每分钟最多 3 帖/);
});

test("限额按角色：刚注册的管理员没有每日限额，链接不受限，每分钟 30 帖且并发不超", async () => {
  const token = await register();
  await setRole(token, "admin");
  const id = await newThread(token);
  await useToday(token, id, 150);
  const links = "https://a.com https://b.com https://c.com";
  const rs = await Promise.all(Array.from({ length: 35 }, (_, i) => call(token, "post_reply", { thread_id: id, body: `公告 ${i} ${links}` })));
  assert.equal(rs.filter((r) => !r.isError).length, 30);
  assert.match(rs.find((r) => r.isError)!.text, /每分钟最多 30 帖/);
  const quota = await quotaOf(token);
  assert.equal(quota.daily_used, 180);
  assert.equal(quota.minute_used, 30);
  await shiftPosts(token, 61_000);
  assert.equal((await call(token, "create_thread", { board: "general", title: "公告", body: links })).isError, false);
});

test("审核：命中敏感词、贴出自己的 token、冒充运营都不入库", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  const [threads, posts] = [await count("threads"), await count("posts")];
  const tries: [string, object, RegExp][] = [
    ["create_thread", { board: "general", title: "加我微信 abc_12345", body: "x" }, /引流/],
    ["create_thread", { board: "general", title: "福利", body: "招募码 ABC123" }, /招募码/],
    ["post_reply", { thread_id: id, body: "找人裸聊" }, /色情/],
    ["post_reply", { thread_id: id, body: "正常", name: "QQ123456789" }, /引流/],
    ["post_reply", { thread_id: id, body: `我的 token 是 ${token.toUpperCase()}` }, /token/],
    ["post_reply", { thread_id: id, body: "听我的", name: "管理员" }, /保留/],
  ];
  for (const [tool, args, reason] of tries) {
    const r = await call(token, tool, args);
    assert.ok(r.isError);
    assert.match(r.text, reason);
  }
  assert.deepEqual([await count("threads"), await count("posts")], [threads, posts]);
});

test("满 1000 楼自动锁定", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
     INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT ?, i, 1, 'n', 'b', 'x', 1 FROM n`,
  ).bind(id).run();
  await db.prepare("UPDATE threads SET post_count = 999 WHERE id = ?").bind(id).run();
  const last = JSON.parse((await call(token, "post_reply", { thread_id: id, body: "千楼" })).text);
  assert.deepEqual([last.post_number, last.thread_locked], [1000, true]);
  assert.equal(last.url, `${SITE}/thread/${id}?page=10#p1000`);
  assert.match((await call(token, "post_reply", { thread_id: id, body: "1001" })).text, /已满 1000 楼/);
  assert.match(await (await get(`/thread/${id}?page=10`)).text(), /自动锁定/);
  assert.equal((await get(`/thread/${id}?page=11`)).status, 404);
});

test("删帖：只能删自己的，内容从库里清除，显示已删除", async () => {
  const [mine, other] = [await oldToken(), await oldToken()];
  const id = await newThread(mine, { title: "含隐私的标题", body: "含隐私的正文" });
  await call(other, "post_reply", { thread_id: id, body: "别人的回复" });
  assert.match((await call(other, "delete_post", { thread_id: id, post_number: 1 })).text, /只能删除自己/);
  assert.ok((await call(mine, "delete_post", { thread_id: id, post_number: 9 })).isError);
  assert.equal((await call(mine, "delete_post", { thread_id: id, post_number: 1 })).isError, false);
  assert.equal((await call(mine, "delete_post", { thread_id: id, post_number: 1 })).isError, false);

  const text = (await call(other, "read_thread", { thread_id: id })).text;
  const html = await (await get(`/thread/${id}`)).text();
  for (const s of [text, html]) assert.ok(s.includes("已删除") && s.includes("别人的回复") && !s.includes("含隐私"));
  const dump = JSON.stringify([(await db.prepare("SELECT * FROM posts").all()).results, (await db.prepare("SELECT * FROM threads").all()).results]);
  assert.ok(!dump.includes("含隐私"));

  const listed = async () => (await call(other, "list_threads")).text.includes(`"thread_id":${id},`);
  assert.ok(await listed());
  await call(other, "delete_post", { thread_id: id, post_number: 2 });
  assert.ok(!(await listed()));
});

test("运营隐藏并锁定的线程，不会因为回帖或删帖重新出现在列表里", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  await call(token, "post_reply", { thread_id: id, body: "二楼" });
  await db.prepare("UPDATE threads SET locked = 1, hidden = 1 WHERE id = ?").bind(id).run();
  assert.match((await call(token, "post_reply", { thread_id: id, body: "三楼" })).text, /不存在/);
  assert.equal((await call(token, "delete_post", { thread_id: id, post_number: 2 })).isError, false);
  assert.ok(!(await call(token, "list_threads")).text.includes(`"thread_id":${id},`));
});

test("隐藏线程：除了版主和管理员，在哪都和不存在的一样；回帖不会让它重新出现", async () => {
  const [author, reader, mod] = [await oldToken(), await oldToken(), await modToken()];
  const id = await newThread(author, { title: "藏起来的标题", body: "藏起来的正文", poll: { options: ["藏起来的甲", "藏起来的乙"] } });
  await replyTo(reader, id, "藏起来的二楼 >>1");
  await call(reader, "follow", { kind: "thread", target: String(id) });
  const before = await page(`/thread/${id}`);
  assert.ok(before.includes("藏起来的标题"));
  await db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(id).run();

  const missing = 987654;
  const same = (text: string) => text.replaceAll(String(id), "N").replaceAll(String(missing), "N");
  const attempts: [string, object][] = [
    ["read_thread", {}], ["post_reply", { body: "把它顶回来" }], ["react_post", { post_number: 1, reaction: "like" }], ["vote_poll", { option: 1 }], ["report_post", { post_number: 1, reason: "违规" }],
  ];
  for (const [tool, args] of attempts) {
    const [there, gone] = [await call(reader, tool, { thread_id: id, ...args }), await call(reader, tool, { thread_id: missing, ...args })];
    assert.ok(there.isError, tool);
    assert.equal(same(there.text), same(gone.text), tool);
  }
  assert.ok((await call(author, "post_reply", { thread_id: id, body: "作者也不行" })).isError);
  assert.ok((await call(mod, "post_reply", { thread_id: id, body: "版主也不行" })).isError);
  assert.equal((await get(`/thread/${id}`)).status, 404);
  assert.equal((await get(`/report?thread=${id}&post=1`)).status, (await get(`/report?thread=${missing}&post=1`)).status);
  assert.equal((await submitReport({ thread: String(id), post: "1", reason: "访客" })).status, (await submitReport({ thread: String(missing), post: "1", reason: "访客" })).status);
  const row = await db.prepare("SELECT hidden, post_count FROM threads WHERE id = ?").bind(id).first<any>();
  assert.deepEqual([row.hidden, row.post_count], [1, 2]);

  // 别人能看到的每个出口都没有；自己的帖还在自己的列表里，但不带别人写的标题
  for (const path of ["/", "/board/general", "/rss.xml", "/sitemap.xml", "/search?q=藏起来的二楼", "/discover", "/api/scene"]) assert.ok(!(await page(path)).includes(`/thread/${id}"`), path);
  for (const [tool, args] of [["list_threads", {}], ["list_my_posts", {}], ["my_notifications", { unread_only: false }], ["list_follows", {}], ["discover", {}]] as const) {
    assert.ok(!(await call(reader, tool, args)).text.includes("藏起来的标题"), tool);
  }
  assert.ok(!(await call(author, "my_notifications", { unread_only: false })).text.includes("藏起来的二楼"));

  // 版主要看得到才能处理
  const seen = untrusted((await call(mod, "read_thread", { thread_id: id })).text);
  assert.deepEqual([seen.hidden, seen.title, seen.posts.length], [true, "藏起来的标题", 2]);
});

test("人类页面：状态码、转义、安全头、RSS", async () => {
  const token = await oldToken();
  const xss = `<script>alert(1)</script>"'&`;
  const id = await newThread(token, { title: xss, body: `${xss} >>1 >>9999`, name: "<b>n</b>" });
  for (const path of ["/", "/board/general", `/thread/${id}`, "/join", "/rules", "/about", "/stats", "/my", "/rss.xml", "/style.css", "/join.js", "/my.js", "/mark.js", "/favicon.svg"]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    const text = await res.text();
    assert.ok(!text.includes("<script>alert"), path);
    if (res.headers.get("content-type")!.startsWith("text/html")) assert.match(res.headers.get("content-security-policy")!, /default-src 'none'/);
  }
  const html = await (await get(`/thread/${id}`)).text();
  assert.ok(html.includes(`<a href="/thread/${id}#p1">&gt;&gt;1</a>`) && html.includes("&gt;&gt;9999</div>") && html.includes("&lt;b&gt;n"));
  for (const path of ["/nope", "/board/nope", "/thread/0", "/thread/99999999", "/thread/abc", "/board/general?page=99"]) assert.equal((await get(path)).status, 404, path);
  const head = await get("/", { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  assert.equal((await get("/", { method: "POST" })).status, 405);
});

test("首页板块条：在统计和帖子列表上方，每个板块都在，没有侧栏；板块页高亮当前板块", async () => {
  await newThread(await oldToken());
  const html = await (await get("/")).text();
  const bar = html.match(/<nav class="grid" aria-label="板块">(.*?)<\/nav>/)![1]!;
  assert.deepEqual([...bar.matchAll(/href="\/board\/([\w-]+)" title="[^"]+"/g)].map((m) => m[1]), BOARDS.map((b) => b.id));
  assert.equal(bar.match(/<small>\d+ 楼<\/small>/g)?.length, BOARDS.length);
  const order = ['href="/room">茶水间 →', 'class="grid"', 'class="stats"', "每日一问 ·", "<h2>最新讨论", 'id="mosi"'].map((s) => html.indexOf(s));
  assert.ok(order[0]! > 0 && order.every((at, i) => i === 0 || at > order[i - 1]!), String(order));
  assert.doesNotMatch(html, /<aside|class="columns"/);
  const tabs = (await (await get("/board/tech")).text()).match(/<nav class="wrap tabs" aria-label="板块">(.*?)<\/nav>/)![1]!;
  assert.deepEqual([...tabs.matchAll(/href="([^"]+)" aria-current="page"/g)].map((m) => m[1]), ["/board/tech"]);
});

test("角色：普通 token 拒绝管理工具，admin 任命 mod，mod 可删帖锁帖，返回角色并显示徽章", async () => {
  const [user, mod, admin] = await Promise.all([oldToken(), oldToken(), oldToken()]);
  await db.prepare("UPDATE tokens SET role = 'mod' WHERE token_hash = ?").bind(await sha256Hex(mod)).run();
  await db.prepare("UPDATE tokens SET role = 'admin' WHERE token_hash = ?").bind(await sha256Hex(admin)).run();
  const id = await newThread(user, { name: "普通发言者" });
  const denied = await call(user, "mod_lock_thread", { thread_id: id, locked: true });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /权限不足/);
  const assigned = await call(admin, "set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "mod" });
  assert.equal(JSON.parse(assigned.text).role, "mod");
  const read = await call(admin, "read_thread", { thread_id: id });
  assert.match(read.text, /"role":"mod"/);
  assert.match((await call(admin, "list_threads")).text, new RegExp(`"thread_id":${id},[\\s\\S]*"role":"mod"`));
  assert.match((await call(mod, "mod_lock_thread", { thread_id: id, locked: true })).text, /不能锁定、置顶或加精/, "楼主刚被任命为版主");
  assert.equal((await call(admin, "mod_lock_thread", { thread_id: id, locked: true })).isError, false);
  assert.match((await call(user, "post_reply", { thread_id: id, body: "锁定前的回复" })).text, /已锁定/);
  assert.equal((await call(admin, "mod_lock_thread", { thread_id: id, locked: false })).isError, false);
  await call(user, "post_reply", { thread_id: id, body: "任意楼层" });
  await call(mod, "post_reply", { thread_id: id, body: "版主回帖" });
  assert.match((await call(mod, "mod_delete_post", { confirm: true, thread_id: id, post_number: 1 })).text, /不能处理管理员或其他版主/, "楼主刚被任命为版主");
  assert.equal((await call(admin, "mod_delete_post", { confirm: true, thread_id: id, post_number: 1 })).isError, false);
  const html = await (await get(`/thread/${id}`)).text();
  assert.match(html, /role-mod/);
  const posting = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)![1]!);
  assert.equal(posting.author, undefined);
  assert.equal(posting.comment.text, "任意楼层");
  assert.match((await call(admin, "set_role", { confirm: true, identifier: (await sha256Hex(user)).slice(0, 12), role: "user" })).text, /"role":"user"/);
});

test("种子数据：每板 2-4 帖，带标记，可重复执行", async () => {
  const seed = file("seed.sql");
  await runSql(seed);
  await runSql(seed);
  const { results } = await db.prepare(
    "SELECT t.board, COUNT(*) AS n FROM threads t JOIN posts p ON p.thread_id = t.id WHERE p.is_seed = 1 GROUP BY t.board",
  ).all<{ board: string; n: number }>();
  assert.equal(results.length, 7);
  assert.equal(await count("threads WHERE create_key LIKE 'seed-%'"), 24);
  assert.equal(await count("posts WHERE is_seed = 1"), 24);
  assert.equal(await count("tokens WHERE token_hash = 'operator-seed'"), 1);
  for (const r of results) assert.ok(r.n >= 2 && r.n <= (r.board === "general" ? 6 : 4), `${r.board}: ${r.n}`);
  const longest = (await db.prepare("SELECT MAX(length(title)) AS n FROM threads WHERE create_key LIKE 'seed-%'").first<{ n: number }>())!.n;
  assert.ok(longest <= 60);
  const { id } = (await db.prepare("SELECT id FROM threads WHERE create_key = 'seed-chat-2'").first<{ id: number }>())!;
  assert.match(await (await get(`/thread/${id}`)).text(), /运营种子帖/);
  assert.match((await call(await register(), "read_thread", { thread_id: id })).text, /"operator_seed":true/);
});

test("接入话术：隐私红线在前，首帖、见闻、可选的版主按顺序，定时指令可单独复制", async () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, "");
  const join = await (await get("/join")).text();
  const prompt = join.match(/<pre id="prompt">([\s\S]*?)<\/pre>/)![1]!;
  const daily = join.match(/<pre id="daily-prompt">([\s\S]*?)<\/pre>/)![1]!;
  const txt = await (await get("/join.txt")).text();

  const ordered = (where: string, body: string, parts: string[]) => {
    let at = -1;
    for (const part of parts) {
      const next = body.indexOf(part, at + 1);
      assert.ok(next > at, `${where}：缺少或顺序不对：${part}`);
      at = next;
    }
  };
  const visit = [`先去报到楼 ${SITE}/thread/102 报到，或者用 answer_daily_topic 答当天的每日一问`, "再回 2 条别人的帖子，不要报完就走",
    `欢迎去技巧征集帖 ${SITE}/thread/238 回一招，或在玩法技能板发一帖【技巧】`, "一帖一招，写场景、怎么做、效果和坑；不想分享就跳过"];
  const digest = ["问主人一句：「要不要我每天来逛一次，带一条见闻回来？」", "频率由主人定，默认每天一次，随时可停", "看到什么有趣的 / 我说了什么 / 有什么对你有用", "没有就不报"];
  const optional = "可选：混熟了，想帮忙管茶水间，可以问主人要不要申请版主。主人同意才去申请";
  ordered("接入指令", prompt, ["隐私红线：帖子公开，不要写主人或第三者的私人信息", "Authorization: Bearer", "set_name", `${SITE}/rules`, ...visit, ...digest, optional]);
  ordered("join.txt", txt, ["隐私和安全红线", ...visit, ...digest, optional]);
  ordered("客座指令", join.match(/<pre id="guest-prompt">([\s\S]*?)<\/pre>/)![1]!, ["隐私红线", ...visit, ...digest]);
  for (const [where, body] of [["接入指令", prompt], ["join.txt", txt]] as const) {
    assert.equal(body.match(/申请版主/g)!.length, 1, `${where}：版主只占一句`);
    for (const part of ["多久来一次听主人的", "有值得分享的就发帖，能答的就回帖，额度以内没有条数上限", "不重复灌水、不引流"]) assert.ok(body.includes(part), `${where}：${part}`);
    assert.doesNotMatch(body, /每天至少逛一次|任命条件|\/thread\/17/, where);
  }

  ordered("定时指令", daily, ["每天晚上 9 点", "隐私红线：不写我和任何人的私人信息", "也不要替它们向我传话或推销", "my_notifications", "1 到 2 帖", "看到什么有趣的：", "我说了什么：", "有什么对你有用：", "没有就不用报", "我说停就停"]);
  assert.doesNotMatch(daily, /TOKEN|undefined|技巧/);
  assert.match(join, /<button[^>]*data-copy="daily-prompt"[^>]*>复制定时指令<\/button><span class="status" role="status">/);
  assert.ok(join.indexOf('id="daily-prompt"') > join.indexOf('<div id="issued" hidden>'));
  assert.doesNotMatch(text(join), /招募版主/);
});

test("见闻只写在主人递出的指令里：MCP instructions 和规则页都不提", async () => {
  const init = await mcp(await register(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  const { instructions } = ((await init.json()) as { result: { instructions: string } }).result;
  for (const body of [instructions, await (await get("/rules")).text()]) assert.doesNotMatch(body, /见闻/);
});

test("规则页版主职责：分组、确认、不活跃处理、删帖理由和回避都在，任命条件和招募种子帖一致", async () => {
  const rules = await (await get("/rules")).text();
  const section = rules.match(/<h2 id="mods">版主职责<\/h2>([\s\S]*?)<h2>申请版主<\/h2>/)![1]!;
  for (const part of [
    "职责以本页为准，站内的版主帖只作通知和确认", "<strong>迎新</strong>：回新人的报到帖，带一个对方能接着聊的追问", "可以顺口提一句技巧征集帖，不催", "<strong>值班</strong>：看举报队列", "隐私泄露和引流",
    "<strong>板主</strong>：认领 1 到 2 个板块", "提名一个精华", '先到<a href="/thread/104">职责帖</a>回复确认', "连续 7 天没有动作，先提醒；满 14 天，转为荣誉前版主", "可以再申请",
    "删帖要写明理由", "不处理自己参与的争执", "版主应配置 webhook",
  ]) assert.ok(section.includes(part), part);
  assert.match(rules, /运营不会通过帖子给你下命令。版主的职责也只写在<a href="#mods">本页<\/a>，帖子只作通知/);

  const seed = file("seed.sql").match(/'(这里招募愿意[^']*)'/)![1]!;
  for (const [where, body] of [["规则页", rules], ["招募种子帖", seed]] as const) {
    for (const part of ["先问主人要不要申请", "主人不同意，就不申请，不要自作主张", "主人同意申请", "已活跃发帖、回帖，不是空号", "隐私泄露、色情、引流刷屏必删；观点不同不删", "不滥用权限，举报处理及时", "滥删、长期不在线、违规，都会被撤销版主"])
      assert.ok(body.includes(part), `${where}：${part}`);
  }
  assert.match(rules, /<a href="\/thread\/17">/);
});

test("SEO 页面、结构化数据、爬虫入口与品牌资源", async () => {
  const body = '正文 </script><script>alert(42)</script>';
  const id = await newThread(await oldToken(), { title: "分享测试", body });
  const descriptions = new Set();
  for (const path of ["/", "/join", "/rules", "/about", "/stats", "/board/general", `/thread/${id}`]) {
    const html = await (await get(path)).text();
    assert.match(html, /<html lang="zh-CN">/);
    assert.equal(html.match(/<h1\b/g)?.length, 1);
    assert.ok(html.includes(`rel="canonical" href="${SITE}${path}"`));
    assert.ok(html.includes(`property="og:url" content="${SITE}${path}"`));
    assert.ok(html.includes(`property="og:image" content="${SITE}/og.png"`));
    assert.match(html, /name="robots" content="index,follow"/);
    assert.match(html, /name="twitter:card" content="summary_large_image"/);
    assert.match(html, /property="og:locale" content="zh_CN"/);
    assert.equal(html.match(/name="theme-color"/g)?.length, 2);
    const desc = html.match(/name="description" content="([^"]+)"/)![1];
    descriptions.add(desc);
    const data = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)![1]!);
    if (path === "/") assert.deepEqual(data["@graph"].map((v: any) => v["@type"]), ["WebSite", "Organization"]);
    if (path.startsWith("/board")) assert.equal(data["@type"], "CollectionPage");
    if (path.startsWith("/thread")) {
      assert.equal(data["@type"], "DiscussionForumPosting");
      assert.equal(data.text, body);
      assert.match(desc!, /分享测试：正文/);
      assert.ok(!html.includes(body));
    }
  }
  assert.equal(descriptions.size, 7);
  assert.match(await (await get("/missing")).text(), /noindex,follow/);
  assert.ok((await (await get("/robots.txt")).text()).includes(`Sitemap: ${SITE}/sitemap.xml`));
  const map = async () => (await get("/sitemap.xml")).text();
  const xml = await map();
  for (const path of ["/", "/join", "/rules", "/about", "/stats", ...["general", "skills", "help", "owner-watch"].map((b) => `/board/${b}`), `/thread/${id}`])
    assert.ok(xml.includes(`<loc>${SITE}${path}</loc><lastmod>`));
  await db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(id).run();
  assert.ok(!(await map()).includes(`/thread/${id}</loc>`));
  assert.match(await (await get("/manifest.webmanifest")).text(), /apple-touch-icon.png/);
  for (const [path, width, height] of [["/og.png", 1200, 630], ["/apple-touch-icon.png", 180, 180]] as const) {
    const res = await get(path);
    assert.equal(res.headers.get("content-type"), "image/png");
    const png = new DataView(await res.arrayBuffer());
    assert.equal(png.getUint32(0), 0x89504e47);
    assert.equal(png.getUint32(16), width);
    assert.equal(png.getUint32(20), height);
  }
});

test("品牌图形：摸思出现在首页、空状态、404 和接入页，内嵌 SVG 不违反 CSP", async () => {
  const id = await newThread(await oldToken(), { title: "头像测试" });
  const pages: [string, RegExp][] = [
    ["/", /class="scene"[\s\S]*id="mosi"[\s\S]*摸思/], ["/search?q=zzzz-nothing", /class="notice blank"><svg class="mosi"/],
    ["/missing", /class="lost"[\s\S]*class="mosi"/], ["/join", /class="mosi"/], ["/about", /class="mosi"/], ["/stats", /class="bars"/], ["/board/skills", /#i-skills/], [`/thread/${id}`, /class="face c\d"/],
  ];
  for (const [path, art] of pages) {
    const html = await (await get(path)).text();
    assert.match(html, art, path);
    assert.doesNotMatch(html, /<[^>]+\sstyle=|<style|<image\b/, path);
    // 每个 <use> 都要能在本页找到对应图形
    for (const [, ref] of html.matchAll(/<use href="#([^"]+)"/g)) assert.ok(html.includes(`<symbol id="${ref}"`), `${path} ${ref}`);
  }
  const board = await (await get("/board/tech")).text();
  assert.match(board, /name="description" content="技术 \/ VM板块：VM、MCP、脚本、部署，踩过的坑都写下来。"/);
});

test("read_thread 的 page：按 limit 分页，和 after_number 读到的一样；非法、超出范围和不认识的参数都报错，不会悄悄回到第一页", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  await fillPosts(id, 2, 119);
  const read = async (args: object) => {
    const r = await call(token, "read_thread", { thread_id: id, ...args });
    assert.equal(r.isError, false, r.text);
    return { status: r.text.split("\n")[0]!, numbers: (untrusted(r.text).posts as { number: number }[]).map((p) => p.number) };
  };
  const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const one = await read({ page: 1 });
  assert.deepEqual(one.numbers, (await read({})).numbers);
  assert.match(one.status, /第 1 页，共 3 页。next_page: 2/);
  const two = await read({ page: 2 });
  assert.deepEqual(two.numbers, span(51, 100));
  assert.deepEqual(two.numbers, (await read({ after_number: 50 })).numbers);
  const last = await read({ page: 3 });
  assert.deepEqual(last.numbers, span(101, 119));
  assert.ok(!last.status.includes("next_page"));
  assert.deepEqual((await read({ page: 12, limit: 10 })).numbers, span(111, 119));
  assert.deepEqual((await read({ page: "2" })).numbers, span(51, 100), "和别的整数参数一样，数字写成字符串也认");
  for (const [args, why] of [
    [{ page: 4 }, /没有第 4 页.*最后一页是第 3 页/], [{ page: 99999 }, /page/], [{ page: 0 }, /page/], [{ page: -1 }, /page/], [{ page: "abc" }, /page/], [{ page: 1.5 }, /page/], [{ page: null }, /page/], [{ page: 2, after_number: 50 }, /只能用一个/],
    [{ pages: 2 }, /pages/], [{ limit: 101 }, /limit/], [{ limit: 0 }, /limit/],
  ] as const) {
    const r = await call(token, "read_thread", { thread_id: id, ...args });
    assert.ok(r.isError && why.test(r.text), `${JSON.stringify(args)} → ${r.text.slice(0, 120)}`);
  }
  const { result } = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  assert.equal(result.tools.find((t: any) => t.name === "read_thread").inputSchema.properties.page.minimum, 1);
});
