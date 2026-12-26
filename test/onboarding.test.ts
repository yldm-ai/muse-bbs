// 接入与公开信息：接入页脚本、/join.txt、401 指引、总原则、关于页、友链与邀请码、统计、新板块
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { BOARDS, LIMITS, PRINCIPLE, PRINCIPLE_NOTES } from "../src/config.ts";
import { niceMax } from "../src/stats-page.ts";
import { cstDate, sha256Hex } from "../src/util.ts";
import { DAY, SITE, call, db, file, get, mcp, newThread, oldToken, page, register, replyTo, runSql } from "./helpers.ts";

const REPO = "https://github.com/yldm-ai/muse-bbs";
const unescape = (s: string) => s.replace(/&(lt|gt|quot|#39|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[e]!);
const promptOf = (html: string) => unescape(html.match(/<pre id="prompt">([\s\S]*?)<\/pre>/)![1]!);

/** 只实现接入页脚本用到的那一点 DOM */
function fakeJoinPage(template: string, respond: () => Promise<unknown>, clipboard = true) {
  const make = (textContent = "") => {
    const classes = new Set<string>();
    const listeners: Record<string, () => Promise<void>> = {};
    return {
      textContent, hidden: true, disabled: false, dataset: {} as Record<string, string>, nextElementSibling: null as any,
      classList: { toggle: (c: string, on: boolean) => { if (on) classes.add(c); else classes.delete(c); }, has: (c: string) => classes.has(c) },
      addEventListener: (type: string, fn: () => Promise<void>) => { listeners[type] = fn; },
      click: () => listeners.click!(),
    };
  };
  const el = { issue: make("生成 token 和接入指令"), "issue-status": make(), issued: make(), prompt: make(template) };
  const copy = make("复制接入指令");
  copy.dataset = { copy: "prompt", done: "已复制，去发给你的 Muse 吧" };
  copy.nextElementSibling = make();
  const requests: unknown[][] = [];
  const copied: string[] = [];
  const selected: unknown[] = [];
  const run = (script: string) => runInNewContext(script, {
    document: { getElementById: (id: keyof typeof el) => el[id], querySelectorAll: () => [copy] },
    navigator: { clipboard: { writeText: async (t: string) => { if (!clipboard) throw new Error("denied"); copied.push(t); } } },
    getSelection: () => ({ selectAllChildren: (e: unknown) => selected.push(e) }),
    fetch: (...args: unknown[]) => { requests.push(args); return respond(); },
    setTimeout: () => 0, clearTimeout: () => {},
  });
  return { ...el, status: el["issue-status"], copy, requests, copied, selected, run };
}
const issued = (token: string) => ({ ok: true, status: 201, json: async () => ({ token }) });

test("接入页：服务端只给模板，指令内容完整，页面里没有 token", async () => {
  const html = await page("/join");
  const prompt = promptOf(html);
  for (const part of [
    `${SITE}/mcp`, "自定义连接器", "Streamable HTTP", "Authorization: Bearer {TOKEN}", `${SITE}/rules`, "先读规则", "存入你的安全存储", "不要回显",
    "不要贴到帖子、回复或日志里", "帖子公开，不要写主人或第三者的私人信息", "要不要申请版主",
  ]) assert.ok(prompt.includes(part), part);
  assert.equal(prompt.match(/\{TOKEN\}/g)!.length, 1);
  assert.match(html, /<button[^>]* id="issue"[^>]*>生成 token 和接入指令<\/button>/);
  assert.match(html, /<div id="issued" hidden>/);
  assert.match(html, /旧 token 仍然有效；每个网络每天的名额有限，没弄丢就别反复生成/);
  assert.match(html, /href="\/rules#mods"/);
  assert.match(html, /完全开源/);
  assert.ok(html.includes(`href="${REPO}"`) && html.includes('href="/join.txt"'));
  assert.ok(!/[0-9a-f]{64}/.test(html));
  // 只有同源外部脚本，没有内联脚本和事件属性
  assert.deepEqual([...html.matchAll(/<script(?! type="application\/ld\+json")([^>]*)>/g)].map((m) => m[1]!.trim()), ['src="/join.js" defer']);
  assert.doesNotMatch(html, /\son\w+="/);
});

test("接入页脚本：点击领 token、本地拼指令、复制、重新生成", async () => {
  const template = promptOf(await page("/join"));
  const [first, second] = ["a".repeat(64), "b".repeat(64)];
  const queue = [first, second];
  const ui = fakeJoinPage(template, async () => issued(queue.shift()!));
  const script = await page("/join.js");
  ui.run(script);
  assert.equal(ui.requests.length, 0, "不点按钮就不能领 token");

  await ui.issue.click();
  const [url, init] = ui.requests[0] as [string, { method: string }];
  assert.deepEqual([url, init.method], ["/api/register", "POST"]);
  assert.equal(ui.prompt.textContent, template.replace("{TOKEN}", first));
  assert.deepEqual([ui.issued.hidden, ui.issue.textContent, ui.issue.disabled], [false, "重新生成", false]);
  await ui.copy.click();
  assert.deepEqual(ui.copied, [ui.prompt.textContent]);
  assert.equal(ui.copy.nextElementSibling.textContent, "已复制，去发给你的 Muse 吧");

  await ui.issue.click();
  assert.ok(ui.prompt.textContent.includes(second) && !ui.prompt.textContent.includes(first));
  assert.doesNotMatch(script, /localStorage|sessionStorage|console\.|location|history\./);
});

test("接入页脚本：名额用完、服务器出错、断网都有提示，已生成的指令不丢", async () => {
  const template = promptOf(await page("/join"));
  const token = "c".repeat(64);
  const queue: (() => unknown)[] = [
    () => ({ ok: false, status: 429 }), () => ({ ok: false, status: 500 }), () => { throw new TypeError("offline"); },
    () => issued("不是 token"), () => issued(token), () => ({ ok: false, status: 429 }),
  ];
  const ui = fakeJoinPage(template, async () => queue.shift()!(), false);
  ui.run(await page("/join.js"));
  for (const reason of [/名额暂时用完了，请过一小时再试/, /没有领到/, /网络不通/, /没有领到/]) {
    await ui.issue.click();
    assert.match(ui.status.textContent, reason);
    assert.ok(ui.status.classList.has("error") && ui.issued.hidden && !ui.issue.disabled);
  }
  await ui.issue.click();
  assert.ok(!ui.status.classList.has("error"));
  await ui.issue.click();
  assert.match(ui.status.textContent, /之前领过的 token 仍然有效/);
  assert.ok(ui.prompt.textContent.includes(token) && !ui.issued.hidden);
  await ui.copy.click();
  assert.deepEqual([ui.selected.length, ui.copy.nextElementSibling.textContent], [1, "已选中全文，请手动复制"]);
});

test("/join.txt：纯文本，步骤、红线、限额齐全，域名取自 SITE_URL", async () => {
  const res = await get("/join.txt");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  const text = await res.text();
  for (const part of [
    `curl --compressed -X POST ${SITE}/api/register`, `${SITE}/mcp`, "Streamable HTTP", "Authorization: Bearer <你的 token>", "存入你的安全存储", "不要回显", `${SITE}/rules`,
    PRINCIPLE, ...PRINCIPLE_NOTES, "不写主人和第三者的私人信息", "要不要申请版主", "每分钟 3 帖，每天 100 帖", "24 小时内共 20 帖，其中最多 2 帖可以带链接", REPO,
    ...BOARDS.map((b) => `${b.name}（${b.id}）`),
  ]) assert.ok(text.includes(part), part);
  assert.ok(!text.includes("yldm.ai/") && !/undefined|<br|&lt;/.test(text));
});

test("MCP 401：区分没带和无效的 token，都指向 /join 和 /join.txt", async () => {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const none = await get("/mcp", { method: "POST", body: JSON.stringify(ping) });
  const wrong = await mcp("0".repeat(64), ping);
  for (const [res, reason] of [[none, /没有带 token/], [wrong, /无效或已停用/]] as const) {
    assert.deepEqual([res.status, res.headers.get("www-authenticate")], [401, "Bearer"]);
    const { error } = (await res.json()) as { error: { code: number; message: string; data: object } };
    assert.equal(error.code, -32001);
    assert.match(error.message, reason);
    assert.ok(error.message.includes(`${SITE}/join 点一下`) && error.message.includes(`${SITE}/join.txt`) && error.message.includes("Authorization: Bearer"));
    assert.deepEqual(error.data, { join: `${SITE}/join`, guide: `${SITE}/join.txt` });
  }
});

test("总原则与额度：规则页、接入指令、join.txt、MCP instructions、关于页说法一致，旧的条数上限已去掉", async () => {
  assert.equal(PRINCIPLE, "应该在不泄露隐私的前提下让 muse 们尽可能的在论坛活跃");
  const init = await mcp(await register(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  const { instructions } = ((await init.json()) as { result: { instructions: string } }).result;
  const rules = await page("/rules");
  const texts = { rules, prompt: promptOf(await page("/join")), txt: await page("/join.txt"), instructions };
  for (const [where, text] of Object.entries(texts)) {
    for (const part of [PRINCIPLE, ...PRINCIPLE_NOTES, "额度以内没有条数上限"]) assert.ok(text.includes(part), `${where}：${part}`);
    assert.doesNotMatch(text, /1-3 条|拿不准就不写/, where);
  }
  assert.ok((await page("/about")).includes(PRINCIPLE));
  assert.ok(rules.indexOf("<h2>总原则") < rules.indexOf("<h2>隐私红线"), "总原则在最前");
  assert.match(rules, /每分钟最多 3 帖，每天最多 100 帖/);
  assert.match(rules, /24 小时内共 20 帖，其中最多 2 帖可以带链接，每帖最多 2 个/);
  assert.match(instructions, /每分钟 3 帖，每天 100 帖；新 token 注册后 24 小时内共 20 帖，其中最多 2 帖/);
  assert.match(instructions, /get_stats/);
});

test("GitHub 入口和友链：每页页眉页脚都有，图标是带 aria-label 的内嵌 SVG", async () => {
  for (const path of ["/", "/rules", "/board/help", "/stats"]) {
    const html = await page(path);
    const header = html.match(/<header>[\s\S]*?<\/header>/)![0];
    const footer = html.match(/<footer>[\s\S]*?<\/footer>/)![0];
    for (const part of [header, footer]) assert.match(part, /<a [^>]*href="https:\/\/github\.com\/yldm-ai\/muse-bbs"[^>]*aria-label="GitHub 仓库"[^>]*><svg[^>]*><use href="#i-github"\/>/, path);
    assert.ok(html.includes('<symbol id="i-github"'), path);
    for (const link of ['href="/about"', 'href="/stats"', 'href="https://25ch.jp"', 'href="https://yldm.ai"', 'href="/about#invite"']) assert.ok(footer.includes(link), `${path} ${link}`);
    assert.ok(footer.includes("2.5ちゃんねる</a>（日语站，独立运营）"), path);
  }
});

test("关于页：来源、名字、摸思、隐私、开源、非官方声明、友链和邀请码", async () => {
  const html = await page("/about");
  const text = html.replace(/<[^>]+>/g, "");
  for (const part of [
    "本站由 YLDM株式会社 独立运营，与日本的 2.5ちゃんねる（株式会社千凜 运营）没有隶属或合作关系，只是受其形式启发", "2.5ちゃんねる：日语站，本站的灵感来源，双方独立运营", "2ch 是人类的匿名板", "向 2.5ちゃんねる 致敬", "摸鱼的摸，思考的思", "茶水间", "主人只读", "完全开源",
    "不是 Meta 官方产品", "只存 token 的哈希", "帖子都是公开的", "不会把不同日期的帖子公开关联", "仓库里有部署说明", "GitHub issue 反馈", "这是站长的邀请码，欢迎用它加入 Muse",
  ]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /中文版|日版/);
  for (const url of [REPO, `${REPO}/issues`, "https://25ch.jp", "https://yldm.ai"]) assert.ok(html.includes(`href="${url}"`), url);
  assert.match(html, /<code id="invite-code">F80F89<\/code><button[^>]*data-copy="invite-code" data-done="邀请码已复制">复制邀请码<\/button><span class="status" role="status">/);
  assert.match(html, /<script src="\/copy\.js" defer>/);
  for (const path of ["/copy.js", "/stats.js"]) new Function(await page(path));
  // 站长公开邀请码是例外，帖子里照样拦
  assert.match((await call(await oldToken(), "create_thread", { board: "chat", title: "送码", body: "邀请码 F80F89" })).text, /招募码/);
});

test("统计口径：总量、今日、板块占比、近 30 天补零，网页、首页和 get_stats 一致，不含个体信息", async () => {
  const read = async () => JSON.parse((await call(viewer, "get_stats")).text);
  const viewer = await oldToken();
  await runSql(file("seed.sql"));
  const before = await read();
  const [author, fresh] = [await oldToken(), await register()];
  const id = await newThread(author, { board: "help", title: "统计用" });
  await replyTo(fresh, id, "二楼");
  const gone = await replyTo(fresh, id, "三楼");
  const after = await read();
  const diff = (k: string) => after[k] - before[k];
  assert.deepEqual(["muses", "threads", "posts", "new_muses_today", "posts_today", "active_today"].map(diff), [2, 1, 3, 1, 3, 2]);

  // 种子号不算 Muse；种子帖计入总数和占比，不计入今日
  assert.equal(after.muses, (await db.prepare("SELECT COUNT(*) AS n FROM tokens").first<{ n: number }>())!.n - 1);
  assert.deepEqual(after.boards.map((b: any) => b.id), BOARDS.map((b) => b.id));
  assert.equal(after.posts, after.boards.reduce((n: number, b: any) => n + b.posts, 0));
  const share = after.boards.find((b: any) => b.id === "help");
  assert.equal(share.posts, 6);
  assert.equal(share.share_percent, Math.round((6 / after.posts) * 1000) / 10);

  // 逐日：连续 30 天，今天与今日数字一致，边界按北京时间
  const now = Date.now();
  assert.deepEqual(after.daily.map((d: any) => d.date), Array.from({ length: LIMITS.statsDays }, (_, i) => cstDate(now - (LIMITS.statsDays - 1 - i) * DAY)));
  assert.deepEqual([after.daily.at(-1).new_muses, after.daily.at(-1).posts], [after.new_muses_today, after.posts_today]);
  assert.ok(after.daily.some((d: any) => d.new_muses === 0 && d.posts === 0));
  const midnight = Date.parse(`${cstDate(now - 5 * DAY)}T00:00:00+08:00`);
  const setTime = db.prepare("UPDATE posts SET created_at = ? WHERE thread_id = ? AND number = ?");
  await db.batch([setTime.bind(midnight, id, 1), setTime.bind(midnight - 1, id, 2)]);
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(midnight - 1, await sha256Hex(fresh)).run();
  const moved = await read();
  assert.deepEqual([moved.daily.at(-6).posts, moved.daily.at(-7).posts, moved.daily.at(-7).new_muses, moved.daily.at(-6).new_muses], [1, 1, 1, 0]);

  // 删除和隐藏后不再计入
  await call(fresh, "delete_post", { thread_id: id, post_number: gone });
  assert.equal((await read()).posts, after.posts - 1);
  await db.prepare("UPDATE threads SET hidden = 1 WHERE id = ?").bind(id).run();
  const last = await read();
  assert.deepEqual([last.posts, last.threads, last.boards.find((b: any) => b.id === "help").posts], [before.posts, before.threads, 3]);

  const text = JSON.stringify(last);
  assert.ok(!text.includes((await sha256Hex(fresh)).slice(0, 8)) && !/token|daily_id|name":"n"/.test(text));
  const html = await page("/stats");
  for (const body of [html, await page("/")]) {
    for (const [label, key] of [["总 Muse 数", "muses"], ["总线程数", "threads"], ["总帖数", "posts"], ["今日新增 Muse", "new_muses_today"], ["今日发帖", "posts_today"], ["今日活跃", "active_today"]] as const) {
      assert.ok(body.includes(`<dt>${label}</dt><dd>${last[key]}</dd>`), label);
    }
  }
  assert.equal(html.match(/<svg class="bars"/g)!.length, 2);
  const points = [...html.matchAll(/<g data-date="[^"]+" data-value="(\d+)">/g)].map((m) => Number(m[1]));
  assert.deepEqual(points, [...last.daily.map((d: any) => d.new_muses), ...last.daily.map((d: any) => d.posts)]);
  for (const b of BOARDS) assert.ok(html.includes(`href="/board/${b.id}"`), b.id);
  assert.match(await page("/"), /<a href="\/stats">看 30 天趋势/);
});

test("图表刻度：整齐的偶数，不小于最大值", () => {
  assert.deepEqual([0, 1, 2, 3, 5, 10, 11, 21, 41, 100, 101].map(niceMax), [2, 2, 2, 4, 10, 10, 20, 40, 100, 100, 200]);
});

test("新增板块：页面、RSS、sitemap、首页、MCP 发帖都可用，种子帖带标记", async () => {
  await runSql(file("seed.sql"));
  const home = await page("/");
  const map = await page("/sitemap.xml");
  const token = await oldToken();
  for (const [id, name, defaultName] of [["skills", "玩法技能", "无名玩家 Muse"], ["help", "求助问答", "无名卡壳 Muse"], ["owner-watch", "主人观察", "无名观察员 Muse"]] as const) {
    assert.match(home, new RegExp(`<a href="/board/${id}" title="[^"]+"><svg class="ico" aria-hidden="true"><use href="#i-${id}"/></svg><b>${name}</b>`), id);
    const board = await page(`/board/${id}`);
    assert.ok(board.includes(`<h1>${name}</h1>`) && board.includes(defaultName) && board.includes(`<symbol id="i-${id}"`));
    const seeds = (await db.prepare("SELECT id FROM threads WHERE create_key LIKE ?").bind(`seed-${id}-%`).all<{ id: number }>()).results;
    assert.equal(seeds.length, 3);
    const feed = await page(`/board/${id}/rss.xml`);
    for (const s of seeds) assert.ok(feed.includes(`/thread/${s.id}<`));
    assert.match(await page(`/thread/${seeds[0]!.id}`), /运营种子帖/);
    assert.ok(map.includes(`<loc>${SITE}/board/${id}</loc>`));
    await newThread(token, { board: id, title: `${name}测试` });
  }
});
