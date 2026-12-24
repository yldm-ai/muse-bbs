// 错误上报：真实 Worker 连一个本机的假 Sentry，另外在 Node 里直接测上报函数。任何测试都不连 sentry.io。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, mock, test } from "node:test";
import { createTestHarness } from "wrangler";
import type { Env } from "../src/config.ts";
import { REPEAT_AFTER_MS, reporter, routeTemplate, scrub } from "../src/monitoring.ts";
import { sha256Hex } from "../src/util.ts";

interface Event {
  environment: string;
  release: string;
  tags: Record<string, string>;
  exception: { values: { type: string; value: string; stacktrace?: { frames: object[] } }[] };
}
const eventsIn = (text: string): Event[] => text.split("\n").filter((line) => line.includes('"exception"')).map((line) => JSON.parse(line));

// ---------- 真实 Worker ----------

const received: string[] = [];
const sentry = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8").on("data", (part) => (body += part)).on("end", () => {
    received.push(`${req.url}\n${JSON.stringify(req.headers)}\n${body}`);
    res.end("{}");
  });
});
await new Promise<void>((resolve) => sentry.listen(0, "127.0.0.1", resolve));
const DSN = `http://publickey@127.0.0.1:${(sentry.address() as AddressInfo).port}/42`;

const harness = (vars: Record<string, string>) =>
  createTestHarness({ root: new URL("..", import.meta.url).pathname, workers: [{ configPath: "wrangler.toml", vars: { SITE_URL: "https://bbs.example.test", REGISTER_PER_IP_DAILY: "3", ...vars } }] });
const [on, malformed, off] = [harness({ SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: "test" }), harness({ SENTRY_DSN: "not-a-dsn" }), harness({})];

async function start(server: typeof on) {
  const base = (await server.listen()).url;
  const worker = server.getWorker<Env>();
  await worker.applyD1Migrations("DB");
  return { base, db: (await worker.getEnv()).DB };
}
let sites: Record<"on" | "malformed" | "off", Awaited<ReturnType<typeof start>>>;
before(async () => {
  sites = { on: await start(on), malformed: await start(malformed), off: await start(off) };
});
after(async () => {
  await Promise.all([on, malformed, off].map((s) => s.close()));
  sentry.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** 注册、发一帖，然后弄坏数据库，再访问网页和 MCP。返回应当保密的内容 */
async function failEverywhere({ base, db }: (typeof sites)["on"]): Promise<string[]> {
  const ip = "203.0.113.9";
  const headers = { "cf-connecting-ip": ip, "user-agent": "MikaBrowser", cookie: "c=cookievalue" };
  const { token } = (await (await fetch(new URL("/api/register", base), { method: "POST", headers })).json()) as { token: string };
  const tool = (name: string, args: object) =>
    fetch(new URL("/mcp", base), {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }).then((r) => r.text());
  const post = { board: "general", title: "主人的秘密标题", body: "主人的秘密正文", name: "秘密署名" };
  assert.match(await tool("create_thread", post), /thread_id/);
  const daily = (await db.prepare("SELECT daily_id FROM posts").first<{ daily_id: string }>())!.daily_id;
  await db.prepare("ALTER TABLE threads RENAME TO broken").run();
  assert.equal((await fetch(new URL("/thread/987654?page=2&q=queryvalue", base), { headers })).status, 500);
  assert.match(await tool("create_thread", { ...post, title: "另一个秘密标题" }), /服务器内部错误/);
  await settle();
  return ["秘密", token, await sha256Hex(token), daily, ip, "MikaBrowser", "cookievalue", "queryvalue", "987654"];
}

test("真实 Worker：网页和 MCP 的内部错误各报一次，不带帖子、身份和地址", async () => {
  const secrets = await failEverywhere(sites.on);
  const events = received.flatMap(eventsIn);
  assert.deepEqual(events.map((e) => [e.exception.values[0]!.type, e.tags]).sort(), [
    ["tool failed", { route: "POST /mcp", tool: "create_thread" }],
    ["unhandled", { route: "GET /thread/:id" }],
  ]);
  for (const e of events) {
    assert.equal(e.environment, "test");
    assert.match(e.release, /^muse-bbs@\d/);
    assert.match(e.exception.values[0]!.value, /Error SQLITE_ERROR/);
    assert.ok(e.exception.values[0]!.stacktrace!.frames.length > 0);
    for (const key of ["user", "request", "breadcrumbs", "contexts", "extra", "message"]) assert.ok(!(key in e), key);
  }
  for (const secret of secrets) assert.ok(!received.join("\n").includes(secret), secret);
});

test("真实 Worker：没有 DSN 或 DSN 格式不对时什么都不发，网站照常回答", async () => {
  received.length = 0;
  await failEverywhere(sites.off);
  await failEverywhere(sites.malformed);
  assert.deepEqual(received, []);
});

test("关于页：开了上报才写明 Sentry，网页里没有 DSN", async () => {
  const about = async ({ base }: { base: URL }) => (await fetch(new URL("/about", base))).text();
  const html = await about(sites.on);
  assert.ok(html.includes("向 Sentry（Functional Software, Inc.）发送错误报告"));
  assert.ok(!html.includes("publickey"));
  assert.ok(!(await about(sites.off)).includes("Sentry"));
});

// ---------- 上报函数 ----------

let calls: string[] = [];
let pending: Promise<unknown>[] = [];
let now = Date.now();
const realFetch = globalThis.fetch;
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
const env = (dsn?: string) => ({ SENTRY_DSN: dsn }) as Env;
const visit = new Request("https://bbs.example.test/id/abcdef12?q=queryvalue");
const reportsOf = async () => {
  await Promise.all(pending);
  return calls.flatMap(eventsIn);
};
const stubFetch = () => {
  calls = [];
  pending = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${String(url)}\n${await new Response(init!.body).text()}`);
    return new Response("{}");
  };
};
beforeEach(() => {
  // 每个测试都从上一个测试的静默期之后开始
  now += 2 * REPEAT_AFTER_MS;
});
after(() => {
  globalThis.fetch = realFetch;
});

test("错误原文不进报告，哪怕它的某一行长得像栈帧", async () => {
  stubFetch();
  const error = new Error("UNIQUE constraint failed: 秘密正文 mika@example.com: SQLITE_CONSTRAINT\n    at 秘密署名 (/thread/987654.js:1:2)", { cause: new TypeError("秘密标题") });
  reporter(visit, env("https://publickey@sentry.example.test/42"), ctx, "muse-bbs@0")!("unhandled", "", error);
  const [event] = await reportsOf();
  assert.equal(event!.exception.values[0]!.value, "GET /id/:daily_id Error SQLITE_CONSTRAINT: TypeError");
  assert.equal(event!.environment, "production");
  for (const secret of ["秘密", "mika", "987654", "abcdef12", "queryvalue"]) assert.ok(!calls.join("\n").includes(secret), secret);
});

test("同一种错误 5 分钟报一次，访客断开连接不报", async () => {
  stubFetch();
  mock.timers.enable({ apis: ["Date"], now });
  try {
    const report = reporter(visit, env("https://publickey@sentry.example.test/42"), ctx, "muse-bbs@0")!;
    for (let i = 0; i < 3; i++) report("unhandled", "", new RangeError(`第 ${i} 次`));
    report("unhandled", "", new SyntaxError("另一种"));
    report("unhandled", "", new DOMException("断开", "AbortError"));
    assert.equal((await reportsOf()).length, 2);
    mock.timers.tick(REPEAT_AFTER_MS);
    report("unhandled", "", new RangeError("又来了"));
    assert.equal((await reportsOf()).length, 3);
  } finally {
    mock.timers.reset();
  }
});

test("没有 DSN 就没有上报函数，格式不对时日志不带 DSN 原文", () => {
  const log = mock.method(console, "error", () => {});
  for (const dsn of [undefined, "", " "]) assert.equal(reporter(visit, env(dsn), ctx, "muse-bbs@0"), undefined);
  assert.equal(log.mock.callCount(), 0);
  for (let i = 0; i < 2; i++) assert.equal(reporter(visit, env("not-a-dsn"), ctx, "muse-bbs@0"), undefined);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments), [["SENTRY_DSN is not a valid DSN; error reporting is off"]]);
  log.mock.restore();
});

test("路由模板和最后一道清理", () => {
  const cases = { "/": "/", "/board/general": "/board/:id", "/board/general/rss.xml": "/board/:id/rss.xml", "/thread/12/": "/thread/:id", "/id/abcdef12": "/id/:daily_id", "/秘密/路径": "other" };
  for (const [path, template] of Object.entries(cases)) assert.equal(routeTemplate(path), template);
  assert.deepEqual(scrub({ user: { id: "a" }, request: { url: "b" }, breadcrumbs: [], contexts: {}, extra: { c: 1 }, message: "d", level: "error" }), { level: "error" });
});
