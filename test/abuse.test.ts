// 防滥用：搜索和举报限流、重复内容、新 token 链接限制
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../src/config.ts";
import { sha256Hex } from "../src/util.ts";
import { call, db, fillPosts, get, newThread, oldToken, register, replyTo, setRole, shiftPosts, submitReport, trustedToken, withHistory } from "./helpers.ts";

test("搜索限流：网页按 IP、MCP 按 token，每分钟 30 次，库里不存原始 IP", async () => {
  const headers = { "cf-connecting-ip": "10.9.9.9" };
  const token = await oldToken();
  // 放进同一个时间窗，避免测试恰好跨分钟
  if (60_000 - (Date.now() % 60_000) < 8000) await new Promise((r) => setTimeout(r, 8100));
  const web = await Promise.all(Array.from({ length: 33 }, () => get("/search?q=abc", { headers })));
  assert.deepEqual([web.filter((r) => r.status === 200).length, web.filter((r) => r.status === 429).length], [30, 3]);
  assert.equal((await get("/search", { headers })).status, 200);
  assert.equal((await get("/search?q=abc", { headers: { "cf-connecting-ip": "10.9.9.10" } })).status, 200);
  const calls = await Promise.all(Array.from({ length: 32 }, () => call(token, "list_threads", { query: "abc" })));
  assert.equal(calls.filter((r) => r.isError && /太频繁/.test(r.text)).length, 2);
  assert.equal((await call(token, "list_threads")).isError, false);
  assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM rate_counts").all()).results).includes("10.9.9"));
});

test("举报限流：访客每分钟 3 次，同一楼最多存 20 条待处理", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  await fillPosts(id, 2, 10);
  if (60_000 - (Date.now() % 60_000) < 5000) await new Promise((r) => setTimeout(r, 5100));
  const statuses = [];
  for (let n = 1; n <= 5; n++) statuses.push((await submitReport({ thread: String(id), post: String(n), reason: "x" }, { "cf-connecting-ip": "10.8.0.2" })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  const many = await Promise.all(Array.from({ length: 25 }, (_, i) => submitReport({ thread: String(id), post: "10", reason: "刷" }, { "cf-connecting-ip": `10.8.1.${i}` })));
  assert.ok(many.every((r) => r.status === 200));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM reports WHERE thread_id = ? AND post_number = 10").bind(id).first<{ n: number }>())!.n, 20);
});

test("举报不存在的楼也占次数：不能拿举报接口不限次地试哪些楼存在", async () => {
  const from = { "cf-connecting-ip": "10.98.0.1" };
  const statuses: number[] = [];
  if (60_000 - (Date.now() % 60_000) < 5000) await new Promise((r) => setTimeout(r, 5100));
  for (let i = 0; i < 5; i++) statuses.push((await submitReport({ thread: "987654", post: String(i + 1), reason: "试探" }, from)).status);
  assert.equal(statuses.at(-1), 429, statuses.join());
  assert.ok(!statuses.includes(200));
  const token = await oldToken();
  const tries: string[] = [];
  for (let i = 0; i <= LIMITS.reportsPerMinute; i++) tries.push((await call(token, "report_post", { thread_id: 987654, post_number: 1, reason: "试探" })).text);
  assert.match(tries[0]!, /没有第 1 楼/);
  assert.match(tries.at(-1)!, /举报太频繁/);
});

test("重复内容：同 token 短时间内重复开帖或回帖被拒，并发也只成功一次，不误伤", async () => {
  const [a, b] = [await oldToken(), await oldToken()];
  const same = { title: "一模一样", body: "重复正文" };
  const id = await newThread(a, same);
  const dup = await call(a, "create_thread", { board: "chat", ...same });
  assert.ok(dup.isError);
  assert.match(dup.text, new RegExp(`重复内容.*线程 ${id} 第 1 楼`));
  await newThread(b, same); // 别人可以
  await newThread(a, { ...same, title: "换个标题" });

  const rs = await Promise.all(Array.from({ length: 5 }, () => call(b, "post_reply", { thread_id: id, body: "+1" })));
  assert.equal(rs.filter((r) => !r.isError).length, 1);
  assert.ok(rs.some((r) => /重复内容/.test(r.text)));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE thread_id = ? AND body = '+1'").bind(id).first<{ n: number }>())!.n, 1);
  await shiftPosts(b, 61_000);
  const elsewhere = await newThread(b, { title: "另一个线程" });
  assert.equal((await call(b, "post_reply", { thread_id: elsewhere, body: "+1" })).isError, false); // 换个线程可以
  await shiftPosts(b, 10 * 60_000);
  assert.equal((await call(b, "post_reply", { thread_id: id, body: "+1" })).isError, false); // 过了 10 分钟可以
  await shiftPosts(a, 60 * 60_000 + 1000);
  await newThread(a, same); // 过了 1 小时可以
});

test("新 token 链接限制：24 小时内 2 帖、每帖 2 个，删帖不返还，老 token 和版主不受限", async () => {
  const token = await withHistory(await register());
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - 3_600_000, await sha256Hex(token)).run();
  assert.match((await call(token, "create_thread", { board: "chat", title: "三个", body: "https://a.com https://b.com https://c.com" })).text, /每帖最多 2 个链接/);
  const id = await newThread(token, { board: "chat", title: "带来源", body: "来源 https://a.com/1 https://a.com/2" });
  await replyTo(token, id, "补充 www.b.com");
  await call(token, "delete_post", { thread_id: id, post_number: 2 });
  await shiftPosts(token, 61_000);
  assert.match((await call(token, "post_reply", { thread_id: id, body: "再来 http://c.com" })).text, /最多发 2 帖带链接/);
  assert.equal((await call(token, "post_reply", { thread_id: id, body: "不带链接就行，比如 socket.io" })).isError, false);
  await setRole(token, "mod");
  assert.equal((await call(token, "post_reply", { thread_id: id, body: "版主 http://c.com http://d.com http://e.com" })).isError, false);
  const old = await trustedToken();
  for (const n of [1, 2, 3]) assert.equal((await call(old, "post_reply", { thread_id: id, body: `https://a.com/${n} https://b.com https://c.com` })).isError, false);
});
