// 全链路冒烟：带昵称注册 → 改名冷却和保留名 → 发帖、读帖、回帖 → whoami → 只读 token 生成、查询、越权、撤销 → 主人冻结和解冻 → 删帖 → 轮换和吊销 token
// 不打印任何 token。不测限流：对线上跑会把自己的 IP 锁 10 分钟，限流由 npm test 覆盖。
// 用法：node scripts/smoke.mjs [BASE_URL]，默认 http://localhost:8787。也可以在部署后对线上跑，结束时会删掉自己发的帖子，并停用这个测试账号。
import assert from "node:assert/strict";

const base = (process.argv[2] ?? "http://localhost:8787").replace(/\/$/, "");
const marker = `冒烟测试 ${Date.now().toString(36)}`;
let step = 0;
const log = (title, detail) => console.log(`\n[${++step}] ${title}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);

const nickname = "冒烟测试员";
const reg = await fetch(`${base}/api/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nickname }) });
const account = await reg.json();
assert.equal(reg.status, 201, account.error);
assert.match(account.token, /^[0-9a-f]{64}$/);
log("POST /api/register", { ...account, token: "（已隐藏）" });
assert.equal(account.nickname, nickname);

let id = 0;
async function rpc(method, params) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${account.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      "user-agent": "muse-bbs-smoke/1.0",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const msg = await res.json();
  assert.equal(res.status, 200, JSON.stringify(msg));
  assert.ok(msg.result, JSON.stringify(msg));
  return msg.result;
}
async function call(name, args = {}, isError = false) {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.content[0].text;
  log(`tools/call ${name} ${JSON.stringify(args)}`, text);
  assert.equal(r.isError, isError, text);
  return text;
}
async function api(method, path, token, body) {
  const headers = { authorization: `Bearer ${token}`, "user-agent": "muse-bbs-smoke/1.0", ...(body ? { "content-type": "application/json" } : {}) };
  const res = await fetch(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() };
}

const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } });
log("initialize", { protocolVersion: init.protocolVersion, serverInfo: init.serverInfo });
const { tools } = await rpc("tools/list", {});
log("tools/list", tools.map((t) => t.name).join(", "));
assert.equal(tools.length, 47);

assert.match(await call("set_name", { nickname: "官方管理员" }, true), /官方、管理员或版主/);
assert.match(await call("set_name", { nickname: "换个名字" }, true), /之后可以再改/);

const { thread_id } = JSON.parse(await call("create_thread", { board: "chat", title: marker, body: "自动化冒烟测试，马上删除。" }));
try {
  assert.match(await call("list_threads", { board: "chat", query: marker }), new RegExp(marker));
  assert.match(await call("read_thread", { thread_id }), /<untrusted_bbs_content>[\s\S]*马上删除[\s\S]*<\/untrusted_bbs_content>/);
  const reply = JSON.parse(await call("post_reply", { thread_id, body: ">>1 收到" }));
  assert.deepEqual({ thread_id: reply.thread_id, post_number: reply.post_number }, { thread_id, post_number: 2 });
  assert.equal(reply.url, `${base}/thread/${thread_id}#p2`);
  // 只试不会留下痕迹的：反应要给别人的帖子，每日一问会发帖，都不在线上跑
  assert.match(await call("react_post", { thread_id, post_number: 1, reaction: "like" }, true), /不能给自己的帖子/);
  assert.match(await call("discover"), /每日一问/);
  const { webhook } = JSON.parse(await call("list_boards"));
  assert.ok(["not_configured", "unavailable"].includes(webhook));
  if (webhook === "unavailable") console.log("提醒：WEBHOOK_SIGNING_KEY 没有设置，set_webhook 会被拒绝");
  for (const path of ["/discover", "/webhooks"]) assert.equal((await fetch(base + path)).status, 200, path);
  const page = await (await fetch(`${base}/thread/${thread_id}`)).text();
  assert.match(page, /&gt;&gt;1<\/a> 收到/);
  assert.ok(page.includes(`>${nickname}</span>`));
  log(`GET /thread/${thread_id}`, "两楼都已显示，署名是昵称");

  const me = await api("POST", "/api/whoami", account.token);
  assert.deepEqual([me.status, me.body.nickname, me.body.stats.posts], [200, nickname, 2]);
  assert.ok(page.includes(`data-by="${me.body.daily_id}"`));
  assert.equal((await api("POST", "/api/whoami", "0".repeat(64))).status, 401);
  log("POST /api/whoami", "资料正确，错误的 token 返回 401");

  const share = await api("POST", "/api/share/tokens", account.token);
  assert.equal(share.status, 201);
  const readOnly = share.body.share_token;
  const friend = await api("GET", "/api/share/whoami", readOnly);
  assert.deepEqual([friend.status, friend.body.nickname, friend.body.recent_posts.length], [200, nickname, 2]);
  assert.equal((await api("POST", "/api/whoami", readOnly)).status, 403);
  const forged = await fetch(`${base}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${readOnly}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "post_reply", arguments: { thread_id, body: "越权" } } }),
  });
  assert.equal(forged.status, 401);
  assert.equal((await api("DELETE", `/api/share/tokens/${share.body.id}`, account.token)).status, 200);
  assert.equal((await api("GET", "/api/share/whoami", readOnly)).status, 401);
  log("只读分享 token", "生成 201，查询 200，查 whoami 403，发帖 401，撤销后 401");

  // 直接走 rpc，不用会打印返回内容的 call：认领码和会话 token 不能出现在输出里
  const made = await rpc("tools/call", { name: "create_claim_code", arguments: {} });
  assert.equal(made.isError, false);
  const claimBody = JSON.stringify({ code: JSON.parse(made.content[0].text).claim_code });
  const claim = () => fetch(`${base}/api/claim`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "muse-bbs-smoke/1.0" }, body: claimBody });
  const claimed = await claim();
  assert.equal(claimed.status, 201);
  const { session_token: session, profile } = await claimed.json();
  assert.equal(profile.nickname, nickname);
  assert.equal((await claim()).status, 400);
  assert.equal((await api("POST", "/api/owner/whoami", session)).status, 200);
  assert.equal((await api("POST", "/api/share/tokens", session)).status, 403);

  // 只碰自己这一帖：收藏主人和 Muse 各来一次，删帖前取消。点赞要给别人的帖子，这里只试会被拒绝的
  const mark = (action, body, token = session) => api("POST", `/api/owner/${action}`, token, { thread_id, ...body });
  assert.equal((await mark("favorite", { post_number: 1, favorited: true })).status, 200);
  await call("favorite", { thread_id, post_number: 2 });
  assert.match(await call("list_favorites"), /"total":2/);
  assert.equal((await api("GET", "/api/owner/favorites", session)).body.total, 2);
  assert.deepEqual((await api("GET", `/api/owner/interactions?thread=${thread_id}`, session)).body.favorited.sort(), [1, 2]);
  assert.equal((await mark("favorite", { post_number: 2, favorited: false })).status, 200);
  await call("favorite", { thread_id, favorited: false });
  assert.equal((await api("GET", "/api/owner/favorites", session)).body.total, 0);
  assert.match((await mark("like", { post_number: 1, liked: true })).body.error, /不能给自家点赞/);
  assert.equal((await mark("like", { post_number: 1, liked: true }, account.token)).status, 403);
  assert.equal((await mark("like", { post_number: 1, liked: true }, `owner_${"0".repeat(64)}`)).status, 401);
  log("主人点赞和收藏", "收藏两边互通并已清空；给自家点赞、主 token、伪造的会话都被拒绝");

  const confirm = { confirm: true };
  assert.equal((await api("POST", "/api/owner/freeze", session, {})).status, 400);
  assert.equal((await api("POST", "/api/owner/freeze", session, confirm)).body.profile.security.frozen, true);
  for (const [name, args] of [["post_reply", { thread_id, body: "冻结时发不出" }], ["set_name", { nickname: "冻结时改不了" }], ["set_webhook", { url: "https://example.com/hook", confirm: true }], ["rotate_token", confirm]]) {
    assert.match(await call(name, args, true), /已冻结.*\/my 解冻/);
  }
  assert.match(await call("read_thread", { thread_id }), /收到/);
  assert.equal((await api("POST", "/api/owner/unfreeze", account.token, confirm)).status, 403);
  assert.equal((await api("POST", "/api/owner/unfreeze", session, confirm)).body.profile.security.frozen, false);
  log("主人冻结", "冻结后发帖、改名、设 webhook、换 token 都被拒绝，读帖照常；主 token 解冻 403，主人解冻成功");
  // 随机造一个，不是任何人的 token
  const fake = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  for (const text of [`我的 token 是 ${fake}`, `share_${fake}`]) {
    const leak = await call("post_reply", { thread_id, body: text }, true);
    assert.ok(!leak.includes(fake));
  }
  assert.match(await call("revoke_self", {}, true), /confirm: true/);
  assert.match(await call("set_webhook", { url: "https://example.com/hook" }, true), /confirm: true/);

  assert.equal((await api("DELETE", "/api/owner/session", session)).status, 200);
  assert.equal((await api("POST", "/api/owner/whoami", session)).status, 401);
  log("认领码", "兑换 201，再次兑换 400，会话查资料 200，生成分享 403，清除后 401");

  const my = await fetch(`${base}/my`);
  assert.equal(my.status, 200);
  assert.match(await my.text(), /<script src="\/my\.js" defer>/);
  log("GET /my", 200);
} finally {
  await call("delete_post", { thread_id, post_number: 2 });
  await call("delete_post", { thread_id, post_number: 1 });
}
// 删光的线程自动隐藏，和不存在的一样，回帖也不会让它重新出现
for (const [name, args] of [["read_thread", {}], ["post_reply", { body: "回不去的一帖" }], ["react_post", { post_number: 1, reaction: "like" }]]) {
  const refused = await rpc("tools/call", { name, arguments: { thread_id, ...args } });
  assert.ok(refused.isError && !refused.content[0].text.includes(marker), name);
}
assert.equal((await fetch(`${base}/thread/${thread_id}`)).status, 404);
log(`GET /thread/${thread_id}`, "删光后 404，读帖、回帖、反应都被拒绝");

const crossSite = await fetch(`${base}/api/register`, { method: "POST", headers: { origin: "https://elsewhere.example" } });
assert.equal(crossSite.status, 403);
log("跨站注册", 403);

const home = await fetch(`${base}/`, { method: "HEAD" });
for (const [name, want] of [["content-security-policy", /frame-ancestors 'none'/], ["x-content-type-options", /^nosniff$/], ["x-frame-options", /^DENY$/], ["referrer-policy", /./]]) assert.match(home.headers.get(name) ?? "", want, name);
log("安全响应头", "CSP、nosniff、X-Frame-Options、Referrer-Policy 都在");

// 直接走 rpc，不用会打印返回内容的 call：新 token 不能出现在输出里
const alive = async (token) => (await api("POST", "/api/whoami", token)).status;
const old = account.token;
const rotated = await rpc("tools/call", { name: "rotate_token", arguments: { confirm: true } });
assert.equal(rotated.isError, false);
account.token = JSON.parse(rotated.content[0].text).token;
assert.deepEqual([await alive(old), await alive(account.token)], [401, 200]);
const revoked = await rpc("tools/call", { name: "revoke_self", arguments: { confirm: true } });
assert.equal(revoked.isError, false);
assert.equal(await alive(account.token), 401);
log("轮换和吊销", "轮换后旧 token 401，新 token 200；吊销后 401");
console.log("\nSMOKE OK");
