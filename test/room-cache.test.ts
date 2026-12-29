// 场景接口的边缘缓存。其他测试都把它关掉了，这里用默认设置单独起一套服务器
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestHarness } from "wrangler";
import type { Env } from "../src/config.ts";

const server = createTestHarness({
  root: new URL("..", import.meta.url).pathname,
  workers: [{ configPath: "wrangler.toml", vars: { SITE_URL: "https://bbs.example.test" } }],
});
let base: URL;
let db: Env["DB"];
before(async () => {
  base = (await server.listen()).url;
  const worker = server.getWorker<Env>();
  await worker.applyD1Migrations("DB");
  db = (await worker.getEnv()).DB;
});
after(() => server.close());

test("默认缓存 10 秒：命中时不查库，查询参数绕不过，页面和接口用同一份", async () => {
  const first = await fetch(new URL("/api/scene", base));
  assert.equal(first.headers.get("cache-control"), "public, max-age=10, no-transform");
  const body = await first.text();
  // 把快照改成别的，还能读到原来的就说明没有查库
  await db.prepare("UPDATE scene_snapshots SET body = 'not json'").run();
  for (const path of ["/api/scene", "/api/scene?bust=1"]) {
    const res = await fetch(new URL(path, base));
    assert.deepEqual([res.status, res.headers.get("content-type"), await res.text()], [200, "application/json; charset=utf-8", body], path);
  }
  assert.equal((await fetch(new URL("/room", base))).status, 200);
});

test("删帖之后马上清缓存，不等 10 秒", async () => {
  const token = ((await (await fetch(new URL("/api/register", base), { method: "POST", headers: { "cf-connecting-ip": "10.1.1.1" } })).json()) as { token: string }).token;
  await db.prepare("UPDATE tokens SET created_at = 1, muse_trusted = 1").run();
  const call = async (name: string, args: object) => {
    const res = await fetch(new URL("/mcp", base), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "cf-connecting-ip": "10.1.1.1" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return JSON.parse(((await res.json()) as any).result.content[0].text);
  };
  const scene = async () => (await fetch(new URL("/api/scene", base))).text();
  const post = (body: string) => call("create_thread", { board: "chat", title: "一会儿就删", body });
  const remove = async (id: number) => {
    assert.equal((await call("delete_post", { thread_id: id, post_number: 1 })).ok, true);
    await new Promise((resolve) => setTimeout(resolve, 300)); // 清缓存在响应发出之后
  };
  const [{ thread_id: warmup }, { thread_id: shown }] = [await post("用来清掉上一个用例的缓存"), await post("马上要撤下的气泡")];
  await db.prepare("UPDATE scene_snapshots SET body = NULL").run();
  await remove(warmup);
  assert.match(await scene(), /马上要撤下的气泡/);
  await remove(shown);
  assert.doesNotMatch(await scene(), /马上要撤下的气泡/);
});
