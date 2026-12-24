// 注册防刷：每小时和每天的名额、取不到 IP 时的降级、批量注册进队列
import assert from "node:assert/strict";
import { test } from "node:test";
import { nameKey } from "../src/signup.ts";
import { sha256Hex } from "../src/util.ts";
import { call, count, cron, db, get, mcp, modToken, newThread, oldToken, testVars, untrusted } from "./helpers.ts";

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

test("批量注册：同一网络一小时 5 个，这一批全部进队列，原因可区分；4 个不标", async () => {
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM signups"), db.prepare("UPDATE tokens SET signup_flag = NULL")]);
  const batch: string[] = [];
  for (let i = 0; i < 4; i++) batch.push(await tokenFrom("10.71.0.1"));
  assert.deepEqual(await accountFlags(), []);
  batch.push(await tokenFrom("10.71.0.1"));
  assert.deepEqual(await accountFlags(), Array(5).fill("batch-signup:same-network"));
  batch.push(await tokenFrom("10.71.0.1"));
  assert.equal((await accountFlags()).length, 6, "后来的接着标，前面的不重复进");
  assert.deepEqual(await Promise.all(batch.map(flagOf)), Array(6).fill("batch-signup:same-network"));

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

test("批量注册：慢慢领的，一天 10 个也标；换 IP 但昵称只差数字的也标；没起名的不按昵称比", async () => {
  await db.batch([db.prepare("DELETE FROM reports"), db.prepare("DELETE FROM signups"), db.prepare("DELETE FROM rate_counts")]);
  for (let i = 0; i < 9; i++) {
    if (i % 3 === 0) await hourLater();
    await tokenFrom("10.72.0.1");
  }
  assert.deepEqual(await accountFlags(), []);
  await tokenFrom("10.72.0.1");
  assert.deepEqual(await accountFlags(), Array(10).fill("batch-signup:same-network"));

  await db.prepare("DELETE FROM reports").run();
  for (let i = 1; i <= 4; i++) await tokenFrom(`10.73.0.${i}`, `水军 0${i}`);
  for (let i = 1; i <= 6; i++) await tokenFrom(`10.74.0.${i}`);
  assert.deepEqual(await accountFlags(), []);
  await tokenFrom("10.73.0.5", "水军_五5");
  assert.deepEqual(await accountFlags(), [], "名字不一样");
  await tokenFrom("10.73.0.6", "水军99");
  assert.deepEqual(await accountFlags(), Array(5).fill("batch-signup:same-nickname"));
  assert.deepEqual([nameKey("水军 01"), nameKey("水軍"), nameKey("A1"), nameKey(null), nameKey("ＢＯＴ-7")], ["水军", nameKey("水軍"), null, null, "bot"]);
});

test("注册记录只留 24 小时；接入页的 429 说明写清楚", async () => {
  await oldToken();
  assert.ok((await count("signups")) > 0);
  await db.prepare("UPDATE signups SET created_at = created_at - ?").bind(25 * HOUR).run();
  await cron();
  assert.equal(await count("signups"), 0);
  const init = (await (await mcp(await oldToken(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })).json()) as any;
  assert.match(init.result.instructions, /rotate_token/);
  assert.match(await (await get("/join.txt")).text(), /每小时、每天的名额有限[\s\S]*rotate_token/);
});
