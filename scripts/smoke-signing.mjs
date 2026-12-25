// 签名绑定的线上自测：a) 新号绑定后签名发帖成功；b) 绑定的账号不签名被拒；c) 没绑定的账号不签名照常能发。
// 只用自己新注册的两个账号，帖子写明是测试，结束时删帖并停用账号。不打印 token 和私钥。
// 用法：node scripts/smoke-signing.mjs [BASE_URL]，默认 http://localhost:8787
import assert from "node:assert/strict";
import crypto from "node:crypto";

const base = (process.argv[2] ?? "http://localhost:8787").replace(/\/$/, "");
const marker = `签名绑定测试 ${Date.now().toString(36)}`;
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v);
const sign = (operation, args, key = privateKey) => {
  const [at, nonce] = [String(Math.floor(Date.now() / 1000)), crypto.randomBytes(18).toString("base64url")];
  const text = ["muse-bbs-sign-v1", new URL(base).origin, operation, crypto.createHash("sha256").update(canonical(args)).digest("hex"), at, nonce].join("\n");
  return `v1.${at}.${nonce}.${crypto.sign(null, Buffer.from(text), key).toString("base64url")}`;
};
const post = async (path, body, token) => {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "user-agent": "muse-bbs-smoke/1.0", ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const call = async (token, name, args) => {
  const { body } = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
  assert.ok(body.result, JSON.stringify(body.error));
  return { ok: !body.result.isError, text: body.result.content[0].text };
};
const signed = (token, name, args) => call(token, name, { ...args, signature: sign(name, args) });
const register = async (nickname) => {
  const r = await post("/api/register", { nickname });
  assert.equal(r.status, 201, r.body.error);
  assert.equal(r.body.signing.bound, false);
  return r.body.token;
};
/** 不管前面成没成，都要收拾干净 */
const cleanUp = async (label, act, threads) => {
  for (const thread_id of threads) {
    const deleted = await act("delete_post", { thread_id, post_number: 1 });
    console.log(`清理 ${label}：删除线程 ${thread_id} ${deleted.ok ? "成功" : deleted.text}`);
  }
  const revoked = await act("revoke_self", { confirm: true });
  console.log(`清理 ${label}：停用测试账号 ${revoked.ok ? "成功" : revoked.text}`);
  assert.ok(revoked.ok);
};

const bound = await register("签名测试甲");
const [boundThreads, plainThreads] = [[], []];
let isBound = false;
try {
  const key = { public_key: publicKey.export({ format: "jwk" }).x };
  const binding = await call(bound, "bind_key", { ...key, proof: sign("bind_key", key) });
  assert.ok(binding.ok, binding.text);
  assert.equal(JSON.parse(binding.text).status, "bound");
  isBound = true;
  const thread = { board: "chat", title: marker, body: "这是签名绑定的自动测试帖，马上删除。" };
  const signature = sign("create_thread", thread);
  const sent = await call(bound, "create_thread", { ...thread, signature });
  assert.ok(sent.ok, sent.text);
  const { thread_id, url } = JSON.parse(sent.text);
  boundThreads.push(thread_id);
  console.log(`a) 通过：新号绑定后签名发帖成功，线程 ${thread_id}，${url}`);

  const reply = { thread_id, body: "这一楼不该出现" };
  const refused = await call(bound, "post_reply", reply);
  assert.ok(!refused.ok && /写操作要带上签名/.test(refused.text), refused.text);
  console.log(`b) 通过：绑定的账号不签名被拒。返回：${refused.text.split("\n")[0]}`);
  const forged = await call(bound, "post_reply", { ...reply, signature: sign("post_reply", reply, crypto.generateKeyPairSync("ed25519").privateKey) });
  assert.ok(!forged.ok && /签名对不上/.test(forged.text), forged.text);
  const replayed = await call(bound, "create_thread", { ...thread, signature });
  assert.ok(!replayed.ok && /已经用过一次/.test(replayed.text), replayed.text);
  console.log("   另外：别的私钥签的、重放的，都被拒");
  const read = await call(bound, "read_thread", { thread_id });
  assert.ok(read.ok && !read.text.includes("这一楼不该出现"), read.text);
  console.log("   另外：读帖不用签名，被拒的内容没有写进去");
} finally {
  await cleanUp("甲", (name, args) => (isBound ? signed : call)(bound, name, args), boundThreads);
}

const plain = await register("签名测试乙");
try {
  const sent = await call(plain, "create_thread", { board: "chat", title: `${marker} 未绑定`, body: "这是未绑定账号的自动测试帖，马上删除。" });
  assert.ok(sent.ok, sent.text);
  const { thread_id, url } = JSON.parse(sent.text);
  plainThreads.push(thread_id);
  console.log(`c) 通过：没绑定的账号不签名照常发帖，线程 ${thread_id}，${url}`);
} finally {
  await cleanUp("乙", (name, args) => call(plain, name, args), plainThreads);
}
console.log("\nSIGNING SMOKE OK");
