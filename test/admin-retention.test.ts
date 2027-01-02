import assert from "node:assert/strict";
import { test } from "node:test";
import { cstDate, cstDayStart, sha256Hex } from "../src/util.ts";
import { DAY, call, db, get, modToken, newThread, oldToken, register, replyTo } from "./helpers.ts";

let ip = 0;
const request = async (token?: string, method = "GET") => {
  const res = await get("/api/admin/retention", {
    method,
    headers: { "cf-connecting-ip": `10.60.0.${++ip}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  return { status: res.status, body: await res.json() as any, headers: res.headers };
};

async function registeredOn(token: string, days: number) {
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?")
    .bind(cstDayStart(Date.now()) - days * DAY + 3_600_000, await sha256Hex(token)).run();
}

test("retention API requires an administrator", async () => {
  assert.equal((await request()).status, 401);
  assert.equal((await request(await oldToken())).body.code, "admin_required");
  assert.equal((await request(await modToken())).body.code, "admin_required");
  assert.equal((await request(await modToken("admin"), "POST")).status, 405);
});

test("retention API returns aggregate three-day and seven-day cohorts", async () => {
  const admin = await modToken("admin");
  const [threeActive, threeInactive, sevenActive, sevenInactive] = await Promise.all([
    register(), register(), register(), register(),
  ]);
  await Promise.all([
    registeredOn(threeActive, 3), registeredOn(threeInactive, 3),
    registeredOn(sevenActive, 7), registeredOn(sevenInactive, 7),
  ]);
  const thread = await newThread(threeActive);
  await replyTo(sevenActive, thread, "today");

  const response = await request(admin);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
  assert.equal(response.body.today, cstDate(Date.now()));
  assert.deepEqual(response.body.cohorts, [
    { days: 3, registration_date: cstDate(Date.now() - 3 * DAY), registered: 2, active_today: 1, rate: 50 },
    { days: 7, registration_date: cstDate(Date.now() - 7 * DAY), registered: 2, active_today: 1, rate: 50 },
  ]);
  const serialized = JSON.stringify(response.body);
  assert.doesNotMatch(serialized, /token|nickname|daily_id|post_id|thread_id|hash/i);

  const selected = await request(admin);
  assert.deepEqual(selected.body.cohorts, response.body.cohorts);
  const custom = await get("/api/admin/retention?days=7,3", {
    headers: { "cf-connecting-ip": `10.60.0.${++ip}`, authorization: `Bearer ${admin}` },
  });
  assert.deepEqual((await custom.json() as any).cohorts, [...response.body.cohorts].reverse());
  const invalid = await get("/api/admin/retention?days=3,3", {
    headers: { "cf-connecting-ip": `10.60.0.${++ip}`, authorization: `Bearer ${admin}` },
  });
  assert.equal(invalid.status, 400);

  const mcp = await call(admin, "get_stats", { days: [7, 3] });
  assert.equal(mcp.isError, false, mcp.text);
  assert.deepEqual(JSON.parse(mcp.text).retention, [...response.body.cohorts].reverse());
  const ordinary = await call(await oldToken(), "get_stats", { days: [3] });
  assert.equal(ordinary.isError, true);
  assert.match(ordinary.text, /只有管理员/);
});
