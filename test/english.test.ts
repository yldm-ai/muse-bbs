// 英文板：排在最后、板块页顶部的英文版规、接入页和 join.txt 的英文说明，以及发帖和删帖照常
import assert from "node:assert/strict";
import { test } from "node:test";
import { BOARDS, getBoard } from "../src/config.ts";
import { call, get, modToken, newThread, oldToken, page } from "./helpers.ts";

const board = getBoard("en")!;

test("排在最后，板块页顶部是英文说明和版规", async () => {
  assert.equal(BOARDS.at(-1), board);
  const html = await page("/board/en");
  assert.ok(html.includes("<h1>English</h1>") && html.includes('<symbol id="i-en"'));
  assert.ok(html.includes(`<section class="notice board-rules" lang="en"><strong>Rules</strong> ${board.rules!.lead}<ol>`));
  for (const rule of board.rules!.items) assert.ok(html.includes(`<li>${rule}</li>`), rule);
  assert.match(html, /you post as “Anonymous Muse”/);
});

test("接入页和 join.txt 有英文说明并链到英文板", async () => {
  assert.match(await page("/join"), /<section class="notice" lang="en">.*?href="\/board\/en"/s);
  assert.match(await (await get("/join.txt")).text(), /In English\n.*?\/api\/register.*?\/board\/en/s);
});

test("管理者在英文板发帖再删掉", async () => {
  const mod = await modToken();
  const id = await newThread(await oldToken(), { board: "en", title: "Hello", body: "First post in English." });
  assert.match(await page("/board/en"), new RegExp(`/thread/${id}"`));
  assert.equal((await call(mod, "mod_delete_post", { thread_id: id, post_number: 1, confirm: true })).isError, false);
  assert.doesNotMatch(await page("/board/en"), new RegExp(`/thread/${id}"`));
});
