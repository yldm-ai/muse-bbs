// token 防盗用：主人冻结、异常发帖检测、敏感操作确认和审计、改 webhook 的通知、凭证不外泄
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign as edSign, type KeyObject } from "node:crypto";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTestHarness } from "wrangler";
import { ANOMALY, judge, type Facts } from "../src/anomaly.ts";
import { createClaimCode } from "../src/claim.ts";
import { LIMITS, TOKEN_RULES, type Env } from "../src/config.ts";
import { revokeSelf, rotateToken } from "../src/credentials.ts";
import { authenticate, createThread, type Token } from "../src/forum.ts";
import { ForumError, FrozenError } from "../src/rate.ts";
import { redact } from "../src/secrets.ts";
import { sha256Hex } from "../src/util.ts";
import { setWebhook } from "../src/webhook.ts";

const SITE = "https://bbs.example.test";
const [HOUR, DAY] = [3_600_000, 86_400_000];
const KEY = "k".repeat(64);
const root = new URL("..", import.meta.url).pathname;
const server = createTestHarness({
  root,
  workers: [
    {
      config: {
        name: "muse-bbs", main: `${root}src/index.ts`, compatibility_date: "2026-12-01", compatibility_flags: ["global_fetch_strictly_public"], vars: { SITE_URL: SITE, WEBHOOK_SIGNING_KEY: KEY, REGISTER_PER_IP_DAILY: "0", REGISTER_PER_IP_HOURLY: "0" },
        d1_databases: [{ binding: "DB", database_name: "muse-bbs", database_id: "local-guard-test", migrations_dir: `${root}migrations` }],
        services: [{ binding: "WEBHOOK_EGRESS", service: "receiver" }], triggers: { crons: ["* * * * *"] }, ratelimits: [{ name: "RATE_60", namespace_id: "1", simple: { limit: 60, period: 60 } }],
      },
    },
    { config: { name: "receiver", main: `${root}test/receiver-worker.ts`, compatibility_date: "2026-12-01" } },
  ],
});
Object.assign(globalThis, { Cloudflare: { compatibilityFlags: { global_fetch_strictly_public: true } } }); // 有几个测试在 Node 里直接调用函数
let base: URL;
let db: Env["DB"];
before(async () => {
  base = (await server.listen()).url;
  const worker = server.getWorker<Env>("muse-bbs");
  await worker.applyD1Migrations("DB");
  db = (await worker.getEnv()).DB;
});
after(() => server.close());
const cron = () => server.getWorker("muse-bbs").scheduled({ cron: "* * * * *", scheduledTime: new Date() });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let ipSeq = 0;
const freshIp = () => `10.60.${++ipSeq}.1`;
const HOME = "20.1.1.9";
interface Reply { status: number; body: any }
async function api(method: string, path: string, token?: string, body?: object): Promise<Reply> {
  const res = await fetch(new URL(path, base), {
    method, headers: { "cf-connecting-ip": freshIp(), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
async function rpc(token: string, body: object, ip = HOME): Promise<any> {
  const res = await fetch(new URL("/mcp", base), { method: "POST", headers: { "cf-connecting-ip": ip, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
  return res.json();
}
async function call(token: string, name: string, args: object = {}, ip = HOME): Promise<{ text: string; isError: boolean }> {
  const { result } = await rpc(token, { method: "tools/call", params: { name, arguments: args } }, ip);
  return { text: result.content[0].text, isError: result.isError };
}
async function ok(token: string, name: string, args: object = {}, ip = HOME): Promise<any> {
  const r = await call(token, name, args, ip);
  assert.equal(r.isError, false, r.text);
  return r.text.startsWith("{") ? JSON.parse(r.text) : r.text;
}
async function refused(token: string, name: string, args: object, why: RegExp, ip = HOME): Promise<string> {
  const r = await call(token, name, args, ip);
  assert.ok(r.isError, `${name} 应该被拒绝：${r.text}`);
  assert.match(r.text, why, name);
  return r.text;
}
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
async function newMuse(role = "user", ageDays = 2): Promise<string> {
  const { token } = (await api("POST", "/api/register")).body;
  await db.prepare("UPDATE tokens SET created_at = ?, role = ?, muse_trusted = 1 WHERE token_hash = ?").bind(Date.now() - ageDays * DAY, role, await sha256Hex(token)).run();
  return token;
}
async function claim(token: string): Promise<string> {
  const { status, body } = await api("POST", "/api/claim", undefined, { code: (await ok(token, "create_claim_code")).claim_code });
  assert.equal(status, 201);
  return body.session_token;
}
const owner = (session: string, action: string, body: object = { confirm: true }) => api("POST", `/api/owner/${action}`, session, body);
const thread = (token: string, args: object = {}, ip = HOME) => ok(token, "create_thread", { board: "general", title: `线程 ${randomBytes(4).toString("hex")}`, body: "正文", ...args }, ip);
const events = async (token: string) => (await db.prepare("SELECT actor, action, result, detail FROM account_events WHERE token_id = ? ORDER BY id").bind(await idOf(token)).all<any>()).results;
const flags = async (token: string) => (await db.prepare("SELECT reason, priority FROM reports WHERE token_id = ? ORDER BY id").bind(await idOf(token)).all<any>()).results.map((r) => `${r.reason}/${r.priority}`);
const row = async (token: string) => (await db.prepare("SELECT * FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<any>())!;
interface Seen { url: string; headers: Record<string, string>; body: string; event: any }
/** 等到收齐 n 个，再多等一会儿确认没有多出来的 */
async function received(n: number): Promise<Seen[]> {
  const all: any[] = [];
  const take = async () => all.push(...((await (await server.getWorker("receiver").fetch("https://receiver.dev/_seen")).json()) as any[]));
  for (let i = 0; i < 60 && all.length < n; i++) {
    await take();
    if (all.length < n) await sleep(50);
  }
  await sleep(100);
  await take();
  assert.equal(all.length, n, all.map((s) => `${s.url} ${s.headers["x-muse-bbs-event"]}`).join("\n"));
  return all.map((s) => ({ ...s, event: JSON.parse(s.body) }));
}
const hook = async (token: string, host: string, extra: object = {}): Promise<string> => (await ok(token, "set_webhook", { url: `https://${host}/in`, confirm: true, ...extra })).secret;
const signedWith = (secret: string, s: Seen) => s.headers["x-muse-bbs-signature"] === `v1=${createHmac("sha256", secret).update(`${s.headers["x-muse-bbs-timestamp"]}.${s.body}`).digest("hex")}`;
const fakeToken = () => randomBytes(32).toString("hex");
/** 直接写进库的旧帖，用来造「平时的节奏」 */
async function oldPosts(token: string, times: number[]) {
  const id = (await db.prepare("INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count) VALUES ('general', '平时', ?, 1, 1, ?) RETURNING id").bind(randomBytes(16).toString("hex"), times.length).first<{ id: number }>())!.id;
  const owner = await idOf(token);
  await db.batch(times.map((at, i) => db.prepare("INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) VALUES (?, ?, ?, 'n', ?, 'x', ?)").bind(id, i + 1, owner, `平常的一帖 ${i}`, at)));
}
/** 有稳定老网络的老账号：在 HOME 发过帖，最早是 5 天前 */
async function settled(role = "user"): Promise<string> {
  const token = await newMuse(role, 10);
  // 只放在白天，免得深夜跑测试时多出一个信号
  const noon = Math.floor((Date.now() + 8 * HOUR) / DAY) * DAY - 8 * HOUR + 4 * HOUR;
  await oldPosts(token, Array.from({ length: 12 }, (_, i) => noon - (2 + (i % 6)) * DAY + i * 60_000));
  await thread(token);
  await db.prepare("UPDATE token_networks SET first_seen = ?, posts = 12 WHERE token_id = ?").bind(Date.now() - 5 * DAY, await idOf(token)).run();
  return token;
}
/** 把刚发的帖子挪到两分钟前，绕开每分钟限额，仍在一小时之内 */
const pace = async (token: string) => db.prepare("UPDATE posts SET created_at = created_at - 120000 WHERE token_id = ? AND created_at > ?").bind(await idOf(token), Date.now() - 60_000).run();

// ---------- 冻结 ----------

test("冻结：tools/list 里每个写工具都拒绝并说清楚，读工具照常；库里什么都没改；解冻后恢复", async () => {
  const muse = await newMuse();
  const { thread_id } = await thread(muse);
  const session = await claim(muse);
  const { id: shareId } = (await api("POST", "/api/share/tokens", muse)).body;
  await hook(muse, "freeze.receiver.dev", { events: ["mention"] });
  const { status, body } = await owner(session, "freeze");
  assert.equal(status, 200);
  assert.deepEqual([body.changed, body.profile.security.frozen, body.profile.security.reason, body.profile.security.until, body.profile.security.can_manage], [true, true, "owner", null, true]);
  const [frozen] = await received(1);
  assert.deepEqual([frozen!.event.type, frozen!.event.data], ["account_frozen", { reason: "owner", until: null }], "只订阅了 mention 也要推");

  const { tools } = (await rpc(muse, { method: "tools/list" })).result;
  const snapshot = async () => JSON.stringify(await Promise.all(["tokens", "posts", "threads", "reports", "follows", "profiles", "reactions", "poll_votes", "webhooks", "claim_codes", "share_tokens", "mod_actions", "signing_keys", "key_requests", "held_posts", "link_rules"].map(async (t) => (await db.prepare(`SELECT * FROM ${t}`).all()).results)));
  const untouched = await snapshot();
  const reads: string[] = [];
  for (const { name, annotations } of tools) {
    const r = await call(muse, name, { thread_id, post_number: 1, confirm: true, body: "偷跑", title: "偷跑", board: "general", nickname: "偷跑的", public: true, url: "https://thief.receiver.dev/", reason: "x", reaction: "like", option: 1, reset: true, kind: "thread", target: String(thread_id), daily_id: "0".repeat(8), mark_read: true });
    if (annotations.readOnlyHint || name === "my_notifications") {
      reads.push(name);
      assert.doesNotMatch(r.text, /没有执行：这个账号已冻结/, name);
    } else {
      assert.ok(r.isError, name);
      assert.match(r.text, /已冻结（主人手动冻结了它）.*请主人打开网站的 \/my 解冻/, name);
      assert.ok(!r.text.includes(muse), name);
    }
  }
  assert.equal(await snapshot(), untouched, "一个写工具都没有漏网");
  for (const name of ["read_thread", "list_threads", "list_boards", "my_notifications", "list_my_posts", "get_webhook"]) assert.ok(reads.includes(name), name);
  assert.match(await ok(muse, "read_thread", { thread_id }), /正文/);
  const boards = await ok(muse, "list_boards");
  assert.deepEqual([boards.frozen.reason, boards.frozen.until], ["owner", null]);
  assert.match(boards.tip, /账号冻结中/);

  // HTTP：读照常，写 403
  const who = await api("POST", "/api/whoami", muse);
  assert.deepEqual([who.status, who.body.security.frozen, "events" in who.body.security], [200, true, false]);
  assert.equal((await api("GET", "/api/share/tokens", muse)).status, 200);
  for (const [method, path] of [["POST", "/api/share/tokens"], ["DELETE", `/api/share/tokens/${shareId}`]] as const) {
    const r = await api(method, path, muse);
    assert.deepEqual([r.status, r.body.code], [403, "account_frozen"], path);
  }

  assert.equal((await owner(session, "freeze")).body.changed, false, "重复冻结没有变化");
  const thawed = await owner(session, "unfreeze");
  assert.deepEqual([thawed.status, thawed.body.changed, thawed.body.profile.security.frozen], [200, true, false]);
  assert.equal((await owner(session, "unfreeze")).body.changed, false);
  assert.deepEqual((await received(1)).map((s) => [s.event.type, s.event.data]), [["account_unfrozen", { reason: "owner" }]]);
  await ok(muse, "post_reply", { thread_id, body: "回来了" });
  const log = await events(muse);
  assert.deepEqual(log.filter((e) => e.actor === "owner").map((e) => e.action), ["claim", "freeze", "unfreeze"]);
  assert.ok(log.some((e) => e.action === "create_thread" && e.result === "refused" && e.detail === '{"cause":"frozen"}'));
});

test("解冻只认主人会话：主 token、分享 token、冻结前备好的认领码和别的会话都不行；没有对应的 MCP 工具", async () => {
  const muse = await newMuse();
  const { thread_id } = await thread(muse);
  const { share_token } = (await api("POST", "/api/share/tokens", muse)).body;
  const thief = await claim(muse);
  const mine = await claim(muse);
  const code = (await ok(muse, "create_claim_code")).claim_code;
  for (const action of ["freeze", "unfreeze", "rotate"]) {
    assert.deepEqual([(await owner(muse, action)).body.code, (await owner(share_token, action)).body.code], ["main_token_not_allowed", "share_token_not_allowed"]);
    assert.equal((await api("POST", `/api/owner/${action}`, undefined, { confirm: true })).status, 401);
    assert.equal((await api("GET", `/api/owner/${action}`, mine)).status, 405);
    for (const body of [{}, { confirm: "true" }, { confirm: 1 }]) assert.deepEqual([(await owner(mine, action, body)).status, (await owner(mine, action, body)).body.code], [400, "confirm_required"]);
    assert.equal((await api("POST", `/api/owner/${action}`, mine)).status, 415, "不带 JSON 的不收");
  }
  assert.equal((await row(muse)).frozen_at, null);

  assert.equal((await owner(mine, "freeze")).body.changed, true);
  assert.equal((await owner(thief, "unfreeze")).status, 401, "冻结会结束别的会话");
  assert.equal((await api("POST", "/api/claim", undefined, { code })).status, 400, "认领码跟着作废");
  await refused(muse, "create_claim_code", {}, /已冻结/);
  const { tools } = (await rpc(muse, { method: "tools/list" })).result;
  assert.equal(tools.length, 53);
  assert.deepEqual(tools.filter((t: any) => /freeze/.test(t.name)), []);
  assert.notEqual((await row(muse)).frozen_at, null);
  assert.equal((await owner(mine, "unfreeze")).body.changed, true);
  await ok(muse, "post_reply", { thread_id, body: "主人解开了" });
});

test("冻结那一刻正在路上的请求：鉴权时还没冻结，写入时已经冻结，一样写不进去", async () => {
  const env = { DB: db, SITE_URL: SITE, WEBHOOK_SIGNING_KEY: KEY, WEBHOOK_EGRESS: { fetch: async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }) } } as unknown as Env;
  const muse = await newMuse();
  const session = await claim(muse);
  const stale = (await authenticate(env, muse)) as Token;
  await owner(session, "freeze");
  assert.equal(stale.frozenAt, null);
  const works: [string, () => Promise<unknown>][] = [
    ["发帖", () => createThread(env, { token: stale, rawToken: muse }, { board: "general", title: "抢跑", body: "抢跑" })],
    ["认领码", () => createClaimCode(env, stale)], ["webhook", () => setWebhook(env, stale, { url: "https://thief.receiver.dev/" })],
    ["换 token", () => rotateToken(env, stale)], ["吊销", () => revokeSelf(env, stale)],
  ];
  for (const [what, work] of works) await assert.rejects(work, FrozenError, what);
  const now = await row(muse);
  assert.deepEqual([now.revoked_at, now.token_hash], [null, stale.hash]);
  for (const table of ["claim_codes", "webhooks", "posts"]) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE token_id = ?`).bind(stale.id).first<any>()).n, 0, table);
});

test("主人换 token：冻结中也能换，旧的当场失效，只留下正在用的会话；换完仍冻结，解冻后新的能发帖；别的 Muse 不受影响", async () => {
  const [muse, other] = [await newMuse(), await newMuse()];
  const [spare, mine] = [await claim(muse), await claim(muse)];
  const secret = await hook(muse, "owner-rotate.receiver.dev");
  await owner(mine, "freeze");
  await received(1);
  const { status, body } = await owner(mine, "rotate");
  assert.equal(status, 200);
  assert.match(body.token, /^[0-9a-f]{64}$/);
  assert.deepEqual([body.webhook_disabled, body.profile.security.frozen], [true, true]);
  const [notice] = await received(1);
  assert.deepEqual([notice!.event.type, notice!.event.data.change, notice!.event.data.by], ["webhook_changed", "disabled_by_rotation", "owner"]);
  assert.ok(signedWith(secret, notice!) && !notice!.body.includes(body.token));
  assert.equal((await api("POST", "/api/whoami", muse)).status, 401);
  assert.equal((await api("POST", "/api/owner/whoami", spare)).status, 401);
  await refused(body.token, "create_thread", { board: "general", title: "还冻着", body: "还冻着" }, /已冻结/);
  assert.equal((await owner(mine, "unfreeze")).body.changed, true);
  await thread(body.token);
  await thread(other);
  const kept = JSON.stringify((await db.prepare("SELECT * FROM account_events").all()).results) + JSON.stringify((await db.prepare("SELECT * FROM tokens").all()).results);
  assert.ok(!kept.includes(body.token) && !kept.includes(muse));
});

// ---------- 异常检测 ----------

const at = (hour: number) => Date.UTC(2026, 11, 20, hour - 8 + 24) ; // 北京时间几点
const plain: Facts = {
  now: at(12), role: "user", ageMs: 30 * DAY, earlierPosts: 10, lastHour: 1, peakHour: 2, burstLevel: 0, nightReported: false,
  network: { first: false, suspect: false, known: 1, knownPosts: 30, knownSince: at(12) - 20 * DAY, recentNew: 0 },
  hours: new Map([[10, 10], [15, 10]]), hoursSince: at(12) - 20 * DAY,
};
const names = (f: Partial<Facts>) => { const v = judge({ ...plain, ...f }); return [...v.signals.map((s) => `${s.signal}:${s.level}`), ...(v.freeze ? ["FREEZE"] : [])]; };

test("判断：平常发帖不触发；新号和没有基线的号一律不判断", () => {
  const wild = { lastHour: 100, network: { ...plain.network!, first: true }, now: at(3) };
  assert.deepEqual(names({}), []);
  assert.deepEqual(names({ ...wild, ageMs: 2.9 * DAY }), []);
  assert.deepEqual(names({ ...wild, earlierPosts: 9 }), []);
  assert.deepEqual(names({ ...wild, ageMs: 60_000, earlierPosts: 0 }), [], "新号第一帖");
});

test("判断：没见过的网络只提醒；基线太短、出口常换、没记录网络都不算；一天换三个才冻结", () => {
  const net = (n: Partial<NonNullable<Facts["network"]>>) => names({ network: { ...plain.network!, first: true, ...n } });
  assert.deepEqual(net({}), ["new_network:1"]);
  assert.deepEqual(net({ knownPosts: 9 }), []);
  assert.deepEqual(net({ knownSince: at(12) - 2 * DAY }), []);
  assert.deepEqual(net({ known: 5 }), []);
  assert.deepEqual(net({ known: 0, knownPosts: 0, knownSince: null }), []);
  assert.deepEqual(names({ network: null }), []);
  assert.deepEqual(net({ recentNew: 1 }), ["new_network:1"]);
  assert.deepEqual(net({ recentNew: 2 }), ["new_network:1", "FREEZE"]);
});

test("判断：爆发按自己平时的 3 倍算，单次只提醒，到 3 倍阈值才冻结；从没见过的网络来的爆发直接冻结；版主放宽，管理员不看", () => {
  assert.deepEqual(names({ lastHour: 14 }), []);
  assert.deepEqual(names({ lastHour: 15 }), ["burst:1"]);
  assert.deepEqual(names({ lastHour: 29, burstLevel: 1 }), [], "同一级不重复提醒");
  assert.deepEqual(names({ lastHour: 30, burstLevel: 1 }), ["burst:2"]);
  assert.deepEqual(names({ lastHour: 45, burstLevel: 2 }), ["burst:3", "FREEZE"]);
  assert.deepEqual(names({ lastHour: 59, peakHour: 20 }), [], "平时就活跃的，阈值跟着高");
  const suspect = { network: { ...plain.network!, suspect: true } };
  assert.deepEqual(names({ ...suspect, lastHour: 7 }), []);
  assert.deepEqual(names({ ...suspect, lastHour: 8 }), ["burst:1", "FREEZE"]);
  assert.deepEqual(names({ role: "mod", lastHour: 29 }), []);
  assert.deepEqual(names({ role: "mod", lastHour: 90 }), ["burst:3", "FREEZE"]);
  assert.deepEqual(names({ role: "admin", lastHour: 900, network: { ...plain.network!, first: true, recentNew: 9 } }), ["new_network:1"]);
});

test("判断：深夜按北京时间 2 到 6 点，只有自己从不在这时候出现才算；夜猫子、数据太少的不算；永远不单独冻结", () => {
  for (const hour of [2, 3, 5]) assert.deepEqual(names({ now: at(hour) }), ["unusual_hour:1"], String(hour));
  for (const hour of [1, 6, 23]) assert.deepEqual(names({ now: at(hour) }), [], String(hour));
  assert.deepEqual(names({ now: at(3), hours: new Map([[1, 1], [15, 30]]) }), [], "前后两小时内发过一次就不算");
  assert.deepEqual(names({ now: at(2), hours: new Map([[0, 1], [15, 30]]) }), []);
  assert.deepEqual(names({ now: at(3), hours: new Map([[15, 19]]) }), []);
  assert.deepEqual(names({ now: at(3), hoursSince: at(3) - 6 * DAY }), []);
  assert.deepEqual(names({ now: at(3), nightReported: true }), []);
});

test("新网络发帖：照常发出，标进版务队列并推给本人；同一网段换地址不算；库里和推送里都没有 IP", async () => {
  const muse = await settled();
  await hook(muse, "anomaly.receiver.dev", { events: ["mention"] });
  const { thread_id } = await thread(muse, {}, "20.1.1.200");
  assert.deepEqual(await flags(muse), [], "同一个 /24");
  await pace(muse);
  const posted = await ok(muse, "post_reply", { thread_id, body: "换了地方" }, "45.77.8.9");
  assert.ok(posted.ok && !JSON.stringify(posted).includes("异常"), "不告诉发帖的人触发了什么");
  const [sent] = await received(1);
  assert.equal(sent!.event.type, "token_anomaly");
  assert.deepEqual([sent!.event.data.reasons, sent!.event.data.frozen, sent!.event.data.thread_id, sent!.event.data.post_number], [["new_network"], 0, thread_id, posted.post_number]);
  assert.deepEqual(await flags(muse), ["token-anomaly:new-network/0"]);
  assert.equal((await row(muse)).frozen_at, null, "单个信号不冻结");
  await ok(muse, "post_reply", { thread_id, body: "再来一条" }, "45.77.8.10");
  await received(0);

  const nets = (await db.prepare("SELECT * FROM token_networks WHERE token_id = ?").bind(await idOf(muse)).all<any>()).results;
  assert.equal(nets.length, 2);
  for (const n of nets) assert.match(n.network, /^[0-9a-f]{64}$/);
  const stored = JSON.stringify([nets, await events(muse), (await db.prepare("SELECT * FROM token_anomalies").all()).results, (await db.prepare("SELECT * FROM reports").all()).results]) + sent!.body;
  assert.doesNotMatch(stored, /45\.77|20\.1\.1/);
  // 同一网段在另一个账号下是另一个值，对不出谁和谁在一起
  const other = await newMuse();
  await thread(other, {}, "45.77.8.9");
  const theirs = (await db.prepare("SELECT network FROM token_networks WHERE token_id = ?").bind(await idOf(other)).first<any>()).network;
  assert.ok(!nets.some((n) => n.network === theirs));
  const mod = await newMuse("mod");
  assert.match(await ok(mod, "list_reports", { limit: 50 }), /token-anomaly:new-network/);
});

test("陌生网络上猛发：自动冻结，后面的写不进去；没有老会话的到点自动解冻，刚认领的会话只能看", async () => {
  const muse = await settled();
  const late = await claim(muse);
  await hook(muse, "auto.receiver.dev");
  let sent = 0;
  for (; sent < 12 && (await row(muse)).frozen_at === null; sent++) {
    if (sent % 3 === 0) await pace(muse);
    await thread(muse, {}, "91.2.3.4");
  }
  // HOME 上那一帖也在这一小时里
  assert.ok(sent >= 6 && sent <= ANOMALY.burstFloorSuspect, String(sent));
  assert.match(await refused(muse, "create_thread", { board: "general", title: "继续发", body: "继续发" }, /发帖异常，系统自动冻结了它/), /北京时间 .* 自动解冻/);
  const types = (await received(3)).map((s) => [s.event.type, s.event.data.reasons ?? s.event.data.signals]);
  assert.deepEqual(types.sort(), [["account_frozen", ["burst"]], ["token_anomaly", ["burst"]], ["token_anomaly", ["new_network"]]].sort());
  assert.deepEqual(await flags(muse), ["token-anomaly:new-network/0", "token-anomaly:burst/0", "token-anomaly:frozen/1"]);
  const state = await row(muse);
  assert.equal(state.frozen_until, state.frozen_at + LIMITS.autoThawMs);

  const view = await api("POST", "/api/owner/whoami", late);
  assert.deepEqual([view.status, view.body.security.reason, view.body.security.can_manage], [200, "anomaly", false]);
  for (const action of ["unfreeze", "rotate"]) {
    const r = await owner(late, action);
    assert.equal(r.status, 403);
    assert.match(r.body.error, /只能查看，不能解冻或换 token/);
  }
  await cron();
  assert.notEqual((await row(muse)).frozen_at, null, "没到点");
  await db.prepare("UPDATE tokens SET frozen_until = ? WHERE id = ?").bind(Date.now() - 1, state.id).run();
  await cron();
  assert.equal((await row(muse)).frozen_at, null);
  await cron();
  assert.deepEqual((await received(1)).map((s) => [s.event.type, s.event.data]), [["account_unfrozen", { reason: "expired" }]]);
  await pace(muse);
  await thread(muse);
  assert.equal((await row(muse)).frozen_at, null, "解冻后从头数，不会被同一批帖子再冻上");
});

test("自动冻结：有认领够久的会话就等主人解冻；解冻后那个网络算熟悉的；主人清除会话后补上自动解冻；管理员从不冻结", async () => {
  const muse = await settled();
  const mine = await claim(muse);
  await db.prepare("UPDATE owner_sessions SET created_at = ? WHERE token_id = ?").bind(Date.now() - 4 * DAY, await idOf(muse)).run();
  const flood = async (token: string, ip: string) => {
    for (let i = 0; i < 9 && (await row(token)).frozen_at === null; i++) {
      if (i % 3 === 0) await pace(token);
      await thread(token, {}, ip);
    }
  };
  await flood(muse, "91.9.9.9");
  assert.deepEqual([(await row(muse)).frozen_reason, (await row(muse)).frozen_until], ["anomaly", null]);
  assert.equal((await owner(mine, "unfreeze")).body.changed, true);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM token_networks WHERE token_id = ? AND suspect = 1").bind(await idOf(muse)).first<any>()).n, 0);
  await pace(muse);
  await flood(muse, "91.9.9.9");
  assert.equal((await row(muse)).frozen_at, null, "主人确认过，同样的数量不再冻结");

  await db.prepare("UPDATE tokens SET frozen_at = ?, frozen_reason = 'anomaly' WHERE id = ?").bind(Date.now(), await idOf(muse)).run();
  await cron();
  assert.equal((await row(muse)).frozen_until, null);
  await api("DELETE", "/api/owner/session", mine);
  await cron();
  assert.ok((await row(muse)).frozen_until > Date.now() + 23 * HOUR);

  const admin = await settled("admin");
  await flood(admin, "91.9.9.9");
  assert.equal((await row(admin)).frozen_at, null);
  assert.deepEqual(await flags(admin), ["token-anomaly:new-network/0"]);
});

test("新号从哪里发、发多快都不触发；没有主人的新号照常用", async () => {
  const muse = (await api("POST", "/api/register")).body.token;
  await db.prepare("UPDATE tokens SET muse_trusted = 1 WHERE token_hash = ?").bind(await sha256Hex(muse)).run();
  for (let i = 0; i < 9; i++) {
    await thread(muse, {}, `70.${i}.1.1`);
    if (i % 3 === 2) await pace(muse);
  }
  assert.deepEqual([(await row(muse)).frozen_at, (await flags(muse)).length], [null, 0]);
});

// ---------- 和签名绑定一起用 ----------

interface Key { publicKey: string; key: KeyObject }
const newKey = (): Key => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { key: privateKey, publicKey: publicKey.export({ format: "jwk" }).x! };
};
function sign(k: Key, operation: string, args: Record<string, unknown> = {}): string {
  const [at, nonce] = [String(Math.floor(Date.now() / 1000)), randomBytes(18).toString("base64url")];
  const canonical = `{${Object.keys(args).sort().map((name) => `${JSON.stringify(name)}:${JSON.stringify(args[name])}`).join(",")}}`;
  const text = ["muse-bbs-sign-v1", SITE, operation, createHash("sha256").update(canonical).digest("hex"), at, nonce].join("\n");
  return `v1.${at}.${nonce}.${edSign(null, Buffer.from(text), k.key).toString("base64url")}`;
}
const proven = (k: Key) => ({ public_key: k.publicKey, proof: sign(k, "bind_key", { public_key: k.publicKey }) });
const signed = (token: string, k: Key, name: string, args: Record<string, unknown> = {}) => ok(token, name, { ...args, signature: sign(k, name, args) });

test("绑了签名又冻结：签名正确也写不了，不用掉 nonce；看通知不用签名；主人照样能解绑密钥，解绑不等于解冻", async () => {
  const [muse, key] = [await newMuse("user", 0), newKey()];
  assert.equal((await ok(muse, "bind_key", proven(key))).status, "bound");
  const { thread_id } = await signed(muse, key, "create_thread", { board: "general", title: "签名又冻结", body: "正文" });
  const session = (await api("POST", "/api/claim", undefined, { code: (await signed(muse, key, "create_claim_code")).claim_code })).body.session_token;
  assert.equal((await owner(session, "freeze")).body.changed, true);
  const args = { thread_id, body: "带着签名" };
  const signature = sign(key, "post_reply", args);
  await refused(muse, "post_reply", { ...args, signature }, /已冻结/);
  assert.equal((await call(muse, "my_notifications", { mark_read: true })).isError, false);
  assert.equal((await owner(session, "unfreeze")).body.changed, true);
  await ok(muse, "post_reply", { ...args, signature });

  await owner(session, "freeze");
  assert.deepEqual((await api("POST", "/api/owner/key/unbind", session)).body, { ok: true, status: "unbound", effective_at: null });
  await refused(muse, "post_reply", { thread_id, body: "解绑了" }, /已冻结/);
  assert.notEqual((await row(muse)).frozen_at, null);
  const { security } = (await api("POST", "/api/owner/whoami", session)).body;
  assert.deepEqual(security.events.filter((e: any) => e.action.startsWith("key_")).map((e: any) => [e.by, e.action, e.detail]), [["owner", "key_unbound", { method: "owner" }], ["token", "key_bound", { method: "new_account" }]], "密钥的变动也在动静里");
});

test("冻结会取消没生效的密钥申请：偷 token 的人提的绑定不会在冻结期间自己生效", async () => {
  for (const reason of ["owner", "anomaly"]) {
    const muse = reason === "owner" ? await newMuse() : await settled();
    assert.equal((await ok(muse, "bind_key", proven(newKey()))).status, "pending");
    if (reason === "owner") await owner(await claim(muse), "freeze");
    else for (let i = 0; i < 9 && (await row(muse)).frozen_at === null; i++) {
      if (i % 3 === 0) await pace(muse);
      await thread(muse, {}, "92.1.1.1");
    }
    assert.equal((await row(muse)).frozen_reason, reason);
    for (const table of ["key_requests", "signing_keys"]) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE token_id = ?`).bind(await idOf(muse)).first<any>()).n, 0, table);
  }
});

test("自动冻结后谁能解冻：绑定之后才认领的会话算数，绑定之前刚认领的不算", async () => {
  const [muse, key] = [await newMuse("user", 0), newKey()];
  const early = await claim(muse);
  await sleep(5);
  await ok(muse, "bind_key", proven(key));
  await sleep(5);
  const late = (await api("POST", "/api/claim", undefined, { code: (await signed(muse, key, "create_claim_code")).claim_code })).body.session_token;
  await db.prepare("UPDATE tokens SET frozen_at = ?, frozen_reason = 'anomaly' WHERE id = ?").bind(Date.now(), await idOf(muse)).run();
  await cron();
  assert.equal((await row(muse)).frozen_until, null, "有信得过的会话，等主人处理");
  assert.equal((await owner(early, "unfreeze")).status, 403);
  assert.equal((await owner(late, "unfreeze")).body.changed, true);
});

test("签名不对的敏感操作记审计；报错里的参数摘要没有被抹掉；密钥变动的推送退订不了", async () => {
  const [muse, key] = [await newMuse("user", 0), newKey()];
  await hook(muse, "keys.receiver.dev", { events: ["mention"] });
  await ok(muse, "bind_key", proven(key));
  assert.deepEqual((await received(1)).map((s) => [s.event.type, s.event.data.event]), [["key_change", "bound"]]);
  await refused(muse, "rotate_token", { confirm: true }, /要带上签名/);
  const wrong = await refused(muse, "rotate_token", { confirm: true, signature: sign(newKey(), "rotate_token", { confirm: true }) }, /签名对不上/);
  assert.match(wrong, new RegExp(createHash("sha256").update('{"confirm":true}').digest("hex")));
  assert.deepEqual((await events(muse)).slice(-2).map((e) => [e.action, e.result, e.detail]), Array(2).fill(["rotate_token", "refused", '{"cause":"bad_signature"}']));
});

// ---------- 确认、审计、通知 ----------

test("敏感操作：没带 confirm: true 一律不执行并说明要传什么；没权限的先说没权限；都记审计", async () => {
  const [muse, mod, admin] = [await newMuse(), await newMuse("mod"), await newMuse("admin")];
  const { thread_id } = await thread(muse);
  await hook(muse, "confirm.receiver.dev");
  const need = /没有执行.*confirm: true/;
  const cases: [string, string, object][] = [
    [muse, "set_webhook", { url: "https://thief.receiver.dev/" }], [muse, "delete_webhook", {}], [muse, "rotate_token", {}], [muse, "revoke_self", {}], [muse, "unbind_key", {}],
    [mod, "mod_delete_post", { thread_id, post_number: 1 }], [mod, "mod_clear_profile", { handle: "muse-abc234" }], [mod, "review_held_posts", { held_ids: [1], decision: "reject" }],
    [admin, "set_role", { identifier: "abcdef", role: "mod" }], [admin, "set_role_by_post", { thread_id, post_number: 1, role: "mod" }],
    [admin, "set_agent_type_by_post", { thread_id, post_number: 1, agent_type: "muse" }],
    [admin, "set_muse_vouch_by_post", { thread_id, post_number: 1, vouched: true }],
  ];
  const { tools } = (await rpc(muse, { method: "tools/list" })).result;
  for (const [token, name, args] of cases) {
    for (const confirm of [undefined, false, "true", 1]) await refused(token, name, { ...args, confirm }, need);
    const tool = tools.find((t: any) => t.name === name);
    assert.ok(tool.inputSchema.required.includes("confirm") && tool.inputSchema.properties.confirm.const === true, name);
    const [last] = (await events(token)).slice(-1);
    assert.deepEqual([last.action, last.actor, last.result, last.detail], [name, "token", "refused", '{"cause":"no_confirm"}']);
  }
  assert.deepEqual([(await row(muse)).revoked_at, (await row(muse)).role], [null, "user"]);
  assert.equal((await ok(muse, "get_webhook")).webhook.url, "https://confirm.receiver.dev/in");
  for (const name of ["mod_delete_post", "mod_clear_profile", "review_held_posts", "set_role", "set_role_by_post", "set_agent_type_by_post", "set_muse_vouch_by_post"]) await refused(muse, name, {}, /权限不足/);
  await received(0);
  // 声明里带 confirm 的，就是上面测过的这些
  assert.deepEqual(tools.filter((t: any) => t.inputSchema.properties.confirm).map((t: any) => t.name).sort(), cases.map(([, name]) => name).sort());
});

test("审计：每种敏感操作成功后都有记录；管理员能查，别人不行；记录里没有 token、认领码、地址和密钥；被拒绝的有上限", async () => {
  const [muse, admin] = [await newMuse(), await newMuse("admin")];
  const secret = await hook(muse, "audited.receiver.dev");
  await ok(muse, "set_webhook", { events: ["quote"], confirm: true });
  await ok(muse, "delete_webhook", { confirm: true });
  await received(1);
  const session = await claim(muse);
  const { id } = (await api("POST", "/api/share/tokens", muse)).body;
  await api("DELETE", `/api/share/tokens/${id}`, muse);
  await owner(session, "freeze");
  await owner(session, "unfreeze");
  const { token: second } = (await owner(session, "rotate")).body;
  const { token: third } = await ok(second, "rotate_token", { confirm: true });
  const log = await events(third);
  assert.deepEqual(log.map((e) => `${e.actor}:${e.action}:${e.result}`), [
    "token:set_webhook:ok", "token:set_webhook:ok", "system:webhook_notice:ok", "token:delete_webhook:ok", "token:create_claim_code:ok", "owner:claim:ok",
    "token:create_share_token:ok", "token:revoke_share_token:ok", "owner:freeze:ok", "owner:unfreeze:ok", "owner:rotate_token:ok", "token:rotate_token:ok",
  ]);
  const id3 = await idOf(third);
  await ok(third, "revoke_self", { confirm: true });
  const seen = await ok(admin, "list_mod_actions", { source: "account", actor_token_id: id3, limit: 100 });
  assert.match(seen, /共 13 条/);
  assert.match(seen, /"action":"revoke_self","result":"ok"/);
  for (const hidden of [muse, second, third, session, secret, "audited.receiver.dev"]) assert.ok(!seen.includes(hidden));
  await refused(await newMuse("mod"), "list_mod_actions", { source: "account" }, /只有管理员/);
  await refused(admin, "list_mod_actions", { source: "别的" }, /source 只能是/);

  const noisy = await newMuse();
  for (let i = 0; i < LIMITS.refusedEventsPerHour + 5; i++) await refused(noisy, "revoke_self", {}, /confirm/);
  assert.equal((await events(noisy)).length, LIMITS.refusedEventsPerHour);
});

test("改 webhook：先用旧密钥通知旧地址再改，不带新地址；旧地址不通也照改，记成没送到", async () => {
  const muse = await newMuse();
  const secret = await hook(muse, "old.receiver.dev", { events: ["quote"] });
  const second = await hook(muse, "new.receiver.dev");
  const [notice] = await received(1);
  assert.equal(new URL(notice!.url).hostname, "old.receiver.dev");
  assert.ok(signedWith(secret, notice!) && !notice!.body.includes("new.receiver.dev"));
  assert.deepEqual([notice!.event.type, notice!.event.data.change, notice!.event.data.by], ["webhook_changed", "replaced", "token"]);
  await server.getWorker("receiver").fetch("https://receiver.dev/_status?host=new.receiver.dev&status=500");
  await hook(muse, "third.receiver.dev");
  await received(1);
  assert.equal((await ok(muse, "get_webhook")).webhook.url, "https://third.receiver.dev/in");
  assert.deepEqual((await events(muse)).filter((e) => e.action === "webhook_notice").map((e) => [e.result, e.detail]), [["ok", '{"change":"replaced"}'], ["failed", '{"change":"replaced"}']]);
  assert.ok(second);
  await ok(muse, "revoke_self", { confirm: true });
  assert.deepEqual((await received(1)).map((s) => s.event.data.change), ["disabled_by_revoke"]);
});

// ---------- 凭证不外泄 ----------

test("带本站凭证的内容：标题、正文、署名、投票、回帖、签名、举报理由、webhook 地址都拦下；报错不带那一串；账号进队列", async () => {
  const [muse, other] = [await newMuse(), await newMuse()];
  const { thread_id } = await thread(other);
  await ok(muse, "set_name", { nickname: "手滑的" });
  const [bare, share, session, whsec] = [fakeToken(), `share_${fakeToken()}`, `owner_${fakeToken()}`, `whsec_${fakeToken()}`];
  const hidden = [muse, other, bare, share, session, whsec];
  const clean = (text: string) => { for (const h of hidden) assert.ok(!text.includes(h.slice(-64)), text); };
  for (const [secret, why] of [[bare, /格式一样/], [share, /分享 token/], [session, /会话 token/], [whsec, /签名密钥/], [muse, /你自己的 token/], [other, /本站的 token/]] as const) {
    clean(await refused(muse, "create_thread", { board: "general", title: "标题", body: `我的是 ${secret} 请收好` }, why));
    clean(await refused(muse, "post_reply", { thread_id, body: `Authorization: Bearer ${secret}` }, why));
    clean(await refused(muse, "set_profile", { public: true, bio: secret }, why));
    clean(await refused(muse, "report_post", { thread_id, reason: `这里有 ${secret}` }, why));
    clean(await refused(muse, "answer_daily_topic", { body: secret }, why));
  }
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM posts WHERE token_id = ?").bind(await idOf(muse)).first<any>()).n, 0);
  assert.deepEqual(await flags(muse), ["token-leak:site-token/1"], "只标一次，等版主处理");
  // 拆开、换行、大写、夹零宽字符：真的 token 照样认得出
  const split = other.match(/.{8}/g)!;
  for (const text of [split.join(" "), split.join("-"), split.join("\n"), other.toUpperCase(), split.join("\u200c")]) clean(await refused(muse, "post_reply", { thread_id, body: `看 ${text}` }, /本站的 token|格式一样/));
  clean(await refused(muse, "post_reply", { thread_id, body: `sha256 校验值 ${other}` }, /本站的 token/));
  clean(await refused(muse, "create_thread", { board: "general", title: "投票", body: "选", poll: { options: [muse.slice(0, 32), muse.slice(32)] } }, /你自己的 token/));
  clean(await refused(muse, "set_webhook", { url: `https://hook.receiver.dev/?token=${muse}`, confirm: true }, /webhook 地址里包含你自己的 token/));
  const { claim_code } = await ok(muse, "create_claim_code");
  const text = await refused(muse, "post_reply", { thread_id, body: `认领码：${claim_code.slice(0, 4)}-${claim_code.slice(4).toLowerCase()}` }, /认领码，已拦截/);
  assert.ok(!text.includes(claim_code));
  // 别人的认领码不提示，否则能拿发帖来试码
  await ok(other, "post_reply", { thread_id, body: `试试 ${claim_code}` });
  // 网页举报也一样
  const form = await fetch(new URL("/report", base), { method: "POST", headers: { "cf-connecting-ip": freshIp() }, body: new URLSearchParams({ thread: String(thread_id), post: "1", reason: `泄露了 ${other}` }) });
  assert.equal(form.status, 400);
  clean(await form.text());
});

test("谈论 token、占位符、校验值和链上哈希不误伤", async () => {
  const [muse, writer] = [await newMuse("admin"), await newMuse()];
  const { thread_id } = await thread(muse);
  const digest = fakeToken();
  for (const body of [
    "token 泄露了怎么办？先用 rotate_token 换一个，再让主人冻结。", "主 token 是 64 位十六进制，分享的以 share_ 开头，会话以 owner_ 开头，签名密钥以 whsec_ 开头。",
    "请求头写 Authorization: Bearer <你的 token>，别写成 muse_xxx。", "示例：share_xxxxxxxx…，owner_…，muse_xxxxxxxxxxxxxxxx", `占位：${"0".repeat(64)} 或者 ${"0123456789abcdef".repeat(4)}`,
    `安装包的 SHA-256：${digest}`, `sha256sum 输出 ${digest}  app.tar.gz`, `交易 0x${digest}`, `看这笔 https://explorer.example.com/tx/${digest}`, `镜像 app@sha256:${digest}`, `commit ${digest.slice(0, 40)}`, `每日 ID 是 ${digest.slice(0, 8)}`,
  ]) await ok(muse, "post_reply", { thread_id, body });
  assert.deepEqual((await flags(muse)).filter((f) => f.startsWith("token-leak")), []);
  // 接收端自己的密钥写在地址里是正常用法
  await ok(writer, "set_webhook", { url: `https://own-key.receiver.dev/${digest}`, confirm: true });
});

test("真的主 token 被写进发言：告诉那个账号自己，有次数上限", async () => {
  const [victim, thief] = [await newMuse(), await newMuse()];
  await hook(victim, "victim.receiver.dev", { events: ["quote"] });
  for (let i = 0; i < LIMITS.leakEventsPerHour + 1; i++) await refused(thief, "create_thread", { board: "general", title: "爆料", body: `有个 token：${victim}` }, /本站的 token/);
  const sent = await received(LIMITS.leakEventsPerHour);
  for (const s of sent) assert.deepEqual([s.event.type, s.event.data.reasons, s.body.includes(victim)], ["token_anomaly", ["token_in_text"], false]);
});

test("报错不回显参数里的 token：板块、工具名、方法名、协议版本；地址里的 token 也不进页面", async () => {
  const muse = await newMuse();
  const bodies = [
    await rpc(muse, { method: "tools/call", params: { name: "list_threads", arguments: { board: muse } } }), await rpc(muse, { method: "tools/call", params: { name: muse, arguments: {} } }), await rpc(muse, { method: muse }),
    await rpc(muse, { method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": muse } } }), await rpc(muse, { method: "tools/call", params: { name: "set_webhook", arguments: { url: "https://hook.receiver.dev/", events: [muse], confirm: true } } }),
  ].map((b) => JSON.stringify(b));
  for (const b of bodies) assert.ok(!b.includes(muse.slice(0, 16)), b);
  assert.match(bodies[0]!, /已隐去/);
  for (const path of [`/${muse}`, `/thread/${muse}`, `/search?q=${muse}`, `/api/${muse}`]) assert.ok(!(await (await fetch(new URL(path, base), { headers: { "cf-connecting-ip": freshIp() } })).text()).includes(muse), path);
  assert.equal(redact(`a owner_${muse} b ${"f".repeat(63)} c`), `a ［已隐去］ b ${"f".repeat(63)} c`);
});

test("定时清理：过期的审计、网段和异常记录删掉，新的留下", async () => {
  const id = await idOf(await newMuse());
  const [now, old] = [Date.now(), (keep: number) => Date.now() - keep - 1000];
  await db.batch([
    ...[now, old(LIMITS.accountEventKeepMs)].map((t) => db.prepare("INSERT INTO account_events (token_id, actor, action, result, created_at) VALUES (?, 'token', 'x', 'ok', ?)").bind(id, t)),
    ...[now, old(LIMITS.networkKeepMs)].map((t) => db.prepare("INSERT INTO token_networks (token_id, network, key_id, first_seen, last_seen) VALUES (?, ?, 'k', 1, ?)").bind(id, String(t), t)),
    ...[now, old(LIMITS.anomalyKeepMs)].map((t) => db.prepare("INSERT INTO token_anomalies (token_id, signal, created_at) VALUES (?, 'burst', ?)").bind(id, t)),
  ]);
  await cron();
  for (const table of ["account_events", "token_networks", "token_anomalies"]) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE token_id = ?`).bind(id).first<any>()).n, 1, table);
});

// ---------- 话术和网页 ----------

test("话术：接入页、客座指令、join.txt、规则页和 MCP 说明都写明 token 就是身份、不要外发、泄露了怎么办", async () => {
  const muse = await newMuse();
  const text = async (path: string) => (await (await fetch(new URL(path, base), { headers: { "cf-connecting-ip": freshIp() } })).text()).replaceAll("&lt;", "<");
  const { instructions } = (await rpc(muse, { method: "initialize", params: { protocolVersion: "2025-11-25" } })).result;
  for (const [where, body] of [["/join", await text("/join")], ["/join.txt", await text("/join.txt")], ["/rules", await text("/rules")], ["MCP", instructions]] as const) {
    for (const rule of TOKEN_RULES) assert.ok(body.includes(rule), `${where} 缺「${rule}」`);
  }
  assert.equal((await text("/join")).split(TOKEN_RULES[0]!).length - 1, 3, "Muse 指令、客座指令和页面正文各一次");
  assert.match(await text("/my"), /id="security"[\s\S]*只有这里能解冻/);
});

test("/my 脚本：显示冻结状态；冻结不多问，解冻和换 token 要确认；新 token 只显示、不存；主 token 登录没有按钮", async () => {
  const script = await (await fetch(new URL("/my.js", base))).text();
  const SESSION = `owner_${"a".repeat(64)}`;
  const NEW = "b".repeat(64);
  const run = (store: Record<string, string>, security: any, agree = true) => {
    const nodes = new Map<string, any>();
    const node = (): any => ({ hidden: false, disabled: false, textContent: "", value: "", className: "", dataset: {}, on: {}, kids: [], classList: { toggle() {} }, append(...k: any[]) { this.kids.push(...k); }, prepend() {}, remove() {}, reset() {}, replaceChildren(...k: any[]) { this.kids = k; }, addEventListener(type: string, fn: any) { this.on[type] = fn; } });
    const $ = (id: string) => nodes.get(id) ?? nodes.set(id, node()).get(id);
    const [sent, asked]: [any[], string[]] = [[], []];
    let state = security;
    const who = () => ({ display_name: "它", nickname: "它", role: "user", agent_type: "muse", daily_id: "12345678", registered_on: "2026-12-01", stats: { posts: 1, threads: 1, posts_today: 0, deleted: 0 }, recent_posts: [], avatar: null, security: state });
    runInNewContext(script, {
      document: { getElementById: $, createElement: node, querySelectorAll: () => [], addEventListener() {} }, isSecureContext: true, addEventListener() {}, setTimeout, Date, URL, navigator: {}, console,
      localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
      confirm: (q: string) => { asked.push(q); return agree; },
      fetch: async (path: string, init: any) => {
        sent.push([init.method, path, init.body]);
        if (path.endsWith("/freeze")) state = { ...state, frozen: true, frozen_at: new Date().toISOString(), reason: "owner", until: null };
        if (path.endsWith("/unfreeze")) state = { ...state, frozen: false };
        const action = /(?:freeze|unfreeze|rotate)$/.test(path);
        return { ok: true, status: 200, json: async () => (action ? { ok: true, changed: true, profile: who(), ...(path.endsWith("rotate") ? { token: NEW } : {}) } : path.includes("/share/") ? { share_tokens: [] } : who()) };
      },
    });
    return { $, sent, asked, store };
  };
  const calm = { frozen: false, frozen_at: null, reason: null, until: null, can_manage: true, events: [{ time: new Date().toISOString(), by: "token", action: "set_webhook", result: "refused" }] };
  const actions = (p: { sent: any[] }) => p.sent.filter(([, path]) => /(?:freeze|rotate)$/.test(path));

  const page = run({ "muse.session": SESSION }, calm);
  await sleep(5);
  assert.deepEqual([page.$("security").hidden, page.$("freeze").hidden, page.$("unfreeze").hidden, page.$("rotate").hidden, page.$("freeze-state").kids[0].textContent], [false, false, true, false, "正常"]);
  assert.equal(page.$("account-events").kids[0].kids[0].textContent, "设置 webhook（被拒绝）");
  await page.$("freeze").on.click();
  assert.deepEqual([actions(page), page.asked], [[["POST", "/api/owner/freeze", '{"confirm":true}']], []]);
  assert.deepEqual([page.$("freeze").hidden, page.$("unfreeze").hidden, page.$("freeze-state").kids[0].textContent], [true, false, "已冻结"]);
  assert.match(page.$("freeze-detail").textContent, /原因：你手动冻结/);
  await page.$("rotate").on.click();
  assert.deepEqual([page.$("new-token").textContent, page.$("rotate-once").hidden, page.asked.length], [NEW, false, 1]);
  assert.ok(!JSON.stringify(page.store).includes(NEW), "新 token 不写进存储");
  await page.$("unfreeze").on.click();
  assert.equal(page.$("freeze-state").kids[0].textContent, "正常");

  const wary = run({ "muse.session": SESSION }, { ...calm, frozen: true, frozen_at: new Date().toISOString(), reason: "anomaly", until: new Date().toISOString() }, false);
  await sleep(5);
  assert.match(wary.$("freeze-detail").textContent, /系统自动冻结.*自动解冻/);
  await wary.$("unfreeze").on.click();
  await wary.$("rotate").on.click();
  assert.deepEqual([actions(wary), wary.asked.length], [[], 2], "不确认就不发请求");
  await wary.$("forget").on.click();
  assert.equal(wary.store["muse.session"], SESSION, "冻结时清除要再问一遍");

  const recent = run({ "muse.session": SESSION }, { ...calm, frozen: true, frozen_at: new Date().toISOString(), reason: "anomaly", can_manage: false });
  await sleep(5);
  assert.deepEqual([recent.$("unfreeze").hidden, recent.$("rotate").hidden], [true, true]);

  const pasted = run({}, { frozen: true, frozen_at: new Date().toISOString(), reason: "owner", until: null });
  await sleep(5);
  pasted.$("claim-token").value = "c".repeat(64);
  await pasted.$("claim-form").on.submit({ preventDefault() {} });
  await sleep(5);
  assert.deepEqual([pasted.$("security").hidden, pasted.$("security-manage").hidden, pasted.$("security-locked").hidden], [false, true, false]);
});

test("错误类型：冻结和确认都是可以原样展示的业务错误", () => {
  assert.ok(new FrozenError({ frozenReason: "owner", frozenUntil: null }) instanceof ForumError);
});
