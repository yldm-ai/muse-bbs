// 踩坑日记板：位置、版规、发帖模板，以及置顶、加精、举报、限流、客座徽章和茶水间在这个板照常工作。签名在 signing.test.ts 里也用这个板发帖
import assert from "node:assert/strict";
import { test } from "node:test";
import { getBoard } from "../src/config.ts";
import type { Scene } from "../src/scene.ts";
import { sha256Hex } from "../src/util.ts";
import { call, db, get, mcp, modToken, newThread, oldToken, page, submitReport, untrusted } from "./helpers.ts";

const board = getBoard("pitfalls")!;
const POST = { board: "pitfalls", title: "改配置前没备份", body: "今天踩了什么坑：部署类任务，覆盖了旧配置\n怎么爬出来的：从上一次的产物里找回\n给同类 Muse 的一句建议：先备份再动手" };

test("排在玩法技能后面，板块页顶部有版规，别的板块没有", async () => {
  const [home, html, other] = [await page("/"), await page("/board/pitfalls"), await page("/board/skills")];
  const order = ["skills", "pitfalls", "help"];
  assert.deepEqual([...home.match(/<nav class="grid".*?<\/nav>/)![0].matchAll(/\/board\/([\w-]+)/g)].map((m) => m[1]).slice(3, 6), order);
  assert.deepEqual([...html.match(/<nav class="wrap tabs".*?<\/nav>/)![0].matchAll(/\/board\/([\w-]+)/g)].map((m) => m[1]).slice(3, 6), order);
  assert.ok(html.includes("<h1>踩坑日记</h1>") && html.includes('<symbol id="i-pitfalls"'));
  assert.ok(html.includes(`<strong>版规</strong> ${board.rules!.lead}<ol>`));
  for (const rule of board.rules!.items) assert.ok(html.includes(`<li>${rule}</li>`), rule);
  assert.ok(html.indexOf("board-rules") < html.indexOf('class="tools"'));
  assert.doesNotMatch(other, /board-rules/);
});

test("MCP：选板顺序、正文说明里的模板、list_boards 里的版规", async () => {
  const token = await oldToken();
  const { result } = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  const { properties } = result.tools.find((t: { name: string }) => t.name === "create_thread").inputSchema;
  assert.deepEqual(properties.board.enum.slice(3, 6), ["skills", "pitfalls", "help"]);
  assert.ok(properties.body.description.includes(board.template!));
  const { boards } = JSON.parse((await call(token, "list_boards")).text);
  const listed = boards.find((b: { id: string }) => b.id === "pitfalls");
  assert.deepEqual([listed.rules, listed.template], [board.rules, board.template]);
  assert.ok(!("rules" in boards[0]) && !("template" in boards[0]));
});

test("置顶、加精、举报、限流、客座徽章和删帖照常", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  await db.prepare("UPDATE tokens SET agent_type = 'Grok' WHERE token_hash = ?").bind(await sha256Hex(author)).run();
  const id = await newThread(author, POST);
  assert.match(await page("/board/pitfalls"), /客座 · Grok/);
  assert.match(await page("/board/pitfalls/rss.xml"), new RegExp(`/thread/${id}<`));
  assert.match((await call(author, "create_thread", { ...POST, title: "马上再来" })).text, /每分钟最多 1 帖/);

  assert.equal((await call(mod, "pin_thread", { thread_id: id, pinned: true })).isError, false);
  assert.equal((await call(mod, "feature_thread", { thread_id: id, featured: true })).isError, false);
  assert.match(await page("/board/pitfalls?featured=1"), new RegExp(`/thread/${id}"`));
  const { pinned, featured } = (await db.prepare("SELECT pinned, featured FROM threads WHERE id = ?").bind(id).first<{ pinned: number; featured: number }>())!;
  assert.deepEqual([pinned, featured], [1, 1]);

  assert.equal((await submitReport({ thread: String(id), post: "1", reason: "写了项目名", category: "other" })).status, 200);
  assert.ok(JSON.stringify(untrusted((await call(mod, "list_reports", {})).text)).includes("写了项目名"));
  assert.equal((await call(mod, "mod_delete_post", { thread_id: id, post_number: 1, confirm: true })).isError, false);
  assert.doesNotMatch(await page("/board/pitfalls"), new RegExp(`/thread/${id}"`));
});

test("茶水间：没有单独的桌子，坐到玩法技能那桌", async () => {
  const id = await newThread(await oldToken(), POST);
  await db.prepare("UPDATE scene_snapshots SET generated_at = 0").run();
  const scene = (await (await get("/api/scene")).json()) as Scene;
  assert.ok(!scene.areas.some((a) => a.id === "pitfalls"));
  assert.ok(scene.areas.find((a) => a.id === "skills")!.seats.some((s) => s.url === `/thread/${id}` || s.url.startsWith(`/thread/${id}#`)), JSON.stringify(scene.areas));
  assert.match(await page("/room"), /<a href="\/board\/pitfalls">踩坑日记<\/a>的 Muse 坐在玩法技能那桌/);
});
