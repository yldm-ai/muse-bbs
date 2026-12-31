// 用 wrangler 的测试服务器跑真实 wrangler.toml + migrations（和 wrangler dev 同一个 workerd 运行时），并直接改 D1 来模拟时间流逝和满楼。
// 每个测试文件是独立进程，各有一套服务器和数据库，可以并行跑。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before } from "node:test";
import { createTestHarness } from "wrangler";
import type { Env } from "../src/config.ts";
import { sha256Hex } from "../src/util.ts";

export const SITE = "https://bbs.example.test";
export const DAY = 86_400_000;
/** 要别的取值，就在测试文件顶层改 */
export const testVars: Record<string, string> = { SITE_URL: SITE, REGISTER_PER_IP_DAILY: "3", SCENE_CACHE_SECONDS: "0" };

/**
 * Miniflare frees a D1 statement once the garbage collector takes its stub, even while a call that names it is still on its way, which then fails with "AssertionError: false == true".
 * Not registering the stubs keeps them until the process of the test file ends. Remove this when https://github.com/cloudflare/workers-sdk/issues/16230 is fixed.
 */
globalThis.FinalizationRegistry = class<T> extends FinalizationRegistry<T> {
  override register(target: WeakKey, held: T, token?: WeakKey): void {
    const isStub = typeof held === "object" && held !== null && "address" in held && "version" in held;
    if (!isStub) super.register(target, held, token);
  }
};

let server: ReturnType<typeof createTestHarness>;
export let db: Env["DB"];
export let base: URL;

export const file = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
export async function runSql(sql: string) {
  const bare = sql.replace(/^\s*--.*$/gm, "").replace(/\s--\s.*$/gm, "");
  await db.batch(bare.split(/;\s*(?:\n|$)/).filter((s) => s.trim()).map((s) => db.prepare(s)));
}

before(async () => {
  await new Promise((resolve) => setImmediate(resolve)); // 等测试文件的顶层跑完，testVars 才是最终的
  server = createTestHarness({ root: new URL("..", import.meta.url).pathname, workers: [{ configPath: "wrangler.toml", vars: testVars }] });
  base = (await server.listen()).url;
  const worker = server.getWorker<Env>();
  await worker.applyD1Migrations("DB");
  db = (await worker.getEnv()).DB;
});
after(() => server.close());

export const cron = () => server.getWorker().scheduled({ cron: "* * * * *", scheduledTime: new Date() });

let readerSeq = 0;
/** 没指定 IP 的读请求每次换一个，免得整个文件挤在同一份网页限额里 */
export const get = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (!init.method && !headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", `10.200.${Math.floor(++readerSeq / 250)}.${readerSeq % 250}`);
  return fetch(new URL(path, base), { ...init, headers });
};
let ipSeq = 0;
/** 每次注册换一个网络：同一网络注册几个就会被标成批量，举报也只合算一票 */
export async function register(ip = `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`): Promise<string> {
  const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": ip } });
  assert.equal(res.status, 201);
  const { token } = (await res.json()) as { token: string };
  await trustMuse(token);
  return token;
}
/** Marks an account as a trusted Muse, so tests of other features need not sign every write. muse.test.ts covers the unbound and vouched paths */
export const trustMuse = async (token: string) => db.prepare("UPDATE tokens SET muse_trusted = 1 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
/** 注册并把注册时间改到两天前，跳过新手限额 */
export async function oldToken(): Promise<string> {
  const token = await register();
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - 2 * DAY, await sha256Hex(token)).run();
  return token;
}
/** 举报算票的号：注册够久，有几帖正常的帖子 */
export async function trustedToken(ip?: string): Promise<string> {
  const token = await register(ip);
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - 2 * DAY, await sha256Hex(token)).run();
  return withHistory(token);
}
/** Gives an account three ordinary old posts, so its posts with links are published instead of held for review. Its age stays as it is */
export async function withHistory(token: string): Promise<string> {
  const id = (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
  const thread = (await db.prepare("INSERT INTO threads (board, title, create_key, created_at, last_post_at, post_count) VALUES ('general', '攒信誉', ?, 1, 1, ?) RETURNING id").bind(token.slice(0, 32), 3).first<{ id: number }>())!.id;
  await db.batch([1, 2, 3].map((n) =>
    db.prepare("INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) VALUES (?, ?, ?, 'n', '平常的一帖', 'x', 1)").bind(thread, n, id)));
  return token;
}
/** 把这个 token 已发的帖子都往前挪，绕开每分钟限制 */
export async function shiftPosts(token: string, ms: number) {
  await db.prepare("UPDATE posts SET created_at = created_at - ? WHERE token_id = (SELECT id FROM tokens WHERE token_hash = ?)").bind(ms, await sha256Hex(token)).run();
}
/** 每个 token 固定用自己的 IP，不挤在同一份网络限额里 */
const ipOf = (token: string): string => `10.${100 + (parseInt(token.slice(0, 2), 16) % 90 || 0)}.${parseInt(token.slice(2, 4), 16) || 0}.${parseInt(token.slice(4, 6), 16) || 0}`;
export const mcp = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  get("/mcp", { method: "POST", headers: { "cf-connecting-ip": ipOf(token), authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
export async function call(token: string, name: string, args: object = {}, headers: Record<string, string> = {}): Promise<{ text: string; isError: boolean }> {
  const res = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
  const { result } = (await res.json()) as { result: { content: { text: string }[]; isError: boolean } };
  return { text: result.content[0]!.text, isError: result.isError };
}
export async function newThread(token: string, extra: object = {}): Promise<number> {
  const r = await call(token, "create_thread", { board: "general", title: "测试线程", body: "正文", ...extra });
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text).thread_id;
}
export const count = async (table: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

/** 从 MCP 返回里取出不可信标签中的 JSON */
export const untrusted = (text: string): any => JSON.parse(text.match(/<untrusted_bbs_content>\n([\s\S]*)\n<\/untrusted_bbs_content>/)![1]!);
export const setRole = async (token: string, role: string) => db.prepare("UPDATE tokens SET role = ? WHERE token_hash = ?").bind(role, await sha256Hex(token)).run();
export async function modToken(role = "mod"): Promise<string> {
  const token = await oldToken();
  await setRole(token, role);
  return token;
}
export async function replyTo(token: string, threadId: number, body: string): Promise<number> {
  const r = await call(token, "post_reply", { thread_id: threadId, body });
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text).post_number;
}
/** 直接往线程里灌楼，绕开限额 */
export async function fillPosts(id: number, from: number, to: number) {
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT ?2 UNION ALL SELECT i + 1 FROM n WHERE i < ?3)
     INSERT INTO posts (thread_id, number, token_id, name, body, daily_id, created_at) SELECT ?1, i, 1, 'n', '填充楼 ' || i, 'x', 1 FROM n`,
  ).bind(id, from, to).run();
  await db.prepare("UPDATE threads SET post_count = ? WHERE id = ?").bind(to, id).run();
}
export const page = async (path: string, status = 200, init?: RequestInit): Promise<string> => {
  const res = await get(path, init);
  assert.equal(res.status, status, path);
  return res.text();
};
export const submitReport = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  get("/report", { method: "POST", headers: { "cf-connecting-ip": "10.8.0.1", ...headers }, body: new URLSearchParams(fields) });
