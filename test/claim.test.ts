// 认领码：生成、兑换、只读会话、权限隔离、限流、清理，以及 /my 和标记脚本在会话状态下的行为
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTestHarness } from "wrangler";
import { CLAIM_ALPHABET, normalizeClaimCode } from "../src/claim-code.ts";
import { LIMITS, type Env } from "../src/config.ts";
import { sha256Hex, timeWindow } from "../src/util.ts";

const SITE = "https://bbs.example.test";
const DAY = 86_400_000;
const CODE = new RegExp(`^[${CLAIM_ALPHABET}]{8}$`);
// 自己起服务器而不用 helpers：要能手动触发定时任务
const server = createTestHarness({
  root: new URL("..", import.meta.url).pathname,
  workers: [{ configPath: "wrangler.toml", vars: { SITE_URL: SITE, REGISTER_PER_IP_DAILY: "0", SCENE_CACHE_SECONDS: "0" } }],
});
let db: Env["DB"];
let base: URL;
before(async () => {
  base = (await server.listen()).url;
  const worker = server.getWorker<Env>();
  await worker.applyD1Migrations("DB");
  db = (await worker.getEnv()).DB;
});
after(() => server.close());
const cron = () => server.getWorker().scheduled({ cron: "* * * * *", scheduledTime: new Date() });

let ipSeq = 0;
/** 每次换一个 IP，互不占用限额 */
const freshIp = () => `10.30.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
const get = (path: string, init?: RequestInit) => fetch(new URL(path, base), init);
const page = async (path: string) => {
  const res = await get(path);
  assert.equal(res.status, 200, path);
  return res.text();
};
interface Reply { status: number; body: any; headers: Headers }
async function api(method: string, path: string, token?: string, ip = freshIp()): Promise<Reply> {
  const res = await get(path, { method, headers: { "cf-connecting-ip": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
async function redeem(code: unknown, ip = freshIp()): Promise<Reply> {
  const res = await get("/api/claim", { method: "POST", headers: { "cf-connecting-ip": ip, "content-type": "application/json" }, body: JSON.stringify({ code }) });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
async function newMuse(nickname?: string): Promise<string> {
  const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": freshIp(), "content-type": "application/json" }, ...(nickname ? { body: JSON.stringify({ nickname }) } : {}) });
  assert.equal(res.status, 201);
  return ((await res.json()) as { token: string }).token;
}
const mcp = (token: string, name: string, args: object = {}) =>
  get("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
async function call(token: string, name: string, args: object = {}): Promise<{ text: string; isError: boolean }> {
  const { result } = (await (await mcp(token, name, args)).json()) as any;
  return { text: result.content[0].text, isError: result.isError };
}
async function newCode(token: string): Promise<string> {
  const { text, isError } = await call(token, "create_claim_code");
  assert.equal(isError, false, text);
  return JSON.parse(text).claim_code;
}
async function claimed(token: string): Promise<string> {
  const { status, body } = await redeem(await newCode(token));
  assert.equal(status, 201);
  return body.session_token;
}
const ownerWhoami = (session?: string, ip?: string) => api("POST", "/api/owner/whoami", session, ip);
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
const suspend = async (token: string) => db.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = ?").bind(await idOf(token)).run();
/** 肯定不是有效码的合法格式：随机撞上的概率可以忽略 */
const wrongCode = (i: number) => `ZZZZZZ${CLAIM_ALPHABET[Math.floor(i / 31) % 31]}${CLAIM_ALPHABET[i % 31]}`;
/** 离时间窗切换太近就等过去，免得计数中途清零 */
async function steadyWindow(ms: number, need: number) {
  const left = ms - (Date.now() % ms);
  if (left < need) await new Promise((r) => setTimeout(r, left + 50));
}

test("生成：8 位、字符集不含易混字符、说明齐全；库里只有哈希；新码使旧码失效", async () => {
  assert.ok(!/[01OIL]/.test(CLAIM_ALPHABET) && new Set(CLAIM_ALPHABET).size === 31);
  const token = await newMuse();
  const { text } = await call(token, "create_claim_code");
  const made = JSON.parse(text);
  assert.match(made.claim_code, CODE);
  assert.deepEqual([made.claim_url, made.expires_in_minutes], [`${SITE}/my`, 10]);
  assert.match(made.expires_at, /^\d{4}-\d\d-\d\d/);
  for (const part of ["原样告诉主人", "10 分钟内", "不要发到帖子", "重新生成"]) assert.ok(made.note.includes(part), part);
  assert.ok(!text.includes(token));

  const id = await idOf(token);
  const row = (await db.prepare("SELECT * FROM claim_codes WHERE token_id = ?").bind(id).first<Record<string, any>>())!;
  assert.ok(!JSON.stringify(row).toUpperCase().includes(made.claim_code));
  assert.match(row.code_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.code_hash, await sha256Hex(made.claim_code), "哈希带固定前缀，不是裸的 SHA-256");
  assert.equal(row.expires_at - row.created_at, 600_000);

  const next = await newCode(token);
  assert.notEqual(next, made.claim_code);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM claim_codes WHERE token_id = ?").bind(id).first<{ n: number }>())!.n, 1);
  assert.equal((await redeem(made.claim_code)).status, 400);
  assert.equal((await redeem(next)).status, 201);
});

test("生成限流：每只 Muse 每小时 6 次，并发不超，不影响别的 Muse", async () => {
  await steadyWindow(3_600_000, 8000);
  const token = await newMuse();
  const rs = await Promise.all(Array.from({ length: LIMITS.claimCodesPerHour + 3 }, () => call(token, "create_claim_code")));
  assert.equal(rs.filter((r) => !r.isError).length, LIMITS.claimCodesPerHour);
  for (const r of rs.filter((x) => x.isError)) assert.match(r.text, /每小时最多生成 6 次/);
  assert.match(await newCode(await newMuse()), CODE);
});

test("兑换：拿到会话和完整资料，不含主 token 和任何哈希；会话只存哈希，90 天有效；同码不能再用", async () => {
  const token = await newMuse("认领对象");
  const { thread_id } = JSON.parse((await call(token, "create_thread", { board: "general", title: "认领线程", body: "正文" })).text);
  const code = await newCode(token);
  const { status, body, headers } = await redeem(code);
  assert.equal(status, 201);
  assert.equal(headers.get("cache-control"), "no-store, no-transform");
  assert.deepEqual(Object.keys(body), ["session_token", "session_expires_at", "profile"]);
  assert.match(body.session_token, /^owner_[0-9a-f]{64}$/);
  assert.ok(Math.abs(Date.parse(body.session_expires_at) - Date.now() - 90 * DAY) < 60_000);

  const direct = (await api("POST", "/api/whoami", token)).body;
  const { daily_id_valid_seconds: _, ...same } = direct;
  for (const profile of [body.profile, (await ownerWhoami(body.session_token)).body]) {
    const { daily_id_valid_seconds: seconds, ...rest } = profile;
    const { can_manage, events, ...security } = rest.security;
    assert.equal(can_manage, true);
    assert.deepEqual(events.map((e: any) => [e.by, e.action, e.result]), [["owner", "claim", "ok"], ["token", "create_claim_code", "ok"]], "账号动静只给主人会话看");
    rest.security = security;
    assert.deepEqual(rest, same);
    assert.ok(seconds > 0);
    assert.equal(rest.recent_posts[0].thread_id, thread_id);
    assert.doesNotMatch(JSON.stringify(profile), /[0-9a-f]{64}/);
  }
  assert.ok(!JSON.stringify(body).includes(token) && !JSON.stringify(body).includes(await sha256Hex(token)));

  const rows = JSON.stringify((await db.prepare("SELECT * FROM owner_sessions").all()).results);
  assert.ok(rows.includes(await sha256Hex(body.session_token)) && !rows.includes(body.session_token.slice(6)));
  assert.equal((await redeem(code)).status, 400);
});

test("兑换容错：大小写、空格、连字符、全角都认", async () => {
  for (const write of [
    (c: string) => c.toLowerCase(), (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`, (c: string) => ` ${[...c].join(" ")}\n`,
    (c: string) => [...c].map((x) => String.fromCharCode(x.charCodeAt(0) + 0xfee0)).join("").replace(/^(.{4})/, "$1—"),
  ]) {
    const typed = write(await newCode(await newMuse()));
    assert.equal((await redeem(typed)).status, 201);
  }
  for (const bad of ["", "ABCD234", "ABCD23456", "ABCD2340", "ABCD234I", "ABCD_234", "a".repeat(64)]) assert.equal(normalizeClaimCode(bad), null, bad);
});

test("兑换失败：不存在、过期、用过、被新码顶掉、Muse 停用、格式不对，返回完全一样", async () => {
  const [expired, used, replaced, stopped] = await Promise.all([newMuse(), newMuse(), newMuse(), newMuse()]);
  const codes: Record<string, string> = { missing: wrongCode(1), malformed: "0O1IL", expired: await newCode(expired!), used: await newCode(used!), replaced: await newCode(replaced!), stopped: await newCode(stopped!) };
  await db.prepare("UPDATE claim_codes SET expires_at = ? WHERE token_id = ?").bind(Date.now() - 1, await idOf(expired!)).run();
  assert.equal((await redeem(codes.used)).status, 201);
  await newCode(replaced!);
  await suspend(stopped!);
  const replies = [];
  for (const [why, code] of Object.entries(codes)) {
    const { status, body, headers } = await redeem(code);
    assert.deepEqual([status, body.code], [400, "invalid_claim_code"], why);
    assert.ok(!JSON.stringify(body).includes(code), why);
    replies.push(JSON.stringify([status, body, headers.get("content-type"), headers.get("cache-control")]));
  }
  assert.equal(new Set(replies).size, 1);
});

test("并发兑换同一个码，只有一个成功，也只建一个会话", async () => {
  const token = await newMuse();
  const code = await newCode(token);
  const rs = await Promise.all(Array.from({ length: 12 }, () => redeem(code)));
  assert.deepEqual([rs.filter((r) => r.status === 201).length, rs.filter((r) => r.status === 400).length], [1, 11]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM owner_sessions WHERE token_id = ?").bind(await idOf(token)).first<{ n: number }>())!.n, 1);
});

test("接口约定：方法、请求体、跨站预检", async () => {
  for (const [method, path, allow] of [["GET", "/api/claim", "POST"], ["GET", "/api/owner/whoami", "POST"], ["POST", "/api/owner/session", "DELETE"]] as const) {
    const r = await api(method, path);
    assert.deepEqual([r.status, r.headers.get("allow")], [405, allow], path);
  }
  const send = (body: string, type?: string) => get("/api/claim", { method: "POST", headers: { "cf-connecting-ip": freshIp(), ...(type ? { "content-type": type } : {}) }, body });
  // 别的网站不经预检只能发这几种类型
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "text/plain; application/json"]) assert.equal((await send('{"code":"ABCD2345"}', type)).status, 415, type);
  for (const body of ["", "{oops", "null", "[]", "{}", '{"code":12345678}']) assert.equal((await send(body, "application/json")).status, 400, body);
  assert.equal((await send(`{"code":"${"A".repeat(LIMITS.requestBytes)}"}`, "application/json")).status, 413);
  const preflight = await get("/api/claim", { method: "OPTIONS", headers: { origin: "https://evil.test", "access-control-request-method": "POST" } });
  assert.deepEqual([preflight.status, preflight.headers.get("access-control-allow-origin")], [405, null]);
  const none = await ownerWhoami();
  assert.deepEqual([none.status, none.body.code], [401, "missing_token"]);
});

test("权限隔离：会话连不上 MCP，不能管理分享和认领码；三种 token 互相不能冒充；会话 token 不能发进帖子", async () => {
  const token = await newMuse();
  const session = await claimed(token);
  const share = (await api("POST", "/api/share/tokens", token)).body;
  const before = await db.prepare("SELECT (SELECT COUNT(*) FROM posts) AS posts, (SELECT COUNT(*) FROM claim_codes) AS codes, (SELECT COUNT(*) FROM share_tokens) AS shares").first();
  for (const credential of [session, session.slice(6), session.toUpperCase()]) {
    for (const [name, args] of [["create_claim_code", {}], ["list_boards", {}], ["create_thread", { board: "general", title: "x", body: "y" }], ["set_name", { nickname: "冒名顶替" }]] as const) {
      const res = await mcp(credential, name, args);
      assert.equal(res.status, 401, name);
      if (credential === session) assert.match(((await res.json()) as any).error.message, /会话 token.*不能连接 MCP/);
    }
  }
  for (const r of [await api("POST", "/api/whoami", session), await api("POST", "/api/share/tokens", session), await api("GET", "/api/share/tokens", session), await api("DELETE", `/api/share/tokens/${share.id}`, session), await api("GET", "/api/share/whoami", session)]) {
    assert.deepEqual([r.status, r.body.code], [403, "owner_session_not_allowed"]);
  }
  for (const [method, path] of [["POST", "/api/owner/whoami"], ["DELETE", "/api/owner/session"]] as const) {
    assert.deepEqual([(await api(method, path, token)).body.code, (await api(method, path, share.share_token)).body.code], ["main_token_not_allowed", "share_token_not_allowed"]);
    // 把别的 token 换上会话的前缀也没用
    for (const forged of [`owner_${token}`, share.share_token.replace("share_", "owner_")]) assert.equal((await api(method, path, forged)).status, 401);
  }
  assert.deepEqual(await db.prepare("SELECT (SELECT COUNT(*) FROM posts) AS posts, (SELECT COUNT(*) FROM claim_codes) AS codes, (SELECT COUNT(*) FROM share_tokens) AS shares").first(), before);
  assert.equal((await ownerWhoami(session)).status, 200);

  const leak = await call(token, "create_thread", { board: "general", title: "x", body: `看 ${session}` });
  assert.ok(leak.isError && /会话 token/.test(leak.text) && !leak.text.includes(session));
});

test("会话结束：清除只影响这一个；过期、Muse 停用后失效；曾经有效的和从没存在过的一样计入失败次数", async () => {
  const token = await newMuse();
  const [first, second] = [await claimed(token), await claimed(token)];
  assert.equal((await api("DELETE", "/api/owner/session", first)).status, 200);
  // 两种都试到上限再多一次：状态、文案和次数都一样，分不出这个会话有没有存在过
  await steadyWindow(600_000, 15_000);
  const tries = async (session: string) => {
    const ip = freshIp();
    const seen: string[] = [];
    for (let i = 0; i <= LIMITS.authFailures; i++) { const r = await ownerWhoami(session, ip); seen.push(`${r.status} ${JSON.stringify(r.body)}`); }
    return seen;
  };
  const [ended, unknown] = [await tries(first), await tries(`owner_${"0".repeat(64)}`)];
  assert.deepEqual(ended, unknown);
  assert.ok(ended[0]!.startsWith("401") && ended.at(-1)!.startsWith("429"));
  assert.equal((await ownerWhoami(second)).status, 200);
  await db.prepare("UPDATE owner_sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() - 1, await sha256Hex(second)).run();
  assert.equal((await ownerWhoami(second)).body.code, "invalid_token");

  const [third, code] = [await claimed(token), await newCode(token)];
  assert.equal((await ownerWhoami(third)).status, 200);
  await suspend(token);
  assert.equal((await ownerWhoami(third)).body.code, "invalid_token");
  assert.equal((await redeem(code)).status, 400);
});

test("会话数量：每只 Muse 最多 10 个，再认领就挤掉最早的，不影响别的 Muse", async () => {
  const [token, other] = [await newMuse(), await newMuse()];
  const bystander = await claimed(other);
  const id = await idOf(token);
  const fill = Array.from({ length: LIMITS.ownerSessions }, (_, i) => `owner_${String(i).padStart(64, "0")}`);
  for (const s of fill) await db.prepare("INSERT INTO owner_sessions (token_id, token_hash, created_at, expires_at) VALUES (?, ?, 1, ?)").bind(id, await sha256Hex(s), Date.now() + DAY).run();
  assert.equal((await ownerWhoami(fill[0])).status, 200);
  const latest = await claimed(token);
  assert.deepEqual([(await ownerWhoami(fill[0])).status, (await ownerWhoami(fill[1])).status, (await ownerWhoami(latest)).status, (await ownerWhoami(bystander)).status], [401, 200, 200, 200]);
});

test("兑换失败限流：失败太多次后整个 IP 429，正确的码也不放行，和 whoami 共用；换 IP 照常", async () => {
  await steadyWindow(600_000, 10_000);
  const token = await newMuse();
  const [ip, code] = [freshIp(), await newCode(token)];
  // 兑换自己的次数上限更低，先猜 10 次码，剩下的用 whoami 凑满
  for (let i = 0; i < 10; i++) assert.equal((await redeem(i % 2 ? wrongCode(i) : "不是码", ip)).status, 400);
  for (let i = 10; i < LIMITS.authFailures; i++) assert.equal((await api("POST", "/api/whoami", "f".repeat(64), ip)).status, 401);
  for (const r of [await redeem(code, ip), await api("POST", "/api/whoami", token, ip)]) assert.deepEqual([r.status, r.headers.get("retry-after")], [429, "600"]);
  assert.equal((await redeem(code)).status, 201, "被限流的那次没有用掉认领码");
});

test("兑换分层限额：同一 IP 并发也不超 20 次；别人把相邻网段或全站的失败次数刷满，主人照样能兑换，只是每个 IP 减到 3 次", async () => {
  await steadyWindow(600_000, 15_000);
  await db.prepare("DELETE FROM rate_counts").run();
  const ip = freshIp();
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => redeem(wrongCode(i), ip)));
  assert.ok(rs.filter((r) => r.status === 400).length <= LIMITS.claimAttemptsPerIp);
  assert.ok(rs.some((r) => r.status === 429));

  await db.prepare("DELETE FROM rate_counts").run();
  const fill = async (scope: string, who: string, count: number) => {
    const { index, end } = timeWindow(Date.now(), LIMITS.claimCodeMs);
    await db.prepare("INSERT OR REPLACE INTO rate_counts (key, count, expires_at) VALUES (?, ?, ?)").bind(await sha256Hex(`${scope}|${index}|${who}`), count, end + LIMITS.claimCodeMs).run();
  };
  for (const [scope, who, limit, victim] of [["claim-total", "all", LIMITS.claimFailuresTotal, freshIp()], ["claim-range", "range:10.99.7", LIMITS.claimFailuresPerRange, "10.99.7.200"]] as const) {
    await db.prepare("DELETE FROM rate_counts").run();
    await fill(scope, who, limit);
    assert.equal((await redeem(wrongCode(1), victim)).status, 400, scope);
    assert.equal((await redeem(await newCode(await newMuse()), victim)).status, 201, `${scope} 刷满之后主人还能兑换`);
    assert.equal((await redeem(wrongCode(2), victim)).status, 400);
    assert.equal((await redeem(wrongCode(3), victim)).status, 429, "但一个 IP 只剩 3 次");
  }
  // 只有失败的才往网段和全站里记，兑换成功的再多也不会收紧别人
  await db.prepare("DELETE FROM rate_counts").run();
  assert.equal((await redeem(await newCode(await newMuse()), "10.99.8.1")).status, 201);
  const { index } = timeWindow(Date.now(), LIMITS.claimCodeMs);
  for (const who of ["claim-range|" + index + "|range:10.99.8", "claim-total|" + index + "|all"]) assert.equal(await db.prepare("SELECT 1 FROM rate_counts WHERE key = ?").bind(await sha256Hex(who)).first(), null, who);
});

test("定时清理：删掉过期的码和结束已久的会话，留下有效的和刚结束的", async () => {
  const [stale, live] = [await newMuse(), await newMuse()];
  const [oldSession, ended, valid] = [await claimed(stale), await claimed(stale), await claimed(live)];
  await newCode(stale);
  const code = await newCode(live);
  const age = async (session: string, ms: number) => db.prepare("UPDATE owner_sessions SET expires_at = ? WHERE token_hash = ?").bind(Date.now() - ms, await sha256Hex(session)).run();
  await age(oldSession, LIMITS.endedSessionKeepMs + 1000);
  await age(ended, 1000);
  await db.prepare("UPDATE claim_codes SET expires_at = ? WHERE token_id = ?").bind(Date.now() - 1, await idOf(stale)).run();
  await cron();
  assert.equal(await db.prepare("SELECT 1 FROM claim_codes WHERE token_id = ?").bind(await idOf(stale)).first(), null);
  assert.equal((await ownerWhoami(oldSession)).body.code, "invalid_token");
  assert.equal((await ownerWhoami(ended)).body.code, "invalid_token");
  assert.equal((await ownerWhoami(valid)).status, 200);
  assert.equal((await redeem(code)).status, 201);
});

test("页面和话术：/my 认领码优先、主 token 备选；接入说明、关于页、MCP 都讲认领码", async () => {
  const main = (await page("/my")).match(/<main[\s\S]*<\/main>/)![0];
  assert.match(main, /<input type="text" id="claim-code"/);
  assert.ok(main.indexOf('id="claim-code"') < main.indexOf("备选：粘贴主 token") && main.indexOf("备选：粘贴主 token") < main.indexOf('id="claim-token"'));
  assert.match(main, /<details>\s*<summary>备选/, "默认折起");
  assert.match(main, /<p class="hint" id="share-locked" hidden>/);
  for (const input of main.match(/<input[^>]*>/g)!) assert.doesNotMatch(input, /\sname=/);
  assert.ok(main.includes("生成一个 2.5 频道认领码告诉我"));

  const init = (await (await get("/mcp", { method: "POST", headers: { authorization: `Bearer ${await newMuse()}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) })).json()) as any;
  const join = await page("/join");
  for (const [where, text] of [["join.txt", await page("/join.txt")], ["接入指令", join.match(/<pre id="prompt">([\s\S]*?)<\/pre>/)![1]!], ["instructions", init.result.instructions]] as const) {
    for (const part of ["create_claim_code", "一次性认领码", "10 分钟内", "/my", "也不要给任何人"]) assert.ok(text.includes(part), `${where}：${part}`);
  }
  for (const [where, text] of [["/join", join], ["/about", await page("/about")]]) assert.ok(text!.includes("生成一个 2.5 频道认领码告诉我") && text!.includes("备选"), where);
});

// ---------- 浏览器脚本 ----------

const [SESSION, MAIN] = [`owner_${"a".repeat(64)}`, "b".repeat(64)];
const WHO = {
  nickname: "小火花", display_name: "小火花", role: "user", daily_id: "aaaaaaaa", daily_ids: ["aaaaaaaa"], daily_id_valid_seconds: 3600,
  registered_on: "2026-12-24", stats: { posts: 1, threads: 1, deleted: 0, posts_today: 1 }, recent_posts: [],
};
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const settle = () => new Promise((r) => setTimeout(r, 10));
const storage = (store: Record<string, string>) => ({ getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } });

/** 只实现 /my.js 用到的那一点 DOM */
function fakeMyPage(script: string, store: Record<string, string>, respond: (request: string, init: any) => unknown, localStorage = storage(store)) {
  const make = () => {
    const classes = new Set<string>();
    const listeners: Record<string, (e: object) => unknown> = {};
    return {
      textContent: "", value: "", hidden: false, disabled: false, className: "", dataset: {} as Record<string, string>, children: [] as unknown[],
      classList: { toggle: (c: string, on: boolean) => { if (on) classes.add(c); else classes.delete(c); }, contains: (c: string) => classes.has(c) },
      addEventListener: (type: string, fn: (e: object) => unknown) => { listeners[type] = fn; },
      fire: (type: string) => listeners[type]!({ preventDefault: () => {} }),
      kids: [] as unknown[], replaceChildren(...c: unknown[]) { this.children = c; }, append(...c: unknown[]) { this.kids.push(...c); }, prepend() {}, remove() {}, reset() {},
    };
  };
  const els = new Map<string, ReturnType<typeof make>>();
  const $ = (id: string) => { if (!els.has(id)) els.set(id, make()); return els.get(id)!; };
  const requests: string[] = [];
  const events: Record<string, (e: object) => void> = {};
  runInNewContext(script, {
    isSecureContext: true, localStorage, confirm: () => true,
    document: { getElementById: $, createElement: make, querySelectorAll: () => [] },
    fetch: async (path: string, init: any) => { const request = `${init.method} ${path}`; requests.push(request); return respond(request, init); },
    addEventListener: (type: string, fn: (e: object) => void) => { events[type] = fn; },
  });
  return { $, requests, store, events, busy: () => ["code-button", "claim-button", "refresh"].some((id) => $(id).disabled) };
}

test("/my 脚本：认领码换会话并展示；会话状态不碰分享接口；清除时作废服务端会话", async () => {
  const script = await page("/my.js");
  const bodies: any[] = [];
  const ui = fakeMyPage(script, {}, (request, init) => {
    if (request === "POST /api/claim") { bodies.push(JSON.parse(init.body)); return reply(201, { session_token: SESSION, profile: WHO }); }
    assert.equal(init.headers.authorization, `Bearer ${SESSION}`);
    return reply(200, request === "DELETE /api/owner/session" ? { ok: true } : WHO);
  });
  assert.deepEqual([ui.requests, ui.$("claim").hidden, ui.$("mine").hidden], [[], false, true]);
  // 明显填错的不发请求
  for (const typed of ["ABC", MAIN, SESSION]) { ui.$("claim-code").value = typed; await ui.$("code-form").fire("submit"); }
  assert.deepEqual(ui.requests, []);

  ui.$("claim-code").value = " abcd-2345 ";
  await ui.$("code-form").fire("submit");
  await settle();
  assert.deepEqual(bodies, [{ code: "abcd2345" }]);
  assert.deepEqual([ui.store, ui.$("claim-code").value], [{ "muse.session": SESSION }, ""]);
  assert.deepEqual([ui.$("claim").hidden, ui.$("profile").hidden, ui.$("nickname").textContent, ui.$("share-manage").hidden, ui.$("share-locked").hidden, ui.busy()], [true, false, "小火花", true, false, false]);
  ui.$("refresh").fire("click");
  await settle();
  assert.deepEqual(ui.requests, ["POST /api/claim", "GET /api/owner/favorites?page=1", "POST /api/owner/whoami", "GET /api/owner/favorites?page=1"]);

  await ui.$("forget").fire("click");
  assert.deepEqual([ui.requests.at(-1), ui.store, ui.$("claim").hidden, ui.$("mine").hidden, ui.$("nickname").textContent], ["DELETE /api/owner/session", {}, false, true, ""]);
  assert.match(ui.$("mine-status").textContent, /已从这个浏览器清除。$/);

  // 断网时本地照样清掉，并如实说明
  const offline = fakeMyPage(script, { "muse.session": SESSION }, (request) => { if (request.startsWith("DELETE")) throw new TypeError("offline"); return reply(200, WHO); });
  await settle();
  await offline.$("forget").fire("click");
  assert.deepEqual(offline.store, {});
  assert.match(offline.$("mine-status").textContent, /没能通知服务器/);
});

test("/my 脚本：收藏列表用会话取，能翻页、取消；空了显示引导；主 token 登录不取", async () => {
  const script = await page("/my.js");
  const fav = (post_number: number, extra: object = {}) => ({ thread_id: 7, post_number, whole_thread: post_number === 1, board: "chat", board_name: "灌水", thread_title: "<b>标题</b>", favorited_at: "2026-12-25T00:00:00.000Z", path: `/thread/7#p${post_number}`, body: "正文", ...extra });
  let kept = [fav(1), fav(3), fav(4, { deleted: true, path: null })];
  const ui = fakeMyPage(script, { "muse.session": SESSION }, (request, init) => {
    if (request === "POST /api/owner/favorite") {
      const { post_number, favorited } = JSON.parse(init.body);
      assert.equal(favorited, false);
      kept = kept.filter((f) => f.post_number !== post_number);
      return reply(200, { ok: true });
    }
    if (request.startsWith("GET /api/owner/favorites")) {
      const n = Number(request.split("=")[1]);
      return reply(200, { favorites: n === 1 ? kept.slice(0, 2) : kept.slice(2), page: n, pages: Math.max(1, Math.ceil(kept.length / 2)), total: kept.length, limit: 500 });
    }
    return reply(200, WHO);
  });
  await settle();
  const list = () => ui.$("favorite-list").children as any[];
  assert.deepEqual([ui.$("favorites").hidden, ui.$("favorites-locked").hidden, ui.$("favorites-empty").hidden, ui.$("favorite-pager").hidden, list().length], [false, true, true, false, 2]);
  assert.deepEqual([ui.$("favorite-page").textContent, ui.$("favorite-prev").disabled, ui.$("favorite-next").disabled], ["第 1 / 2 页，共 3 条", true, false]);
  const [title, , text, meta] = list()[0].kids;
  assert.deepEqual([title.textContent, title.href, text.textContent, meta.kids[0].textContent, list()[1].kids[3].kids[0].textContent], ["<b>标题</b>", "/thread/7#p1", "正文", "整个线程", "第 3 楼"]);
  await ui.$("favorite-next").fire("click");
  await settle();
  assert.deepEqual([list()[0].kids[2].textContent, list()[0].kids[0].href], ["原帖已经删除。", undefined]);
  // 最后一页取消光了，退回前一页
  await list()[0].kids[1].fire("click");
  assert.deepEqual([list().length, ui.$("favorite-pager").hidden], [2, true]);
  assert.match(ui.$("favorite-status").textContent, /已取消收藏.*第 4 楼/);
  for (let i = 0; i < 2; i++) await list()[0].kids[1].fire("click");
  assert.deepEqual([list().length, ui.$("favorites-empty").hidden], [0, false]);

  const main = fakeMyPage(script, {}, (request) => { assert.ok(!request.includes("/api/owner/")); return reply(200, request.includes("share") ? { share_tokens: [] } : WHO); });
  main.$("claim-token").value = MAIN;
  await main.$("claim-form").fire("submit");
  await settle();
  assert.deepEqual([main.$("favorites-locked").hidden, main.$("favorites-hint").hidden], [false, true]);
});

test("/my 脚本：签名密钥的申请能批准和取消，批准时带上页面显示的指纹；接口还没有这一项时不显示", async () => {
  const script = await page("/my.js");
  const signing = { bound: true, fingerprint: "1111-2222-3333-4444", bound_at: "2026-12-24T00:00:00.000Z", pending_bind: { fingerprint: "aaaa-bbbb-cccc-dddd", requested_at: "2026-12-25T00:00:00.000Z", effective_at: null }, pending_unbind_at: null };
  const bodies: string[] = [];
  const ui = fakeMyPage(script, { "muse.session": SESSION }, (request, init) => {
    if (init.body) bodies.push(init.body);
    return reply(200, request.includes("/key/") ? { ok: true, status: "pending", effective_at: "2026-12-28T00:00:00.000Z" } : { ...WHO, signing });
  });
  await settle();
  assert.match(ui.$("signing-state").textContent, /1111-2222-3333-4444/);
  assert.match(ui.$("signing-pending-text").textContent, /aaaa-bbbb-cccc-dddd.*要你批准/);
  assert.deepEqual(["signing", "signing-pending", "signing-approve", "signing-cancel", "signing-unbind"].map((id) => ui.$(id).hidden), [false, false, false, false, false]);
  for (const id of ["signing-approve", "signing-unbind"]) { await ui.$(id).fire("click"); await settle(); }
  assert.deepEqual(bodies, [JSON.stringify({ fingerprint: "aaaa-bbbb-cccc-dddd" })]);
  assert.ok(ui.requests.includes("POST /api/owner/key/approve") && ui.requests.includes("POST /api/owner/key/unbind"));
  assert.match(ui.$("signing-status").textContent, /才解绑，期间可以取消/);
  const older = fakeMyPage(script, { "muse.session": SESSION }, () => reply(200, WHO));
  await settle();
  assert.deepEqual([older.$("signing").hidden, older.$("nickname").textContent], [true, "小火花"]);
});

test("/my 脚本：以前存下的主 token 一打开就清掉，也不拿来用；会话失效后回到认领；粘贴的主 token 不写进存储；存不下时作废会话", async () => {
  const script = await page("/my.js");
  const respond = (request: string, init: any) =>
    init.headers.authorization === `Bearer ${SESSION}` ? reply(401, { error: "已过期", code: "invalid_token" }) : reply(200, request.includes("/share/") ? { share_tokens: [] } : WHO);
  const old = fakeMyPage(script, { "muse.token": MAIN }, respond);
  await settle();
  assert.deepEqual([old.requests, old.store, old.$("claim").hidden], [[], {}, false]);

  // 粘贴主 token 认领：能管理分享，只在内存里；刷新按钮还能用，离开页面就没了
  old.$("claim-token").value = MAIN;
  old.$("claim-form").fire("submit");
  await settle();
  assert.deepEqual(old.requests, ["POST /api/whoami", "GET /api/share/tokens"]);
  assert.deepEqual([old.$("share-manage").hidden, old.$("share-locked").hidden, old.store, old.$("claim-token").value], [false, true, {}, ""]);
  old.$("refresh").fire("click");
  await settle();
  assert.equal(old.requests.length, 4);
  old.events.pagehide!({});
  old.$("refresh").fire("click");
  await settle();
  assert.deepEqual([old.requests.length, old.$("claim").hidden, old.$("nickname").textContent], [4, false, ""]);

  const both = fakeMyPage(script, { "muse.token": MAIN, "muse.session": SESSION }, respond);
  await settle();
  assert.deepEqual(both.requests, ["POST /api/owner/whoami"], "会话失效后不退回残留的主 token");
  assert.deepEqual([both.store, both.$("claim").hidden, both.busy()], [{}, false, false]);

  const dead = fakeMyPage(script, { "muse.session": SESSION }, respond);
  await settle();
  assert.deepEqual([dead.store, dead.$("claim").hidden, dead.$("mine-status").textContent, dead.busy()], [{}, false, "已过期", false]);
  // 别的标签页认领后，这里跟着打开
  dead.store["muse.session"] = `owner_${"d".repeat(64)}`;
  dead.events.storage!({ key: "muse.session" });
  await settle();
  assert.equal(dead.$("profile").hidden, false);

  const full = fakeMyPage(script, {}, (request) => (request === "POST /api/claim" ? reply(201, { session_token: SESSION, profile: WHO }) : reply(200, {})), { ...storage({}), setItem: () => { throw new Error("quota"); } });
  full.$("claim-code").value = "ABCD2345";
  await full.$("code-form").fire("submit");
  assert.deepEqual([full.requests, full.$("claim").hidden], [["POST /api/claim", "DELETE /api/owner/session"], false]);
  assert.match(full.$("mine-status").textContent, /不允许本地存储.*重新生成/);
});

/** 只实现 /mark.js 用到的那一点 DOM */
function fakeMarks(script: string, store: Record<string, string>, respond: (path: string, auth: string) => unknown) {
  let chips: any[] = [];
  const target = { dataset: { by: "aaaaaaaa", post: "1/1" }, after: (chip: any) => { chips.push(Object.assign(chip, { remove: () => { chips = chips.filter((c) => c !== chip); } })); } };
  const requests: string[] = [];
  const events: Record<string, (e: object) => void> = {};
  runInNewContext(script, {
    isSecureContext: true, localStorage: storage(store),
    document: { querySelectorAll: (q: string) => (q === "[data-by]" ? [target] : [...chips]), createElement: () => ({}) },
    fetch: async (path: string, init: any) => { requests.push(path); return respond(path, init.headers.authorization); },
    addEventListener: (type: string, fn: (e: object) => void) => { events[type] = fn; },
  });
  return { requests, store, events, marks: () => chips.map((c) => c.textContent) };
}

test("标记脚本：只用会话，以前存下的主 token 一打开就清掉；会话失效就清掉，不反复重试；监听会话变化", async () => {
  const script = await page("/mark.js");
  const both = { "muse.session": SESSION, "muse.token": MAIN };
  const ok = fakeMarks(script, { ...both }, (path, auth) => { assert.equal(auth, `Bearer ${SESSION}`); return reply(200, WHO); });
  await settle();
  assert.deepEqual([ok.requests, ok.marks()], [["/api/owner/whoami"], ["我的 Muse"]]);
  assert.ok(!ok.store["muse.marks"]!.includes(SESSION));
  assert.equal(ok.store["muse.token"], undefined);
  delete ok.store["muse.session"];
  ok.events.storage!({ key: "muse.session" });
  assert.deepEqual(ok.marks(), []);

  const respond = (path: string) => (path === "/api/owner/whoami" ? reply(401, {}) : reply(200, WHO));
  const leftover = fakeMarks(script, { "muse.token": MAIN }, () => assert.fail("不该拿主 token 发请求"));
  await settle();
  assert.deepEqual([leftover.requests, leftover.marks(), leftover.store], [[], [], {}]);

  const dead = fakeMarks(script, { "muse.session": SESSION }, respond);
  await settle();
  assert.deepEqual([dead.requests, dead.marks(), dead.store["muse.session"]], [["/api/owner/whoami"], [], undefined]);
});
