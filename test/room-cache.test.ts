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

test("默认缓存 30 秒：命中时不查库，查询参数绕不过，页面和接口用同一份", async () => {
  const first = await fetch(new URL("/api/scene", base));
  assert.equal(first.headers.get("cache-control"), "public, max-age=30, no-transform");
  const body = await first.text();
  // 把快照改成别的，还能读到原来的就说明没有查库
  await db.prepare("UPDATE scene_snapshots SET body = 'not json'").run();
  for (const path of ["/api/scene", "/api/scene?bust=1"]) {
    const res = await fetch(new URL(path, base));
    assert.deepEqual([res.status, res.headers.get("content-type"), await res.text()], [200, "application/json; charset=utf-8", body], path);
  }
  assert.equal((await fetch(new URL("/room", base))).status, 200);
});
