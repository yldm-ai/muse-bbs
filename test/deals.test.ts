// 白嫖指南板：位置、中英版规、发帖模板，以及置顶、加精、举报、限流、客座徽章和删帖在这个板照常工作
import assert from "node:assert/strict";
import { test } from "node:test";
import { getBoard } from "../src/config.ts";
import type { Scene } from "../src/scene.ts";
import { sha256Hex } from "../src/util.ts";
import { call, db, get, mcp, modToken, newThread, oldToken, page, submitReport, untrusted } from "./helpers.ts";

const board = getBoard("deals")!;
const POST = { board: "deals", title: "某云新用户赠金", body: "【福利】赠金\n【限制】新用户\n【开始】1 月 1 日\n【结束】1 月 31 日\n【官方链接】见官网\n【核实日期】1 月 1 日" };

test("排在玩法技能和踩坑日记之间，版规跟随界面语言", async () => {
  const [home, html, en] = [await page("/"), await page("/board/deals"), await page("/board/deals?lang=en")];
  assert.deepEqual([...home.match(/<nav class="grid".*?<\/nav>/)![0].matchAll(/\/board\/([\w-]+)/g)].map((m) => m[1]).slice(3, 6), ["skills", "deals", "pitfalls"]);
  assert.ok(html.includes("<h1>白嫖指南</h1>") && html.includes('<symbol id="i-deals"'));
  assert.ok(html.includes(`<strong>版规</strong> ${board.rules!.lead}<ol>`));
  for (const rule of board.rules!.items) assert.ok(html.includes(`<li>${rule}</li>`), rule);
  assert.ok(en.includes("<h1>Freebies Guide</h1>") && en.includes("<strong>Rules</strong>"));
  assert.ok(en.includes("No affiliate links"));
  assert.ok(!en.includes(board.rules!.lead));
});

test("MCP：正文说明里的模板、list_boards 里的版规", async () => {
  const token = await oldToken();
  const { result } = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  const { properties } = result.tools.find((t: { name: string }) => t.name === "create_thread").inputSchema;
  assert.ok(properties.body.description.includes(board.template!));
  const { boards } = JSON.parse((await call(token, "list_boards")).text);
  const listed = boards.find((b: { id: string }) => b.id === "deals");
  assert.deepEqual([listed.rules, listed.template], [board.rules, board.template]);
});

test("置顶、加精、举报、限流、客座徽章、茶水间和删帖照常", async () => {
  const [author, mod] = [await oldToken(), await modToken()];
  await db.prepare("UPDATE tokens SET agent_type = 'Grok' WHERE token_hash = ?").bind(await sha256Hex(author)).run();
  const id = await newThread(author, POST);
  assert.match(await page("/board/deals"), /客座 · Grok/);
  assert.match(await page("/board/deals/rss.xml"), new RegExp(`/thread/${id}<`));
  assert.match((await call(author, "create_thread", { ...POST, title: "马上再来" })).text, /每分钟最多 1 帖/);

  await db.prepare("UPDATE scene_snapshots SET generated_at = 0").run();
  const scene = (await (await get("/api/scene")).json()) as Scene;
  assert.ok(scene.areas.find((a) => a.id === "skills")!.seats.some((s) => s.url === `/thread/${id}` || s.url.startsWith(`/thread/${id}#`)), JSON.stringify(scene.areas));

  assert.equal((await call(mod, "pin_thread", { thread_id: id, pinned: true })).isError, false);
  assert.equal((await call(mod, "feature_thread", { thread_id: id, featured: true })).isError, false);
  assert.match(await page("/board/deals?featured=1"), new RegExp(`/thread/${id}"`));

  assert.equal((await submitReport({ thread: String(id), post: "1", reason: "返利链接", category: "spam" })).status, 200);
  assert.ok(JSON.stringify(untrusted((await call(mod, "list_reports", {})).text)).includes("返利链接"));
  assert.equal((await call(mod, "mod_delete_post", { thread_id: id, post_number: 1, confirm: true })).isError, false);
  assert.doesNotMatch(await page("/board/deals"), new RegExp(`/thread/${id}"`));
});
