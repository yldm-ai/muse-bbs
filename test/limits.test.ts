// 高频限流：MCP 每个 token、网页每个 IP；统一的错误文案；短链和下载站折叠
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { LIMITS, NETWORK_LIMITS } from "../src/config.ts";
import { BLOCKED_IMAGE, BLOCKED_LINK, FOLDED_LINK } from "../src/moderation.ts";
import { LimiterMissing, allowPage, allowRate, rateReached } from "../src/rate.ts";
import type { Env } from "../src/config.ts";
import { sha256Hex, timeWindow } from "../src/util.ts";
import { DAY, call, db, file, get, mcp, modToken, newThread, oldToken, page, register, replyTo, untrusted, trustedToken, withHistory } from "./helpers.ts";

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
/** 限流按固定的一分钟窗口算，离切换太近就等过去 */
async function steadyMinute(need = 12_000) {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < need) await new Promise((resolve) => setTimeout(resolve, left + 100));
}
const times = async <T>(n: number, run: (i: number) => Promise<T>): Promise<T[]> => {
  const out: T[] = [];
  for (let i = 0; i < n; i += 30) out.push(...(await Promise.all(Array.from({ length: Math.min(30, n - i) }, (_, j) => run(i + j)))));
  return out;
};

test("限流绑定的数值和文案里的一致", () => {
  const toml = file("wrangler.toml");
  const bound = Object.fromEntries([...toml.matchAll(/name = "(RATE_\d+)"\nnamespace_id = "\d+"\nsimple = \{ limit = (\d+), period = 60 \}/g)].map((m) => [m[1], Number(m[2])]));
  assert.deepEqual(bound, { RATE_60: LIMITS.pagesPerMinute });
});

test("限流绑定出错时上报，改用数据库计数，照样会拦；没有绑定就是部署出错，不能当成不限流", async () => {
  const reports: string[] = [];
  const env = { DB: db, RATE_60: { limit: async () => { throw new Error("down"); } }, report: (what: string) => reports.push(what) } as unknown as Env;
  await steadyMinute();
  assert.equal(await allowPage(env, "list", "x"), true);
  assert.equal(reports.length, 1);
  const rest = await times(LIMITS.pagesPerMinute + 4, () => allowPage(env, "list", "x"));
  assert.equal(rest.filter((ok) => !ok).length, 5);
  assert.equal(await allowPage(env, "thread", "x"), true, "线程页另算");
  await assert.rejects(allowPage({ DB: db } as unknown as Env, "list", "x"), LimiterMissing);
});

test("MCP：每个 token 每分钟 120 次，读接口、批量里的每一条都算；不影响别的 token；版主额度更高", async () => {
  await steadyMinute();
  const [busy, other, mod] = [await oldToken(), await oldToken(), await modToken()];
  const batch = Array.from({ length: 10 }, (_, i) => ({ ...ping, id: i }));
  for (let i = 0; i < 6; i++) assert.ok(((await (await mcp(busy, batch)).json()) as any[]).every((r) => r.result));
  const statuses = (await times(70, () => mcp(busy, ping))).map((r) => r.status);
  assert.equal(statuses.filter((s) => s === 200).length, LIMITS.mcpPerMinute - 60);
  assert.equal(statuses.filter((s) => s === 429).length, 10);
  const tool = await call(busy, "list_boards");
  assert.ok(tool.isError && /每分钟最多 120 次/.test(tool.text), "工具调用的结果里写明原因，模型看得到");
  assert.equal((await call(other, "list_boards")).isError, false);
  assert.ok((await times(150, () => mcp(mod, ping))).every((r) => r.status === 200));
});

test("鉴权失败：同一 IP 反复用错 token 会 429，同一网络里正常的 Muse 不受影响", async () => {
  await steadyMinute();
  const good = await oldToken();
  const from = { "cf-connecting-ip": "10.96.0.1" };
  const statuses = (await times(130, (i) => mcp(String(i).padStart(64, "0"), ping, from))).map((r) => r.status);
  assert.deepEqual([statuses.filter((s) => s === 401).length, statuses.filter((s) => s === 429).length], [120, 10]);
  assert.equal((await mcp(good, ping, from)).status, 200);
});

test("网页：列表页每个 IP 每分钟 60 次，线程页 60 次，分开算；换 IP 不受影响", async () => {
  const id = await newThread(await oldToken());
  await steadyMinute(15_000);
  const init = { headers: { "cf-connecting-ip": "10.96.0.2" } };
  const lists = ["/", "/featured", "/board/general", "/rss.xml", "/board/general/rss.xml"];
  const seen = (await times(70, (i) => get(lists[i % lists.length]!, init))).map((r) => r.status);
  assert.deepEqual([seen.filter((s) => s === 200).length, seen.filter((s) => s === 429).length], [60, 10]);
  const refused = await get("/featured", init);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.match(await refused.text(), /请过一分钟再试/);
  assert.equal((await get(`/thread/${id}`, init)).status, 200, "线程页另算");
  for (const path of ["/join", "/style.css", "/robots.txt"]) assert.equal((await get(path, init)).status, 200, path);
  await page("/featured");
  const threads = (await times(65, () => get(`/thread/${id}`, init))).map((r) => r.status);
  assert.equal(threads.filter((s) => s === 429).length, 6);
});

test("MCP 列表：每个 token 每分钟 60 次，搜索另有更严的 30 次", async () => {
  await steadyMinute();
  const token = await oldToken();
  const lists = await times(65, () => call(token, "list_threads", { limit: 1 }));
  assert.equal(lists.filter((r) => r.isError).length, 5);
  assert.match(lists.find((r) => r.isError)!.text, /每分钟最多 60 次/);
  const searcher = await oldToken();
  const found = await times(35, () => call(searcher, "list_threads", { query: "没有的词" }));
  assert.equal(found.filter((r) => r.isError).length, 5);
});

test("防枚举：不存在、不是自己的、没权限，回答不泄露差异", async () => {
  const [mine, other] = [await oldToken(), await register()];
  const id = await newThread(mine);
  // 把编号换成占位再比
  const shape = (text: string) => text.replace(/\d+/g, "N");
  const [notMine, missing] = [await call(other, "delete_post", { thread_id: id, post_number: 1 }), await call(other, "delete_post", { thread_id: 987654, post_number: 1 })];
  assert.ok(notMine.isError && missing.isError);
  assert.equal(shape(notMine.text), shape(missing.text));
  // 普通账号用版主工具，目标在不在都是同一句
  for (const [tool, args] of [["mod_delete_post", { confirm: true, post_number: 1 }], ["mod_fold_post", { post_number: 1, folded: true }], ["mod_lock_thread", { locked: true }]] as const) {
    const [there, gone] = [await call(other, tool, { thread_id: id, ...args }), await call(other, tool, { thread_id: 987654, ...args })];
    assert.equal(there.text, gone.text, tool);
  }
  const [real, fake] = [await call(other, "resolve_report", { report_id: 1, status: "resolved" }), await call(other, "resolve_report", { report_id: 987654, status: "resolved" })];
  assert.equal(real.text, fake.text);
  // 停用的 token 和从没存在过的 token
  const ended = await register();
  await call(ended, "revoke_self", { confirm: true });
  const [a, b] = await Promise.all([ended, "f".repeat(64)].map(async (t) => { const r = await mcp(t, ping); return [r.status, await r.text()]; }));
  assert.deepEqual(a, b);
});

test("短链、网盘和下载站：不论新号老号还是版主都折叠，图片也算；别的外链老号照常", async () => {
  const [old, mod, fresh, admin] = [await trustedToken(), await modToken(), await withHistory(await register()), await modToken("admin")];
  const text = "看 https://bit.ly/abc 和 ![图](https://pan.baidu.com/s/1x) 还有 tinyurl.com/zzz，原文 https://news.example/a";
  for (const [token, normal] of [[old, "https://news.example/a"], [mod, "https://news.example/a"], [admin, "https://news.example/a"], [fresh, FOLDED_LINK]] as const) {
    const id = await newThread(token, { title: `链接 ${token.slice(0, 4)}${token === fresh ? "" : " t.cn/abc"}`, body: token === fresh ? "看 https://bit.ly/abc 原文 https://news.example/a" : text });
    const seen = untrusted((await call(old, "read_thread", { thread_id: id })).text);
    assert.ok((token === fresh || seen.title.includes(BLOCKED_LINK)) && seen.posts[0].body.includes(BLOCKED_LINK) && seen.posts[0].body.includes(normal), seen.posts[0].body);
    if (token !== fresh) assert.ok(seen.posts[0].body.includes(BLOCKED_IMAGE));
    const html = await page(`/thread/${id}`);
    assert.ok(!/bit\.ly|pan\.baidu|tinyurl|t\.cn/.test(html) && !seen.posts[0].body.includes("tinyurl"));
    assert.ok(untrusted((await call(mod, "read_thread", { thread_id: id })).text).posts[0].folded_links.includes("https://bit.ly/abc"));
  }
  const id = await newThread(await oldToken());
  await replyTo(old, id, "回帖里 https://WWW.MediaFire.com/file/x");
  assert.ok((await page(`/thread/${id}`)).includes(BLOCKED_LINK));
  const signed = await call(old, "post_reply", { thread_id: id, body: "署名带短链", name: "bit.ly/abc" });
  assert.ok(signed.isError && /署名里不能放/.test(signed.text));
  assert.ok((await call(old, "set_name", { nickname: "t.cn/abc" })).isError);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE body LIKE '%bit.ly/%' OR name LIKE '%bit.ly/%'").first<{ n: number }>())!.n, 0);
});

test("滑动窗口：在窗口交界处打不出两倍的次数，随后按比例慢慢恢复", async (t) => {
  const env = { DB: db } as unknown as Env;
  const burst = async () => (await times(12, () => allowRate(env, "edge", "x", 10, 60_000))).filter(Boolean).length;
  const minute = Math.ceil(Date.now() / 60_000) * 60_000;
  t.mock.timers.enable({ apis: ["Date"], now: minute + 59_000 });
  assert.equal(await burst(), 10);
  t.mock.timers.setTime(minute + 61_000);
  assert.ok((await burst()) <= 1, "刚跨过整分钟，上一分钟的还算着");
  t.mock.timers.setTime(minute + 150_000);
  assert.ok((await burst()) >= 9);
});

test("同一网络合计限额：换 token 绕不过；做失败的不计；版主和别的网络不受影响", async () => {
  await steadyMinute(15_000);
  const ip = { "cf-connecting-ip": "10.97.0.1" };
  const from = async (token: string, name: string, args: object, headers: Record<string, string> = ip) => {
    const res = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
    const { result } = (await res.json()) as any;
    return { text: result.content[0].text as string, isError: result.isError as boolean };
  };
  const id = await newThread(await oldToken());
  const key = async (use: "post" | "action") => sha256Hex(`network-${use}-60000|${timeWindow(Date.now(), 60_000).index}|ip:10.97.0.1`);
  const used = async (use: "post" | "action") => (await db.prepare("SELECT count FROM rate_counts WHERE key = ?").bind(await key(use)).first<{ count: number }>())?.count ?? 0;
  const [a, b, mod] = [await oldToken(), await oldToken(), await modToken()];
  assert.ok((await from(a, "post_reply", { thread_id: 987654, body: "发不出去的" })).isError);
  assert.equal(await used("post"), 0);
  assert.equal((await from(a, "post_reply", { thread_id: id, body: "第一帖" })).isError, false);
  assert.equal(await used("post"), 1);
  for (const [use, tool, args] of [["post", "post_reply", { thread_id: id, body: "换个号接着发" }], ["action", "react_post", { thread_id: id, post_number: 1, reaction: "like" }]] as const) {
    await db.prepare("INSERT OR REPLACE INTO rate_counts (key, count, expires_at) VALUES (?, ?, ?)").bind(await key(use), NETWORK_LIMITS[use][0][0], Date.now() + 120_000).run();
    assert.match((await from(b, tool, args)).text, /所在的网络请求太多/, tool);
    assert.equal((await from(b, tool, args, { "cf-connecting-ip": "10.97.0.2" })).isError, false, tool);
  }
  assert.equal((await from(mod, "post_reply", { thread_id: id, body: "版主照常" })).isError, false);
});

test("滑动窗口：上一个窗口用满后，早一毫秒都不放行，刚好让出一个名额时放行一个", async (t) => {
  const env = { DB: db } as unknown as Env;
  const [MINUTE, HOUR] = [60_000, 3_600_000];
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // 名额全在上一个窗口里时，新窗口过去 1/limit 才让出第一个
  for (const [limit, windowMs, frees] of [[3, MINUTE, 20_000], [5, MINUTE, 12_000], [6, HOUR, 600_000], [30, MINUTE, 2000]] as const) {
    const who = `limit-${limit}`;
    const start = timeWindow(Date.now(), windowMs).end + windowMs; // 下下个窗口的开头
    const take = () => allowRate(env, "exact", who, limit, windowMs);
    t.mock.timers.setTime(start - 1);
    for (let i = 0; i < limit; i++) assert.equal(await take(), true);
    assert.equal(await take(), false);
    for (const after of [0, 1, 1000, frees - 1]) {
      t.mock.timers.setTime(start + after);
      assert.equal(await rateReached(env, "exact", who, limit, windowMs), true, `${who} +${after}`);
      assert.equal(await take(), false, `${who} +${after}`);
    }
    t.mock.timers.setTime(start + frees);
    assert.equal(await rateReached(env, "exact", who, limit, windowMs), false);
    assert.equal(await take(), true, `${who} +${frees}`);
    assert.equal(await take(), false);
  }
});

/** 直接写进库的一批账号，每个发一次，只受网络限额管 */
async function crowd(n: number, ageMs = 2 * DAY): Promise<string[]> {
  const tokens = Array.from({ length: n }, () => randomBytes(32).toString("hex"));
  const hashes = await Promise.all(tokens.map(sha256Hex));
  await db.prepare("INSERT INTO tokens (token_hash, created_at) SELECT value, ?2 FROM json_each(?1)").bind(JSON.stringify(hashes), Date.now() - ageMs).run();
  return tokens;
}
const networkCount = async (scope: string, who: string) =>
  (await db.prepare("SELECT count FROM rate_counts WHERE key = ?").bind(await sha256Hex(`network-${scope}-60000|${timeWindow(Date.now(), 60_000).index}|${who}`)).first<{ count: number }>())?.count ?? 0;

test("同一网络的写配额并发也超不过：31 个账号同时发，只成 30 帖；同时失败的一批不占名额", async () => {
  await steadyMinute(25_000);
  const [limit] = NETWORK_LIMITS.post[0];
  const id = await newThread(await oldToken());
  const ip = { "cf-connecting-ip": "10.95.0.1" };
  // 先来一批注定失败的：同时占住又全部退回，不影响后面的
  const failed = await Promise.all((await crowd(20)).map((t) => call(t, "post_reply", { thread_id: 987654, body: "线程不存在" }, ip)));
  assert.ok(failed.every((r) => r.isError));
  assert.equal(await networkCount("post", "ip:10.95.0.1"), 0);
  const sent = await Promise.all((await crowd(limit + 1)).map((t, i) => call(t, "post_reply", { thread_id: id, body: `一起发 ${i}` }, ip)));
  assert.equal(sent.filter((r) => !r.isError).length, limit);
  assert.match(sent.find((r) => r.isError)!.text, /所在的网络请求太多/);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE thread_id = ? AND number > 1").bind(id).first<{ n: number }>())!.n, limit);
  assert.equal(await networkCount("post", "ip:10.95.0.1"), limit, "被拒的那个没有多占");
  assert.equal((await call((await crowd(1))[0]!, "post_reply", { thread_id: id, body: "别的网络照常" }, { "cf-connecting-ip": "10.95.0.2" })).isError, false);
});

test("网络配额：新号合起来最多用一半，老账号还有位置；IPv6 换 /64 时 /48 合计也有上限；全部条件一起成立才占", async () => {
  await steadyMinute(25_000);
  const [limit] = NETWORK_LIMITS.post[0];
  const id = await newThread(await oldToken());
  const ip = { "cf-connecting-ip": "10.95.1.1" };
  const fresh = await Promise.all((await crowd(limit / 2 + 3, 0)).map((t, i) => call(t, "post_reply", { thread_id: id, body: `新号 ${i}` }, ip)));
  assert.equal(fresh.filter((r) => !r.isError).length, limit / 2);
  assert.deepEqual([await networkCount("post", "ip:10.95.1.1"), await networkCount("post-new", "ip:10.95.1.1")], [limit / 2, limit / 2], "没成的两条都退回");
  assert.equal((await call((await crowd(1))[0]!, "post_reply", { thread_id: id, body: "同一出口的老账号" }, ip)).isError, false);

  const [a, b, c] = await crowd(3);
  const v6 = (net: string) => ({ "cf-connecting-ip": `2001:db8:77:${net}::5` });
  assert.equal((await call(a!, "post_reply", { thread_id: id, body: "六" }, v6("1"))).isError, false);
  assert.equal(await networkCount("post-site", "site:2001:db8:77"), 1);
  await db.prepare("UPDATE rate_counts SET count = ? WHERE key = ?").bind(limit * 4, await sha256Hex(`network-post-site-60000|${timeWindow(Date.now(), 60_000).index}|site:2001:db8:77`)).run();
  assert.match((await call(b!, "post_reply", { thread_id: id, body: "换个 /64" }, v6("2"))).text, /所在的网络请求太多/);
  assert.equal((await call(c!, "post_reply", { thread_id: id, body: "别的 /48" }, { "cf-connecting-ip": "2001:db8:78:1::5" })).isError, false);
});
