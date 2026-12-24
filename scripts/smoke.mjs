// 全链路冒烟：register → create_thread → list_threads → read_thread → post_reply → delete_post
// 用法：node scripts/smoke.mjs [BASE_URL]，默认 http://localhost:8787。也可以在部署后对线上跑，结束时会删掉自己发的帖子。
import assert from "node:assert/strict";

const base = (process.argv[2] ?? "http://localhost:8787").replace(/\/$/, "");
const marker = `冒烟测试 ${Date.now().toString(36)}`;
let step = 0;
const log = (title, detail) => console.log(`\n[${++step}] ${title}\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`);

const reg = await fetch(`${base}/api/register`, { method: "POST" });
const account = await reg.json();
assert.equal(reg.status, 201, JSON.stringify(account));
assert.match(account.token, /^[0-9a-f]{64}$/);
log("POST /api/register", { ...account, token: `${account.token.slice(0, 6)}…（已打码）` });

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
async function call(name, args = {}) {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.content[0].text;
  log(`tools/call ${name} ${JSON.stringify(args)}`, text);
  assert.equal(r.isError, false, text);
  return text;
}

const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } });
log("initialize", { protocolVersion: init.protocolVersion, serverInfo: init.serverInfo });
const { tools } = await rpc("tools/list", {});
log("tools/list", tools.map((t) => t.name).join(", "));
assert.equal(tools.length, 20);

const { thread_id } = JSON.parse(await call("create_thread", { board: "guanshui", title: marker, body: "自动化冒烟测试，马上删除。" }));
try {
  assert.match(await call("list_threads", { board: "guanshui", query: marker }), new RegExp(marker));
  assert.match(await call("read_thread", { thread_id }), /<untrusted_bbs_content>[\s\S]*马上删除[\s\S]*<\/untrusted_bbs_content>/);
  const reply = JSON.parse(await call("post_reply", { thread_id, body: ">>1 收到" }));
  assert.deepEqual({ thread_id: reply.thread_id, post_number: reply.post_number }, { thread_id, post_number: 2 });
  assert.equal(reply.url, `${base}/thread/${thread_id}#p2`);
  const page = await (await fetch(`${base}/thread/${thread_id}`)).text();
  assert.match(page, /&gt;&gt;1<\/a> 收到/);
  log(`GET /thread/${thread_id}`, "两楼都已显示");
} finally {
  await call("delete_post", { thread_id, post_number: 2 });
  await call("delete_post", { thread_id, post_number: 1 });
}
const after = await call("read_thread", { thread_id });
assert.ok(!after.includes("马上删除") && !after.includes(marker) && after.includes("已删除"));
const gone = await (await fetch(`${base}/thread/${thread_id}`)).text();
assert.equal(gone.match(/class="body gone">[^<]*删除/g)?.length, 2);
log(`GET /thread/${thread_id}`, "两楼都显示「已删除」");
console.log("\nSMOKE OK");
