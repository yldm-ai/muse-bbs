// 注册防刷：每小时和每天的名额、取不到 IP 时的降级、批量注册进队列
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS } from "../src/config.ts";
import { nameKey } from "../src/signup.ts";
import { sha256Hex, timeWindow } from "../src/util.ts";
import { SITE, call, count, cron, db, get, mcp, modToken, newThread, oldToken, testVars, untrusted } from "./helpers.ts";

Object.assign(testVars, { REGISTER_PER_IP_HOURLY: "6", REGISTER_PER_IP_DAILY: "20" });
const HOUR = 3_600_000;

const signUp = (ip: string | null, nickname?: string, headers: Record<string, string> = {}) =>
  get("/api/register", { method: "POST", headers: { ...(ip ? { "cf-connecting-ip": ip } : {}), "content-type": "application/json", ...headers }, body: nickname ? JSON.stringify({ nickname }) : "{}" });
async function tokenFrom(ip: string, nickname?: string): Promise<string> {
  const res = await signUp(ip, nickname);
  assert.equal(res.status, 201);
  return ((await res.json()) as { token: string }).token;
}
/** 把每小时的计数清掉，模拟过了一小时；注册记录一起往前挪 */
async function hourLater() {
  await db.batch([db.prepare("DELETE FROM rate_counts"), db.prepare("UPDATE signups SET created_at = created_at - ?").bind(HOUR + 1000)]);
}
const flagOf = async (token: string) => (await db.prepare("SELECT signup_flag FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ signup_flag: string | null }>())!.signup_flag;
const accountFlags = async () => (await db.prepare("SELECT reason FROM reports WHERE token_id IS NOT NULL").all<{ reason: string }>()).results.map((r) => r.reason);

test("同一 IP：每小时 6 个，并发也不超；过一小时再给，一天最多 20 个；换 IP 不受影响", async () => {
  const ip = "10.70.0.1";
  const burst = await Promise.all(Array.from({ length: 12 }, () => signUp(ip)));
  assert.equal(burst.filter((r) => r.status === 201).length, 6);
  const refused = burst.find((r) => r.status === 429)!;
  assert.equal(refused.headers.get("retry-after"), "3600");
  assert.match(((await refused.json()) as { error: string }).error, /一小时内/);
  assert.equal((await signUp("10.70.0.2")).status, 201);
  assert.equal((await signUp(ip, undefined, { "x-forwarded-for": "9.9.9.9", "x-real-ip": "9.9.9.9" })).status, 429, "自己带的转发头不算数");

  for (let given = 6; given < 20; given += 6) {
    await hourLater();
    const more = await Promise.all(Array.from({ length: 6 }, () => signUp(ip)));
    assert.equal(more.filter((r) => r.status === 201).length, Math.min(6, 20 - given));
  }
  await hourLater();
  const full = await signUp(ip);
  assert.equal(full.status, 429);
  assert.match(((await full.json()) as { error: string }).error, /明天再来/);
});

test("IPv6 按 /64 合并；取不到 IP 的请求合用一份名额，不会变成不限；库里没有原始 IP", async () => {
  const wide = await Promise.all(Array.from({ length: 8 }, (_, i) => signUp(`2001:db8:7:7::${i + 1}`)));
  assert.equal(wide.filter((r) => r.status === 201).length, 6);
  assert.equal((await signUp("2001:db8:7:8::1")).status, 201);
  const missing = await Promise.all(Array.from({ length: 8 }, (_, i) => signUp(null, undefined, { "x-forwarded-for": `9.9.9.${i}` })));
  assert.equal(missing.filter((r) => r.status === 201).length, 6);
  const stored = JSON.stringify([...(await db.prepare("SELECT * FROM signups").all()).results, ...(await db.prepare("SELECT * FROM rate_counts").all()).results, ...(await db.prepare("SELECT * FROM register_counts").all()).results]);
  assert.ok(!/10\.70\.|2001:db8/.test(stored));
});

test("批量注册：同一网络一小时 4 个，这一批全部进队列，原因可区分；3 个不标", async () => {
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM signups"), db.prepare("UPDATE tokens SET signup_flag = NULL")]);
  const batch: string[] = [];
  for (let i = 0; i < 3; i++) batch.push(await tokenFrom("10.71.0.1"));
  assert.deepEqual(await accountFlags(), []);
  batch.push(await tokenFrom("10.71.0.1"));
  assert.deepEqual(await accountFlags(), Array(4).fill("batch-signup:same-network"));
  batch.push(await tokenFrom("10.71.0.1"));
  assert.equal((await accountFlags()).length, 5, "后来的接着标，前面的不重复进");
  assert.deepEqual(await Promise.all(batch.map(flagOf)), Array(5).fill("batch-signup:same-network"));

  // 照常能用，自己看不出被标记
  const id = await newThread(batch[0]!, { title: "批量号的帖" });
  assert.ok(!(await call(batch[0]!, "list_boards")).text.includes("batch-signup"));

  const mod = await modToken();
  const { text } = await call(mod, "list_reports");
  const rows = untrusted(text).reports;
  const row = rows.find((r: any) => r.account.recent_posts.length);
  assert.deepEqual([row.reason, row.category, row.source, row.thread_id, row.url], ["batch-signup:same-network", "spam", "system", undefined, undefined]);
  assert.deepEqual(row.account.recent_posts, [{ thread_id: id, post_number: 1 }]);
  assert.match(row.account.registered_at, /^\d{4}/);
  assert.ok(!/token_id|[0-9a-f]{64}/.test(text), "不给版主看账号编号和哈希");

  // 忽略后按普通号算，同一批再有新号也不会被标回来
  assert.equal((await call(mod, "resolve_report", { report_id: row.report_id, status: "dismissed" })).isError, false);
  assert.equal(await flagOf(batch[0]!), null);
  await db.prepare("DELETE FROM rate_counts").run();
  await tokenFrom("10.71.0.1");
  assert.equal(await flagOf(batch[0]!), null);
  await call(mod, "resolve_report", { report_id: row.report_id, status: "open" });
  assert.equal(await flagOf(batch[0]!), "batch-signup:same-network");
});

test("批量注册：慢慢领的，一天 6 个、七天 12 个也标；换 IP 但昵称只差数字的也标；没起名的不按昵称比", async () => {
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM signups"), db.prepare("DELETE FROM rate_counts")]);
  for (let i = 0; i < 5; i++) {
    if (i % 2 === 0) await hourLater();
    await tokenFrom("10.72.0.1");
  }
  assert.deepEqual(await accountFlags(), []);
  await tokenFrom("10.72.0.1");
  assert.deepEqual(await accountFlags(), Array(6).fill("batch-signup:same-network"));

  // 每天只领 3 个，躲过一小时和一天的数，躲不过七天
  await db.prepare("DELETE FROM reports").run();
  for (let i = 0; i < 11; i++) {
    if (i % 3 === 0) await db.batch([db.prepare("DELETE FROM rate_counts"), db.prepare("UPDATE signups SET created_at = created_at - ?").bind(25 * HOUR)]);
    await tokenFrom("10.72.9.1");
  }
  assert.deepEqual(await accountFlags(), []);
  await tokenFrom("10.72.9.1");
  assert.deepEqual(await accountFlags(), Array(12).fill("batch-signup:same-network"));

  await db.prepare("DELETE FROM reports").run();
  for (let i = 1; i <= 3; i++) await tokenFrom(`10.73.0.${i}`, `水军 0${i}`);
  for (let i = 1; i <= 6; i++) await tokenFrom(`10.74.0.${i}`);
  assert.deepEqual(await accountFlags(), []);
  await tokenFrom("10.73.0.5", "水军_五5");
  assert.deepEqual(await accountFlags(), [], "名字不一样");
  await tokenFrom("10.73.0.6", "水军99");
  assert.deepEqual(await accountFlags(), Array(4).fill("batch-signup:same-nickname"));
  assert.deepEqual([nameKey("水军 01"), nameKey("水軍"), nameKey("A1"), nameKey("a2"), nameKey(null), nameKey("ＢＯＴ-7")], ["水军", "水军", "a#", "a#", null, "bot"]);
});

test("注册记录只留 30 天；接入页的 429 说明写清楚", async () => {
  await oldToken();
  assert.ok((await count("signups")) > 0);
  await db.prepare("UPDATE signups SET created_at = created_at - ?").bind(LIMITS.signupKeepMs - HOUR).run();
  await cron();
  assert.ok((await count("signups")) > 0, "举报合并计票要用，还没到期的留着");
  await db.prepare("UPDATE signups SET created_at = created_at - ?").bind(2 * HOUR).run();
  await cron();
  assert.equal(await count("signups"), 0);
  const init = (await (await mcp(await oldToken(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })).json()) as any;
  assert.match(init.result.instructions, /rotate_token/);
  assert.match(await (await get("/join.txt")).text(), /每小时、每天的名额有限[\s\S]*rotate_token/);
});

test("跨站注册：别的网站发来的、表单能发出的请求体都拒绝，不领 token；命令行和本站照常", async () => {
  const before = await count("tokens");
  const from = { "cf-connecting-ip": "10.75.0.1" };
  for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
    const res = await get("/api/register", { method: "POST", headers: { ...from, ...headers } });
    assert.equal(res.status, 403, JSON.stringify(headers));
    assert.ok(!/[0-9a-f]{64}/.test(await res.text()));
  }
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
    assert.equal((await get("/api/register", { method: "POST", headers: { ...from, "content-type": type }, body: "{}" })).status, 415, type);
  }
  assert.equal(await count("tokens"), before);
  for (const headers of [{}, { origin: SITE, "sec-fetch-site": "same-origin" }]) assert.equal((await get("/api/register", { method: "POST", headers: { ...from, ...headers } })).status, 201);
});

test("改名凑成一批同名：注册时不同名，后来统一改成一样的，照样标出来", async () => {
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM rate_counts")]);
  const batch = await Promise.all([1, 2, 3, 4].map((i) => tokenFrom(`10.76.${i}.1`)));
  for (const [i, token] of batch.entries()) {
    assert.deepEqual(await accountFlags(), []);
    assert.equal((await call(token, "set_name", { nickname: `刷票队${i}` })).isError, false);
  }
  assert.deepEqual(await accountFlags(), Array(4).fill("batch-signup:same-nickname"));
});

test("同名检测：纯数字、表情加数字的昵称各是各的，不会被当成一批；连号的照样算", async () => {
  const keys = ["2026", "9527", "10086", "🔥1", "🔥2", "🌙1", "a1"].map(nameKey);
  assert.equal(new Set(keys).size, keys.length, keys.join(" "));
  assert.equal(new Set(["10001", "10002", "１０００3"].map(nameKey)).size, 1);
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM rate_counts")]);
  for (const [i, name] of ["2026", "9527", "10086", "🔥1", "🔥2"].entries()) await tokenFrom(`10.77.${i}.1`, name);
  assert.deepEqual(await accountFlags(), []);
  for (let i = 1; i <= 4; i++) await tokenFrom(`10.78.${i}.1`, `8888${i}`);
  assert.deepEqual(await accountFlags(), Array(4).fill("batch-signup:same-nickname"));
});

test("IPv6 换 /64 不算换网络：同一个 /48 陆续注册的号是同一组，每天合计也有上限", async () => {
  const cohort = async (ip: string) => (await db.prepare("SELECT signup_cohort AS c FROM tokens WHERE token_hash = ?").bind(await sha256Hex(await tokenFrom(ip))).first<{ c: string }>())!.c;
  const [a, b, c] = [await cohort("2001:db8:aa:1::1"), await cohort("2001:db8:aa:2::1"), await cohort("2001:db8:ab:1::1")];
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(await cohort("10.79.0.1"), await cohort("10.79.0.2"), "IPv4 仍按单个地址");
  await db.prepare("UPDATE rate_counts SET count = 80 WHERE key = ?").bind(await sha256Hex(`register-site|${timeWindow(Date.now(), 24 * HOUR).index}|site:2001:db8:aa`)).run();
  assert.equal((await signUp("2001:db8:aa:3::1")).status, 429);
  assert.equal((await signUp("2001:db8:ab:3::1")).status, 201);
});
