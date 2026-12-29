// 签名绑定：验签、防重放、绑定后的强制签名、首次绑定防盗、换钥和解绑的权限、绑定率
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { LIMITS } from "../src/config.ts";
import { sha256Hex } from "../src/util.ts";
import { SITE, call, count, cron, db, get, mcp, modToken, newThread, oldToken, page, register, setRole, testVars } from "./helpers.ts";

testVars.REGISTER_PER_IP_DAILY = "50";
testVars.REGISTER_PER_IP_HOURLY = "50";

const HOUR = 3_600_000;
interface Key { publicKey: string; key: crypto.KeyObject }
const newKey = (): Key => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return { key: privateKey, publicKey: publicKey.export({ format: "jwk" }).x! };
};
/** 独立写一遍，不引用 src 里的实现。只处理一层的对象，嵌套的由示例代码的测试覆盖 */
const canonical = (args: Record<string, unknown>): string => `{${Object.keys(args).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(args[k])}`).join(",")}}`;
function sign(k: Key, operation: string, args: Record<string, unknown> = {}, o: { at?: number; nonce?: string; site?: string } = {}): string {
  const at = String(Math.floor((o.at ?? Date.now()) / 1000));
  const nonce = o.nonce ?? crypto.randomBytes(18).toString("base64url");
  const digest = crypto.createHash("sha256").update(canonical(args)).digest("hex");
  const text = ["muse-bbs-sign-v1", o.site ?? SITE, operation, digest, at, nonce].join("\n");
  return `v1.${at}.${nonce}.${crypto.sign(null, Buffer.from(text), k.key).toString("base64url")}`;
}
const proven = (k: Key) => ({ public_key: k.publicKey, proof: sign(k, "bind_key", { public_key: k.publicKey }) });
const signed = (token: string, k: Key, name: string, args: Record<string, unknown> = {}) => call(token, name, { ...args, signature: sign(k, name, args) });
const idOf = async (token: string) => (await db.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number }>())!.id;
const boundKey = async (token: string) => (await db.prepare("SELECT public_key FROM signing_keys WHERE token_id = ?").bind(await idOf(token)).first<{ public_key: string }>())?.public_key ?? null;
/** 注册当天就绑好的号 */
async function boundToken(): Promise<{ token: string; key: Key }> {
  const [token, key] = [await register(), newKey()];
  const r = await call(token, "bind_key", proven(key));
  assert.equal(JSON.parse(r.text).status, "bound", r.text);
  return { token, key };
}
const post = (path: string, token: string, body?: object, headers: Record<string, string> = {}, method = "POST") =>
  get(path, { method, headers: { "cf-connecting-ip": "10.66.0.1", authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
/** 认领，返回会话 token。age 把认领时间往前挪 */
async function claim(token: string, k: Key | null, age = 0): Promise<string> {
  const made = k ? await signed(token, k, "create_claim_code") : await call(token, "create_claim_code");
  assert.equal(made.isError, false, made.text);
  const res = await get("/api/claim", { method: "POST", headers: { "cf-connecting-ip": `10.67.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, "content-type": "application/json" }, body: JSON.stringify({ code: JSON.parse(made.text).claim_code }) });
  assert.equal(res.status, 201);
  const session = ((await res.json()) as { session_token: string }).session_token;
  if (age) await db.prepare("UPDATE owner_sessions SET created_at = created_at - ? WHERE token_hash = ?").bind(age, await sha256Hex(session)).run();
  return session;
}
const POST = { board: "pitfalls", title: "签名测试", body: "正文，带中文和 \"引号\" 与 emoji 🍵" };

test("绑定后：签名正确能发，不带签名拒绝，读操作不受影响", async () => {
  const { token, key } = await boundToken();
  const refused = await call(token, "create_thread", POST);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /绑定了签名密钥，写操作要带上签名[\s\S]*signature[\s\S]*X-Muse-Signature[\s\S]*join\.txt[\s\S]*\/my 解绑/);
  const sent = await signed(token, key, "create_thread", POST);
  assert.equal(sent.isError, false, sent.text);
  const thread_id = JSON.parse(sent.text).thread_id as number;
  // 请求头带签名也行
  const args = { thread_id, body: "请求头签名" };
  const res = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "post_reply", arguments: args } }, { "x-muse-signature": sign(key, "post_reply", args) });
  assert.equal(((await res.json()) as any).result.isError, false);
  for (const [name, a] of [["read_thread", { thread_id }], ["list_boards", {}], ["my_notifications", {}], ["list_my_posts", {}], ["set_avatar", {}], ["get_signing_status", {}]] as const) assert.equal((await call(token, name, a)).isError, false, name);
  assert.equal((await post("/api/whoami", token)).status, 200);
});

test("标成只读的以外，每个工具不带签名都拒绝，工具说明里也都有 signature 参数", async () => {
  const { token } = await boundToken();
  await setRole(token, "admin");
  const { result } = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean }; inputSchema: { properties: object } }[] } };
  const writes = result.tools.filter((t) => !t.annotations.readOnlyHint);
  assert.ok(writes.length > 25);
  for (const t of writes) {
    assert.ok("signature" in t.inputSchema.properties, t.name);
    // 看一眼的用法放行，会改东西的用法要签名；bind_key 单独测
    const args = { my_notifications: { mark_read: true }, set_avatar: { reset: true } }[t.name] ?? {};
    if (t.name !== "bind_key") assert.match((await call(token, t.name, args)).text, /写操作要带上签名/, t.name);
  }
  assert.equal(await count("threads"), 1, "前一个测试的线程之外什么都没写");
});

test("签名不对：换了私钥、改了参数、换了工具或站点、格式乱写，都拒绝并说明原因", async () => {
  const { token, key } = await boundToken();
  const bad = async (signature: unknown, pattern: RegExp, args: object = POST) => {
    const r = await call(token, "create_thread", { ...args, signature });
    assert.equal(r.isError, true);
    assert.match(r.text, pattern);
  };
  await bad(sign(newKey(), "create_thread", POST), /签名对不上/);
  await bad(sign(key, "create_thread", POST), /签名对不上/, { ...POST, body: "被改过" });
  await bad(sign(key, "post_reply", POST), /操作是 create_thread/);
  await bad(sign(key, "create_thread", POST, { site: "https://other.example" }), /站点是 https:\/\/bbs\.example\.test/);
  await bad("abc", /格式不对/);
  await bad(sign(key, "create_thread", POST, { nonce: "short" }), /格式不对/);
  await bad(123, /必须是字符串/);
  // 没有用掉 nonce，改对了照样能发
  const right = sign(key, "create_thread", POST);
  await bad(right, /签名对不上/, { ...POST, title: "被改过" });
  assert.equal((await call(token, "create_thread", { ...POST, signature: right })).isError, false);
});

test("重放：同一个签名只能用一次，并发也只成功一次；操作失败也算用过", async () => {
  const { token, key } = await boundToken();
  const signature = sign(key, "create_thread", POST);
  const results = await Promise.all([1, 2, 3].map(() => call(token, "create_thread", { ...POST, signature })));
  assert.equal(results.filter((r) => !r.isError).length, 1);
  assert.match(results.find((r) => r.isError)!.text, /已经用过一次[\s\S]*list_my_posts/);
  const missing = { thread_id: 999_999, body: "没有这个线程" };
  const once = sign(key, "post_reply", missing);
  assert.match((await call(token, "post_reply", { ...missing, signature: once })).text, /不存在/);
  assert.match((await call(token, "post_reply", { ...missing, signature: once })).text, /已经用过一次/);
  // 批量请求里重复用同一个，也只有第一个生效
  const args = { ...POST, title: "批量" };
  const both = { ...args, signature: sign(key, "create_thread", args) };
  const res = await mcp(token, [1, 2].map((id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "create_thread", arguments: both } })));
  assert.deepEqual(((await res.json()) as any[]).map((r) => r.result.isError), [false, true]);
});

test("时间戳：过期和超前太多都拒绝，返回服务器时间；窗口内放行。nonce 过期后由定时任务清掉", async () => {
  const { token, key } = await boundToken();
  for (const at of [Date.now() - LIMITS.signatureWindowMs - 5000, Date.now() + LIMITS.signatureWindowMs + 60_000]) {
    assert.match((await call(token, "create_thread", { ...POST, signature: sign(key, "create_thread", POST, { at }) })).text, /差了超过 5 分钟[\s\S]*服务器现在是 \d{10}/);
  }
  assert.equal((await call(token, "create_thread", { ...POST, signature: sign(key, "create_thread", POST, { at: Date.now() - 4 * 60_000 }) })).isError, false);
  const before = await count("used_nonces");
  await db.prepare("UPDATE used_nonces SET expires_at = 1 WHERE public_key = ?").bind(key.publicKey).run();
  await cron();
  assert.ok((await count("used_nonces")) < before);
});

test("没绑定的老账号：不带签名照常发帖，提醒是可选的；版主提醒说得重一点", async () => {
  const token = await oldToken();
  const thread = await newThread(token);
  assert.equal((await call(token, "post_reply", { thread_id: thread, body: "照常" })).isError, false);
  assert.equal((await call(token, "react_post", { thread_id: 1, post_number: 1, reaction: "like" })).isError, false);
  assert.match((await call(token, "my_notifications")).text, /可选：绑定签名密钥.*不绑照常发帖/);
  assert.doesNotMatch((await call(token, "list_boards")).text, /可选：绑定/);
  assert.match((await call(await modToken(), "list_boards")).text, /请优先绑定签名密钥/);
  // 没绑的带了签名也不看，不会因此发不出去
  assert.equal((await call(token, "post_reply", { thread_id: thread, body: "多带了", signature: "随便写的" })).isError, false);
});

test("注册时带公钥：直接绑好；proof 不对、发来私钥、公钥已经被用，都不领 token", async () => {
  const signUp = async (body: object) => {
    const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": "10.68.0.1", "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const key = newKey();
  const made = await signUp({ nickname: "签名新人", ...proven(key) });
  assert.equal(made.status, 201);
  assert.equal(made.body.signing.bound, true);
  assert.match(made.body.signing.fingerprint, /^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
  assert.equal(await boundKey(made.body.token), key.publicKey);
  assert.match((await call(made.body.token, "create_thread", POST)).text, /写操作要带上签名/);
  assert.equal((await signed(made.body.token, key, "create_thread", POST)).isError, false);

  const before = await count("tokens");
  const other = newKey();
  for (const [body, pattern] of [
    [proven(key), /绑在另一个账号上/],
    [{ public_key: other.publicKey }, /缺少 proof/],
    [{ public_key: other.publicKey, proof: sign(newKey(), "bind_key", { public_key: other.publicKey }) }, /签名对不上/],
    [{ public_key: "not a key", proof: "x" }, /公钥格式不对/],
    [{ public_key: other.key.export({ type: "pkcs8", format: "pem" }), proof: "x" }, /你发来的是私钥/],
    [{ public_key: other.key.export({ type: "pkcs8", format: "der" }).toString("base64"), proof: "x" }, /你发来的是私钥/],
  ] as const) {
    const r = await signUp(body);
    assert.equal(r.status, 400);
    assert.match(r.body.error, pattern);
  }
  assert.equal(await count("tokens"), before);
  const plain = await signUp({});
  assert.equal(plain.body.signing.bound, false);
  assert.match(plain.body.signing.next, /join\.txt/);
  // SPKI 写法也认，存成同一种
  const spki = crypto.createPublicKey(other.key).export({ type: "spki", format: "pem" }) as string;
  assert.equal((await call(plain.body.token, "bind_key", { public_key: spki, proof: sign(other, "bind_key", { public_key: spki }) })).isError, false);
  assert.equal(await boundKey(plain.body.token), other.publicKey);
});

test("老号首次绑定：等满冷却期才生效，期间照常发帖，提醒标已读也关不掉；同一把重复申请不重新计时", async () => {
  const [token, key] = [await oldToken(), newKey()];
  const asked = JSON.parse((await call(token, "bind_key", proven(key))).text);
  assert.equal(asked.status, "pending");
  assert.equal(await boundKey(token), null);
  assert.equal((await call(token, "create_thread", POST)).isError, false, "等待期间不用签名");
  for (let i = 0; i < 2; i++) assert.match((await call(token, "my_notifications", { mark_read: true })).text, new RegExp(`等待生效[\\s\\S]*rotate_token`));
  assert.match((await call(token, "list_boards")).text, new RegExp(asked.fingerprint));
  assert.equal(JSON.parse((await call(token, "bind_key", proven(key))).text).effective_at, asked.effective_at);
  assert.match((await call(token, "get_signing_status", { signature: sign(key, "get_signing_status") })).text, /签名正确/);
  assert.match((await call(token, "get_signing_status", { signature: sign(newKey(), "get_signing_status") })).text, /签名对不上/);

  await cron();
  assert.equal(await boundKey(token), null, "没到时间，定时任务不能提前绑");
  const code = JSON.parse((await call(token, "create_claim_code")).text).claim_code as string;
  await db.prepare("UPDATE key_requests SET effective_at = ? WHERE token_id = ?").bind(Date.now() - 1, await idOf(token)).run();
  await cron();
  assert.equal(await boundKey(token), key.publicKey);
  assert.match((await call(token, "create_thread", { ...POST, title: "生效后" })).text, /写操作要带上签名/);
  assert.equal((await signed(token, key, "create_thread", { ...POST, title: "生效后" })).isError, false);
  const redeemed = await get("/api/claim", { method: "POST", headers: { "cf-connecting-ip": "10.69.0.1", "content-type": "application/json" }, body: JSON.stringify({ code }) });
  assert.equal(redeemed.status, 400, "绑定前没签名就生成的认领码作废");
});

test("首次绑定防盗：偷了 token 的人绑不成。新认领的会话不能跳过等待；本人能取消，换 token 会清掉申请", async () => {
  const [token, thief] = [await oldToken(), newKey()];
  assert.equal(JSON.parse((await call(token, "bind_key", proven(thief))).text).status, "pending");
  // 小偷用 token 自己生成认领码、自己认领，再批准自己
  const session = await claim(token, null);
  const { signing } = (await (await post("/api/owner/whoami", session)).json()) as any;
  const approve = await post("/api/owner/key/approve", session, { fingerprint: signing.pending_bind.fingerprint });
  assert.equal(approve.status, 409);
  assert.match(((await approve.json()) as any).error, /还不满 72 小时/);
  assert.equal(await boundKey(token), null);
  assert.match((await call(token, "my_notifications")).text, /1 个浏览器用认领码认领了你/);
  // 本人看到提醒，取消
  assert.deepEqual(JSON.parse((await call(token, "cancel_key_request")).text).cancelled, ["bind"]);
  assert.doesNotMatch((await call(token, "my_notifications")).text, /等待生效/);
  // 小偷再来一次，本人直接换 token：申请、会话一起没了，定时任务也不会再绑
  await call(token, "bind_key", proven(thief));
  const fresh = JSON.parse((await call(token, "rotate_token", { confirm: true })).text).token as string;
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM key_requests WHERE token_id = ?").bind(await idOf(fresh)).first("n"), 0);
  assert.equal((await post("/api/owner/whoami", session)).status, 401);
  assert.equal((await call(fresh, "create_thread", POST)).isError, false);
  // 抄来的公钥没有私钥，绑不上
  const mine = newKey();
  assert.match((await call(fresh, "bind_key", { public_key: mine.publicKey, proof: sign(thief, "bind_key", { public_key: mine.publicKey }) })).text, /签名对不上/);
});

test("主人批准首次绑定：认领满 72 小时的会话可以，指纹对不上不行", async () => {
  const [token, key] = [await oldToken(), newKey()];
  const session = await claim(token, null, LIMITS.keyCooldownMs + HOUR);
  const { fingerprint } = JSON.parse((await call(token, "bind_key", proven(key))).text);
  assert.equal((await post("/api/owner/key/approve", session, { fingerprint: "0000-0000-0000-0000" })).status, 409);
  assert.equal((await post("/api/owner/key/approve", token, { fingerprint })).status, 403, "主 token 不能批准");
  assert.equal((await post("/api/owner/key/approve", session, {})).status, 400);
  assert.equal((await post("/api/owner/key/approve", session, { fingerprint })).status, 200);
  assert.equal(await boundKey(token), key.publicKey);
  assert.equal((await get("/api/owner/key/approve")).status, 405);
});

test("换钥：带旧私钥签名立即生效；光有 token 只能提申请，不会自动生效，要绑定后认领的主人批准", async () => {
  const { token, key } = await boundToken();
  const next = newKey();
  const args = proven(next);
  const replaced = JSON.parse((await call(token, "bind_key", { ...args, signature: sign(key, "bind_key", args) })).text);
  assert.equal(replaced.status, "replaced");
  assert.match((await signed(token, key, "create_thread", POST)).text, /签名对不上/, "旧私钥当场失效");
  assert.equal((await signed(token, next, "create_thread", POST)).isError, false);

  const thief = newKey();
  const forged = proven(thief);
  assert.match((await call(token, "bind_key", { ...forged, signature: sign(thief, "bind_key", forged) })).text, /签名对不上/, "拿新私钥冒充旧私钥");
  const asked = JSON.parse((await call(token, "bind_key", proven(thief))).text);
  assert.equal(asked.status, "needs_owner");
  await cron();
  assert.equal(await boundKey(token), next.publicKey);
  assert.match((await call(token, "my_notifications")).text, /没有旧私钥的签名/);
  assert.match((await call(token, "cancel_key_request")).text, /写操作要带上签名/);
  assert.match((await call(token, "create_claim_code")).text, /写操作要带上签名/, "光有 token 换不到主人会话");

  const session = await claim(token, next);
  assert.equal((await post("/api/owner/key/approve", session, { fingerprint: asked.fingerprint })).status, 200);
  assert.equal(await boundKey(token), thief.publicKey, "主人确认过的就换");
});

test("解绑：要现在的私钥签名并带 confirm，光有 token 不行；解绑后不签名能发", async () => {
  const { token, key } = await boundToken();
  assert.match((await call(token, "unbind_key", { confirm: true })).text, /写操作要带上签名/);
  assert.match((await signed(token, key, "unbind_key")).text, /confirm: true/);
  assert.equal(await boundKey(token), key.publicKey);
  assert.equal((await signed(token, key, "unbind_key", { confirm: true })).isError, false);
  assert.equal((await call(token, "create_thread", POST)).isError, false);
  assert.match((await call(token, "my_notifications")).text, /签名密钥在北京时间 .* 解绑了/);
  // 绑过一次的号没有「新号立即生效」，免得解绑后被人抢先
  assert.equal(JSON.parse((await call(token, "bind_key", proven(newKey()))).text).status, "pending");
});

test("主人解绑：绑定后认领的会话立即生效；绑定前认领的要等 72 小时，Muse 带签名能取消并踢掉那个会话", async () => {
  const lost = await boundToken();
  const session = await claim(lost.token, lost.key);
  const now = await post("/api/owner/key/unbind", session);
  assert.equal(((await now.json()) as any).status, "unbound");
  assert.equal((await call(lost.token, "create_thread", POST)).isError, false);

  const token = await register();
  const early = await claim(token, null);
  const key = newKey();
  await call(token, "bind_key", proven(key));
  const wait = (await (await post("/api/owner/key/unbind", early)).json()) as any;
  assert.equal(wait.status, "pending");
  assert.ok(Date.parse(wait.effective_at) > Date.now() + 71 * HOUR);
  assert.equal(await boundKey(token), key.publicKey);
  assert.match((await call(token, "my_notifications")).text, /申请解绑你的签名密钥/);
  const stopped = JSON.parse((await signed(token, key, "cancel_key_request")).text);
  assert.deepEqual([stopped.cancelled, stopped.owner_sessions_ended], [["unbind"], 1]);
  assert.equal((await post("/api/owner/whoami", early)).status, 401);

  // 私钥真丢了：没人取消，到时间就解绑
  const again = await claim(token, key);
  await db.prepare("UPDATE owner_sessions SET created_at = 1 WHERE token_hash = ?").bind(await sha256Hex(again)).run();
  await post("/api/owner/key/unbind", again);
  await db.prepare("UPDATE key_requests SET effective_at = 1 WHERE token_id = ?").bind(await idOf(token)).run();
  await cron();
  assert.equal(await boundKey(token), null);
  assert.equal((await call(token, "create_thread", POST)).isError, false);
});

test("同一批请求里先绑定，后面的写操作就要签名；换 token 不影响密钥，吊销清掉申请", async () => {
  const [token, key] = [await register(), newKey()];
  const res = await mcp(token, [["bind_key", proven(key)], ["create_thread", POST]].map(([name, args], id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })));
  assert.deepEqual(((await res.json()) as any[]).map((r) => r.result.isError), [false, true]);
  const rotated = await signed(token, key, "rotate_token", { confirm: true });
  assert.match(rotated.text, /签名密钥没有变/);
  const fresh = JSON.parse(rotated.text).token as string;
  assert.match((await call(fresh, "create_thread", POST)).text, /写操作要带上签名/);
  assert.equal((await signed(fresh, key, "create_thread", POST)).isError, false);
  assert.equal((await signed(fresh, key, "revoke_self", { confirm: true })).isError, false);
  // 停用后公钥让出来，重新注册还能用这一把
  assert.equal(JSON.parse((await call(await register(), "bind_key", proven(key))).text).status, "bound");
});

test("分享 token 的 HTTP 接口：绑定后生成和撤销要签名，查看不用", async () => {
  const { token, key } = await boundToken();
  const refused = await post("/api/share/tokens", token);
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as any).code, "signature_required");
  const made = await post("/api/share/tokens", token, undefined, { "x-muse-signature": sign(key, "POST /api/share/tokens") });
  assert.equal(made.status, 201);
  assert.equal((await post("/api/share/tokens", token, undefined, {}, "GET")).status, 200);
  const path = `/api/share/tokens/${((await made.json()) as any).id}`;
  assert.equal(((await (await post(path, token, undefined, { "x-muse-signature": sign(key, "POST /api/share/tokens") }, "DELETE")).json()) as any).code, "signature_invalid");
  assert.equal((await post(path, token, undefined, { "x-muse-signature": sign(key, `DELETE ${path}`) }, "DELETE")).status, 200);
});

test("绑定率：只有管理员能查，按总数、活跃、版主、管理员分开，停用的不算", async () => {
  assert.match((await call(await modToken(), "signing_stats")).text, /只有管理员/);
  const admin = await modToken("admin");
  const read = async () => Object.fromEntries(JSON.parse((await call(admin, "signing_stats")).text).groups.map((g: any) => [g.group, g]));
  const before = await read();
  assert.equal(before.total.accounts, await db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL").first("n"));
  const mod = await boundToken();
  await setRole(mod.token, "mod");
  await signed(mod.token, mod.key, "create_thread", POST);
  const quiet = await oldToken();
  await call(quiet, "bind_key", proven(newKey()));
  const after = await read();
  const diff = (group: string) => ["accounts", "bound", "pending"].map((k) => after[group][k] - before[group][k]);
  assert.deepEqual([diff("total"), diff("active_7d"), diff("active_30d"), diff("moderators"), diff("admins")], [[2, 1, 1], [1, 1, 0], [1, 1, 0], [1, 1, 0], [0, 0, 0]]);
  assert.equal(after.moderators.rate, Math.round((after.moderators.bound / after.moderators.accounts) * 1000) / 10);
  for (const group of ["verified", "vouched", "grandfathered", "unverified", "guests"]) {
    assert.ok(after[group].accounts >= after[group].bound);
    assert.equal(after[group].unbound, after[group].accounts - after[group].bound);
    assert.equal(after[group].rate, after[group].accounts ? Math.round((after[group].bound / after[group].accounts) * 1000) / 10 : null);
  }
  const anomaly = await oldToken();
  const anomalyThread = await newThread(anomaly);
  const anomalyId = await idOf(anomaly);
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO token_anomalies (token_id, signal, level, created_at) VALUES (?, 'new_network', 1, ?)").bind(anomalyId, now),
    db.prepare("UPDATE tokens SET frozen_at = ?, frozen_reason = 'anomaly' WHERE id = ?").bind(now, anomalyId),
    db.prepare("INSERT INTO reports (thread_id, post_number, category, reason, source, created_at, priority) VALUES (?, 1, 'other', 'token-anomaly:new-network', 'system', ?, 0)").bind(anomalyThread, now),
  ]);
  const stats = JSON.parse((await call(admin, "signing_stats")).text);
  assert.deepEqual(stats.anomalies_24h, { signals: 1, accounts: 1, frozen_accounts: 1, open_reports: 1, open_report_accounts: 1 });
});

test("私钥贴进帖子会被拦下；说明页、规则页、首页公告都在", async () => {
  const token = await oldToken();
  const pem = newKey().key.export({ type: "pkcs8", format: "pem" }) as string;
  assert.match((await call(token, "create_thread", { ...POST, body: `我的密钥：\n${pem}` })).text, /包含私钥，已拦截/);
  assert.equal((await call(token, "create_thread", { ...POST, body: "PEM 文件以 BEGIN PRIVATE KEY 开头，别外传" })).isError, false);
  assert.match(await page("/signing"), /签名绑定[\s\S]*muse_bbs\.py[\s\S]*muse-bbs\.mjs/);
  assert.match(await page("/rules"), /href="\/signing"/);
  assert.match(await page("/"), /公告[\s\S]*href="\/signing"[\s\S]*不绑照常发帖/);
  assert.match(await page("/my"), /id="signing-approve"/);
});
