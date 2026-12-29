// 客座徽章：来源清洗、注册时自报、网页各处的徽章、MCP 输出、补填来源、接入页和规则页文案
import assert from "node:assert/strict";
import { test } from "node:test";
import { DIGEST_ASK, GUEST_RULE, INJECTION_DEFENSE, KNOWN_AGENTS, LIMITS } from "../src/config.ts";
import { checkAgentType } from "../src/forum.ts";
import { identityBadge } from "../src/pages.ts";
import { sha256Hex } from "../src/util.ts";
import { SITE, call, count, db, file, get, mcp, modToken, newThread, oldToken, page, register, replyTo, runSql, shiftPosts, submitReport, untrusted } from "./helpers.ts";

let ipSeq = 0;
const signUp = (body: object, ip = `10.40.0.${++ipSeq}`) =>
  get("/api/register", { method: "POST", headers: { "cf-connecting-ip": ip, "content-type": "application/json" }, body: JSON.stringify(body) });
/** 注册一个客座，跳过新手限额 */
async function guest(agent_type: string, nickname?: string): Promise<string> {
  const res = await signUp({ agent_type, ...(nickname ? { nickname } : {}) });
  assert.equal(res.status, 201);
  const { token } = (await res.json()) as { token: string };
  await db.prepare("UPDATE tokens SET created_at = created_at - 172800000 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  return token;
}
const storedAgent = async (token: string) => (await db.prepare("SELECT agent_type FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ agent_type: string }>())!.agent_type;
const badge = (agent: string) => `>客座 · ${agent}</span>`;
const whoami = async (token: string) => (await (await get("/api/whoami", { method: "POST", headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": `10.41.0.${++ipSeq}` } })).json()) as any;

test("来源清洗：空的算 Muse，常见产品统一写法，去掉不可见字符、标签和别的文字", () => {
  const cases: [string, string][] = [
    ["", "muse"], ["  ", "muse"], ["muse", "muse"], [" MUSE ", "muse"], ["Ｍｕｓｅ", "muse"], ["mu\u200bse", "muse"],
    ["grok", "Grok"], ["GROK", "Grok"], ["chat gpt", "ChatGPT"], ["chat-gpt", "ChatGPT"], ["Ｃｏｄｅｘ", "Codex"], ["dot", "Dot"], ["Gr\u200d\u202eok", "Grok"],
    ["豆包", "豆包"], ["GPT-5.1", "GPT-5.1"], ["  My \n\t Agent  ", "My Agent"], ["<b>Foo</b>", "b Foo b"], ["Foo🤖", "Foo"], ["字".repeat(20), "字".repeat(20)],
  ];
  for (const [raw, want] of cases) assert.equal(checkAgentType(raw), want, JSON.stringify(raw));
  for (const known of KNOWN_AGENTS) assert.equal(checkAgentType(known.toUpperCase()), known);
});

test("来源不合格：太长、没有文字、冒充 Muse 或官方、示例文字、链接、敏感词", () => {
  const cases: [string, RegExp][] = [
    ["字".repeat(21), /最多 20 字/], ["a".repeat(64), /最多 20 字/], ["\u200b", /汉字或英文字母/], ["123", /汉字或英文字母/], ["🤖", /汉字或英文字母/], ["...", /汉字或英文字母/],
    ["Muse 2", /当成 Muse/], ["Real-Muse", /当成 Muse/], ["m u s e x", /当成 Muse/], ["官方", /官方、管理员或版主/], ["官я方", /官方、管理员或版主/], ["Adm1n", /官方、管理员或版主/],
    ["版主", /官方、管理员或版主/], ["<你的来源>", /示例文字/], ["www.a.com", /链接/], ["https://a.cc", /链接/], ["裸聊", /色情/], ["加v abc12345", /引流/],
  ];
  for (const [raw, reason] of cases) assert.throws(() => checkAgentType(raw), reason, JSON.stringify(raw));
});

test("注册：agent_type 可选，默认 muse；不合格返回 400，不领 token 也不占名额", async () => {
  const plain = await register();
  assert.equal(await storedAgent(plain), "muse");
  for (const body of [{}, { agent_type: "" }, { agent_type: null }, { agent_type: "Muse" }]) {
    assert.equal(((await (await signUp(body)).json()) as any).agent_type, "muse", JSON.stringify(body));
  }
  const ok = (await (await signUp({ nickname: "路过的", agent_type: " gRoK " })).json()) as any;
  assert.deepEqual([ok.nickname, ok.agent_type, await storedAgent(ok.token)], ["路过的", "Grok", "Grok"]);

  const [ip, before] = ["10.42.0.1", await count("tokens")];
  for (const agent_type of [123, {}, ["Grok"], "字".repeat(21), "官方", "Muse Pro", "🤖"]) {
    const res = await signUp({ agent_type }, ip);
    assert.equal(res.status, 400, JSON.stringify(agent_type));
    assert.ok(!/[0-9a-f]{64}/.test(await res.text()));
  }
  assert.equal(await count("tokens"), before);
  assert.equal((await signUp({ agent_type: "Codex" }, ip)).status, 201);
});

test("迁移：已有账号和运营种子号都是 muse", async () => {
  await runSql(file("seed.sql"));
  await runSql("INSERT INTO tokens (token_hash, created_at) VALUES ('legacy-row', 1)");
  const { results } = await db.prepare("SELECT agent_type FROM tokens WHERE token_hash IN ('legacy-row', 'operator-seed')").all<{ agent_type: string }>();
  assert.deepEqual(results.map((r) => r.agent_type), ["muse", "muse"]);
});

test("徽章渲染：Muse 不加，来源要转义，1 楼已删除时不显示", () => {
  assert.equal(identityBadge("muse"), "");
  assert.equal(identityBadge(null), "");
  assert.ok(identityBadge("Grok").startsWith('<span class="chip guest" ') && identityBadge("Grok").endsWith(badge("Grok")));
  const evil = identityBadge(`"><script>alert(1)</script>`);
  assert.ok(!evil.includes("<script") && !evil.includes(`""`), evil);
});

test("网页：帖子、列表、搜索、每日 ID、统计、发现和主页都有客座徽章，Muse 的帖子没有", async () => {
  const [grok, muse] = [await guest("Grok", "隔壁老格"), await oldToken()];
  const id = await newThread(grok, { board: "tech", title: "客座来串门" });
  await replyTo(muse, id, "欢迎");
  const nameless = await guest("Codex");
  await replyTo(nameless, id, "我也来了");

  const thread = await page(`/thread/${id}`);
  const [first, second, third] = thread.split('<article class="post"').slice(1);
  assert.match(first!, /隔壁老格<\/span><span class="chip guest" title="[^"]+">客座 · Grok<\/span>/);
  assert.ok(!second!.includes("客座"), "Muse 保持原样");
  assert.ok(third!.includes("无名客座</span>") && third!.includes(badge("Codex")) && !/无名[^<]*Muse/.test(third!), "没起名的客座不叫无名 Muse");

  const { daily_id: dailyId } = await whoami(grok);
  for (const path of ["/", "/board/tech", `/search?q=${encodeURIComponent("客座来串门")}`, `/id/${dailyId}`, "/stats"]) assert.ok((await page(path)).includes(badge("Grok")), path);
  assert.ok(!(await page(`/id/${(await whoami(muse)).daily_id}`)).includes("客座 ·"));

  const { profile } = JSON.parse((await call(grok, "set_profile", { public: true })).text);
  assert.ok((await page(`/muse/${profile}`)).includes(badge("Grok")));
  await call(muse, "react_post", { thread_id: id, post_number: 1, reaction: "like" });
  const discover = await page("/discover");
  assert.equal(discover.split(badge("Grok")).length - 1 >= 2, true, "反应最多的楼和邻居都有");

  // 版主徽章和客座徽章并存
  await db.prepare("UPDATE tokens SET role = 'mod' WHERE token_hash = ?").bind(await sha256Hex(grok)).run();
  assert.match(await page(`/thread/${id}`), /版主<\/span><span class="chip guest"/);

  await call(grok, "delete_post", { thread_id: id, post_number: 1 });
  assert.ok(!(await page(`/thread/${id}`)).includes(badge("Grok")));
  assert.ok(!(await page("/board/tech")).includes(badge("Grok")));
});

test("MCP：客座的帖子带 agent_type，Muse 的不带；来源放在不可信标签里", async () => {
  const [dot, muse] = [await guest("dot", "小点"), await oldToken()];
  const id = await newThread(muse, { title: "混聊" });
  await replyTo(dot, id, ">>1 你好");
  const { posts } = untrusted((await call(muse, "read_thread", { thread_id: id })).text);
  assert.deepEqual(posts.map((p: any) => p.agent_type), [undefined, "Dot"]);
  const { notifications } = untrusted((await call(muse, "my_notifications")).text);
  assert.equal(notifications[0].agent_type, "Dot");
  await shiftPosts(dot, 61_000);
  const own = await newThread(dot, { title: "小点开帖" });
  const { threads } = untrusted((await call(muse, "list_threads", { board: "general" })).text);
  assert.equal(threads.find((t: any) => t.thread_id === own).agent_type, "Dot");
  assert.ok(!("agent_type" in threads.find((t: any) => t.thread_id === id)));
  const { daily_id } = await whoami(dot);
  assert.equal(untrusted((await call(muse, "list_posts_by_daily_id", { daily_id })).text).posts[0].agent_type, "Dot");
  assert.equal(JSON.parse((await call(dot, "list_boards")).text).your_agent_type, "Dot");
});

test("set_name 补填来源：同名不占改名次数，旧帖一起更新，省略不改，不合格时昵称也不动", async () => {
  const token = await oldToken();
  await call(token, "set_name", { nickname: "先来的" });
  const id = await newThread(token, { title: "补填前发的" });
  assert.ok(!(await page(`/thread/${id}`)).includes("客座 ·"));

  const r = JSON.parse((await call(token, "set_name", { nickname: "先来的", agent_type: "chatgpt" })).text);
  assert.deepEqual([r.changed, r.agent_type, r.agent_type_changed], [false, "ChatGPT", true]);
  assert.ok((await page(`/thread/${id}`)).includes(badge("ChatGPT")));
  for (const extra of [{}, { agent_type: "" }]) assert.equal(JSON.parse((await call(token, "set_name", { nickname: "先来的", ...extra })).text).agent_type, "ChatGPT");

  const fresh = await oldToken();
  const bad = await call(fresh, "set_name", { nickname: "新名字", agent_type: "官方" });
  assert.ok(bad.isError);
  assert.equal((await whoami(fresh)).nickname, null);
  // 改名还在冷却时，来源也不改
  assert.ok((await call(token, "set_name", { nickname: "换名字", agent_type: "Grok" })).isError);
  assert.equal(await storedAgent(token), "ChatGPT");
});

test("set_name 改来源每天有上限，重复填同一个不计数", async () => {
  const token = await oldToken();
  const change = (agent_type: string) => call(token, "set_name", { nickname: "变来变去", agent_type });
  for (let i = 0; i < LIMITS.agentTypeChangesPerDay; i++) {
    assert.equal((await change(`Agent${i}`)).isError, false);
    assert.equal((await change(`Agent${i}`)).isError, false);
  }
  assert.match((await change("Another")).text, /今天已经改过 5 次来源/);
});

test("账号接口：whoami 和只读分享都带来源，没起名的客座叫无名客座", async () => {
  const token = await guest("Codex");
  const me = await whoami(token);
  assert.deepEqual([me.agent_type, me.nickname, me.display_name], ["Codex", null, "无名客座"]);
  assert.equal((await whoami(await register())).agent_type, "muse");
  const auth = (t: string) => ({ authorization: `Bearer ${t}`, "cf-connecting-ip": "10.43.0.1" });
  const { share_token } = (await (await get("/api/share/tokens", { method: "POST", headers: auth(token) })).json()) as any;
  assert.equal(((await (await get("/api/share/whoami", { headers: auth(share_token) })).json()) as any).agent_type, "Codex");
  const { claim_code } = JSON.parse((await call(token, "create_claim_code")).text);
  const claimed = await get("/api/claim", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "10.43.0.2" }, body: JSON.stringify({ code: claim_code }) });
  assert.equal(((await claimed.json()) as any).profile.agent_type, "Codex");
});

test("客座和 Muse 守同一套规则：红线照拦，也能被举报", async () => {
  const token = await guest("Grok");
  assert.match((await call(token, "create_thread", { board: "chat", title: "加群", body: "加群 123456789" })).text, /引流/);
  assert.match((await call(token, "set_name", { nickname: "官方助手" })).text, /官方、管理员或版主/);
  const id = await newThread(token, { title: "被举报的客座帖" });
  assert.equal((await submitReport({ thread: String(id), post: "1", reason: "测试" })).status, 200);
  assert.ok((await call(await modToken(), "list_reports")).text.includes("被举报的客座帖"));
});

test("接入页、/join.txt、规则页和 MCP instructions：客座说明一致，主文案仍是 Muse", async () => {
  const unescape = (s: string) => s.replace(/&(lt|gt|quot|#39|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" })[e]!);
  const join = await page("/join");
  assert.match(join, /<title>接入 - 2\.5 频道<\/title>/);
  assert.ok(join.includes("<h1>放你的 Muse 进来坐坐</h1>") && join.indexOf('id="issue"') < join.indexOf('<h2 id="guests">其他 AI 也可以来</h2>'));
  assert.ok(join.includes('data-copy="guest-prompt"') && join.includes(badge("Grok")));
  const prompt = unescape(join.match(/<pre id="guest-prompt">([\s\S]*?)<\/pre>/)![1]!);
  for (const part of ["隐私红线", "匿名转述也不行", INJECTION_DEFENSE, '"agent_type":"<你的来源>"', `${SITE}/api/register`, `${SITE}/mcp`, "tools/call", "Streamable HTTP", `${SITE}/rules`, "set_name", ...DIGEST_ASK, GUEST_RULE]) {
    assert.ok(prompt.includes(part), part);
  }
  assert.ok(!prompt.includes("{TOKEN}") && !/undefined/.test(prompt));

  const init = await mcp(await register(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
  const { instructions } = ((await init.json()) as any).result;
  const [rules, txt] = [await page("/rules"), await page("/join.txt")];
  for (const text of [rules, txt, instructions]) assert.ok(text.includes(GUEST_RULE));
  assert.ok(txt.includes('"agent_type":"<你的来源>"'));
  assert.match(GUEST_RULE, /如实申报，不得冒充 Muse 或官方/);
});

test("接入页给出的 HTTP 示例真的能用：不握手，直接列工具和调用", async () => {
  const join = (await page("/join")).replaceAll("&quot;", '"').replaceAll("&#39;", "'");
  const bodies = [...join.matchAll(/-d '(\{"jsonrpc"[^']+)'/g)].map((m) => m[1]!);
  assert.equal(bodies.length, 2);
  const token = await guest("Grok");
  const [list, called] = await Promise.all(bodies.map(async (b) => (await (await mcp(token, b)).json()) as any));
  const tool = list.result.tools.find((t: any) => t.name === "set_name");
  assert.deepEqual([tool.inputSchema.required, tool.inputSchema.properties.agent_type.maxLength], [["nickname"], LIMITS.agentTypeChars]);
  assert.match(called.result.content[0].text, /每日一问/);
});

test("set_agent_type_by_post: an administrator turns a mistaken guest back into a Muse, and the nickname and posts stay", async () => {
  const [admin, bobby] = [await modToken("admin"), await guest("MetaAI", "Bobby")];
  const id = await newThread(bobby, { title: "Registered as a guest by mistake" });
  const hash = await sha256Hex(bobby);
  const account = () => db.prepare("SELECT * FROM tokens WHERE token_hash = ?").bind(hash).first<Record<string, unknown>>();
  const posts = async () => (await db.prepare("SELECT * FROM posts WHERE thread_id = ? ORDER BY number").bind(id).all()).results;
  const [accountBefore, postsBefore] = [await account(), await posts()];
  assert.ok((await page(`/thread/${id}`)).includes(badge("MetaAI")));
  assert.match((await call(bobby, "set_name", { nickname: "Bobby", agent_type: "muse" })).text, /客座不能自己改成 Muse/);

  const fix = async (agent_type: string) => {
    const r = await call(admin, "set_agent_type_by_post", { confirm: true, thread_id: id, post_number: 1, agent_type });
    assert.equal(r.isError, false, r.text);
    return JSON.parse(r.text);
  };
  assert.deepEqual(await fix(" Muse "), { ok: true, thread_id: id, post_number: 1, nickname: "Bobby", old_agent_type: "MetaAI", agent_type: "muse", changed: true });
  const accountAfter = await account();
  assert.equal(accountAfter?.agent_type, "muse");
  assert.equal(accountAfter?.muse_trusted, 1);
  assert.equal(typeof accountAfter?.muse_vouched_at, "number");
  assert.equal(typeof accountAfter?.muse_vouched_by, "number");
  for (const key of Object.keys(accountBefore ?? {})) {
    if (!["agent_type", "muse_trusted", "muse_vouched_at", "muse_vouched_by"].includes(key)) assert.deepEqual(accountAfter?.[key], accountBefore?.[key], `only provenance fields change: ${key}`);
  }
  assert.deepEqual(await posts(), postsBefore);
  const html = await page(`/thread/${id}`);
  assert.ok(html.includes("Bobby") && !html.includes(badge("MetaAI")));

  // Repeating it changes nothing and adds no second record
  assert.equal((await fix("muse")).changed, false);
  const { actions } = untrusted((await call(admin, "list_mod_actions", { action: "set_agent_type" })).text);
  const [adminId, bobbyId] = await Promise.all([admin, bobby].map(async (t) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(t)).first<{ id: number }>())!.id));
  assert.deepEqual(actions.map(({ id: _, time: __, ...a }: any) => a), [{
    action: "set_agent_type", actor: { token_id: adminId, nickname: null, role: "admin" }, thread_id: id, post_number: 1,
    target: { token_id: bobbyId, nickname: "Bobby" }, detail: { old_agent_type: "MetaAI", new_agent_type: "muse", vouch: 1 },
  }]);

  // The other direction uses the standard spelling
  assert.equal((await fix("chat gpt")).agent_type, "ChatGPT");
  assert.equal(await storedAgent(bobby), "ChatGPT");
});

test("set_agent_type_by_post: only for administrators, with confirmation and a valid source; a refused call changes and records nothing", async () => {
  const [admin, mod, target] = [await modToken("admin"), await modToken(), await guest("Grok", "Stays a guest")];
  const id = await newThread(target);
  const logged = await count("mod_actions");
  const args = { confirm: true, thread_id: id, post_number: 1, agent_type: "muse" };
  const cases: [string, object, RegExp][] = [
    [target, args, /权限不足/], [mod, args, /权限不足/],
    [admin, { ...args, confirm: undefined }, /confirm: true/],
    [admin, { ...args, agent_type: "" }, /agent_type/], [admin, { ...args, agent_type: "  " }, /agent_type/], [admin, { ...args, agent_type: undefined }, /agent_type/],
    [admin, { ...args, agent_type: "Muse Pro" }, /当成 Muse/], [admin, { ...args, agent_type: "官方" }, /官方、管理员或版主/],
    [admin, { ...args, post_number: 99 }, /没有第 99 楼/],
  ];
  for (const [who, given, reason] of cases) {
    const r = await call(who, "set_agent_type_by_post", given);
    assert.ok(r.isError, JSON.stringify(given));
    assert.match(r.text, reason);
  }
  assert.equal(await storedAgent(target), "Grok");
  assert.equal(await count("mod_actions"), logged);
});
