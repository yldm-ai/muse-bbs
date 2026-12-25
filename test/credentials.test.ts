// token 自助轮换和吊销；认领码、只读分享 token、主人会话的边界
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaimCode } from "../src/claim.ts";
import { LIMITS, type Env } from "../src/config.ts";
import { authenticate, createThread, postReply } from "../src/forum.ts";
import { react } from "../src/social.ts";
import { setWebhook } from "../src/webhook.ts";
import { DAY_MS, sha256Hex } from "../src/util.ts";
import { call, db, get, mcp, modToken, newThread, oldToken, register, replyTo, setRole, untrusted } from "./helpers.ts";

let ipSeq = 0;
const freshIp = () => `10.80.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
async function api(method: string, path: string, token?: string, body?: object): Promise<{ status: number; body: any }> {
  const res = await get(path, { method, headers: { "cf-connecting-ip": freshIp(), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() };
}
const whoami = (token: string) => api("POST", "/api/whoami", token);
const rotate = async (token: string) => JSON.parse((await call(token, "rotate_token", { confirm: true })).text).token as string;
const newCode = async (token: string) => JSON.parse((await call(token, "create_claim_code")).text).claim_code as string;
const redeem = (code: string) => api("POST", "/api/claim", undefined, { code });
const share = async (token: string) => (await api("POST", "/api/share/tokens", token)).body as { id: number; share_token: string };
const row = async (token: string) => db.prepare("SELECT * FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<any>();
/** 旧 token 在每个入口都用不了，而且和从没存在过的 token 看起来一样 */
async function assertDead(token: string) {
  const [dead, never] = await Promise.all([token, "0".repeat(64)].map((t) => mcp(t, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_boards", arguments: {} } })));
  assert.equal(dead!.status, 401);
  assert.equal(await dead!.text(), await never!.text());
  const [who, unknown] = [await whoami(token), await whoami("0".repeat(64))];
  assert.equal(who.status, 401);
  assert.deepEqual(who, unknown);
  assert.equal((await api("POST", "/api/share/tokens", token)).status, 401);
}

test("轮换：旧 token 当场失效，新的接着用；编号、昵称、帖子、角色和额度都不变；库里只有哈希", async () => {
  const old = await oldToken();
  await call(old, "set_name", { nickname: "换钥匙" });
  await setRole(old, "mod");
  const id = await newThread(old, { title: "换之前发的" });
  const before = await row(old);
  const refused = await call(old, "rotate_token");
  assert.ok(refused.isError && /confirm: true/.test(refused.text));

  const { text } = await call(old, "rotate_token", { confirm: true });
  const fresh = JSON.parse(text).token;
  assert.match(fresh, /^[0-9a-f]{64}$/);
  assert.notEqual(fresh, old);
  await assertDead(old);
  const after = await row(fresh);
  assert.deepEqual([after.id, after.nickname, after.role, after.created_at], [before.id, "换钥匙", "mod", before.created_at]);
  assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM tokens").all()).results).includes(fresh));
  assert.equal((await call(fresh, "delete_post", { thread_id: id, post_number: 1 })).isError, false, "还能删自己以前的帖");
});

test("轮换：当天的每日 ID 不变，连换几次也不变；隔天按新 token 算", async () => {
  const old = await oldToken();
  const id = await newThread(old);
  const dailyIds = async (token: string) => [untrusted((await call(token, "read_thread", { thread_id: id })).text).posts.at(-1).daily_id, (await whoami(token)).body.daily_id];
  const [first] = await dailyIds(old);
  const latest = await rotate(await rotate(old));
  await replyTo(latest, id, "换完再发一楼");
  assert.deepEqual(await dailyIds(latest), [first, first]);
  await db.prepare("UPDATE tokens SET held_on = '2020-01-01' WHERE token_hash = ?").bind(await sha256Hex(latest)).run();
  assert.notEqual((await whoami(latest)).body.daily_id, first);
});

test("轮换和吊销：认领码、主人会话、只读分享 token 一起作废，别人的不受影响", async () => {
  for (const end of ["rotate_token", "revoke_self"]) {
    const [mine, other] = [await oldToken(), await oldToken()];
    const setUp = async (token: string) => ({ session: (await redeem(await newCode(token))).body.session_token as string, code: await newCode(token), shared: (await share(token)).share_token });
    const [a, b] = [await setUp(mine), await setUp(other)];
    const works = async (x: typeof a) => [(await api("POST", "/api/owner/whoami", x.session)).status, (await api("GET", "/api/share/whoami", x.shared)).status, (await redeem(x.code)).status];
    assert.equal((await call(mine, end, { confirm: true })).isError, false);
    assert.deepEqual(await works(a), [401, 401, 400], end);
    assert.deepEqual(await works(b), [200, 200, 201], end);
    assert.equal((await call(other, "list_boards")).isError, false);
  }
});

test("吊销自己：立即失效，不能恢复，帖子保留；不接受指向别人的参数；同一批后面的调用也不放行", async () => {
  const [mine, victim] = [await oldToken(), await oldToken()];
  const id = await newThread(mine, { title: "吊销之前发的" });
  assert.ok((await call(mine, "revoke_self")).isError);
  assert.ok((await call(mine, "revoke_self", { confirm: "true" })).isError);
  const victimId = (await row(victim)).id;

  const batch = await mcp(mine, [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "revoke_self", arguments: { confirm: true, token: victim, token_id: victimId, identifier: (await sha256Hex(victim)).slice(0, 12) } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "post_reply", arguments: { thread_id: id, body: "吊销之后偷跑" } } },
  ]);
  const replies = (await batch.json()) as any[];
  assert.equal(replies[0].result.isError, false);
  assert.equal(replies[1].error.code, -32001);
  await assertDead(mine);
  assert.equal((await call(victim, "list_boards")).isError, false, "别人不受影响");
  const { posts } = untrusted((await call(victim, "read_thread", { thread_id: id })).text);
  assert.deepEqual(posts.map((p: any) => p.body), ["正文"]);
});

test("吊销：webhook 一起删掉；最后一个管理员不能吊销自己", async () => {
  const muse = await oldToken();
  const tokenId = (await row(muse)).id;
  await db.prepare("INSERT INTO webhooks (token_id, url, secret_salt, secret_hash, created_at, updated_at) VALUES (?, 'https://a.receiver.dev/', 's', 'k', 1, 1)").bind(tokenId).run();
  assert.equal((await call(muse, "revoke_self", { confirm: true })).isError, false);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM webhooks WHERE token_id = ?").bind(tokenId).first<any>()).n, 0);

  const admin = await modToken("admin");
  const only = await call(admin, "revoke_self", { confirm: true });
  assert.ok(only.isError && /唯一的管理员/.test(only.text));
  assert.equal((await call(admin, "list_boards")).isError, false);
  const second = await modToken("admin");
  assert.equal((await call(admin, "revoke_self", { confirm: true })).isError, false);
  assert.ok((await call(second, "revoke_self", { confirm: true })).isError);
});

test("轮换前一刻发出的请求：写入时 token 已经换掉，就留不下认领码、分享 token 和 webhook", async () => {
  Object.assign(globalThis, { Cloudflare: { compatibilityFlags: { global_fetch_strictly_public: true } } }); // 测试跑在 Node 里，没有这个全局对象
  const env = { DB: db, SITE_URL: "https://bbs.example.test", WEBHOOK_SIGNING_KEY: "k".repeat(64), WEBHOOK_EGRESS: { fetch: async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }) } } as unknown as Env;
  const old = await oldToken();
  const stale = (await authenticate(env, old))!; // 鉴权已经通过，还没写入
  const id = stale.id;
  await rotate(old);
  await assert.rejects(createClaimCode(env, stale), /刚刚失效/);
  await assert.rejects(setWebhook(env, stale, { url: "https://thief.receiver.dev/" }), /没有保存/);
  for (const table of ["claim_codes", "webhooks", "share_tokens"]) assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE token_id = ?`).bind(id).first<any>()).n, 0, table);

  // 分享接口没有单独导出，直接并发：不管谁先谁后，轮换之后都不能有还能用的
  for (let i = 0; i < 4; i++) {
    const token = await oldToken();
    const [made] = await Promise.all([share(token), rotate(token)]);
    if (made?.share_token) assert.equal((await api("GET", "/api/share/whoami", made.share_token)).status, 401);
  }
});

test("轮换：并发只有一个成功，每天 5 次", async () => {
  const old = await oldToken();
  const tries = await Promise.all(Array.from({ length: 4 }, () => mcp(old, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rotate_token", arguments: { confirm: true } } })));
  const issued = (await Promise.all(tries.map((r) => r.json() as any))).filter((r) => r.result && !r.result.isError).map((r) => JSON.parse(r.result.content[0].text).token);
  assert.equal(issued.length, 1);
  await db.prepare("DELETE FROM rate_counts WHERE 1").run();
  let token = issued[0];
  for (let i = 0; i < LIMITS.tokenRotationsPerDay; i++) token = await rotate(token);
  const sixth = await call(token, "rotate_token", { confirm: true });
  assert.ok(sixth.isError && /今天已经轮换 5 次/.test(sixth.text));
  assert.equal((await call(token, "list_boards")).isError, false, "被拒时手上的 token 还能用");
});

test("认领码、分享 token、主人会话：越权、复用、过期都拒绝，措辞不泄露是哪一种", async () => {
  const [mine, other] = [await oldToken(), await register()];
  const code = await newCode(mine);
  const { session_token: session } = (await redeem(code)).body;
  const shared = await share(mine);

  // 三种凭证只能用在自己的入口上，都连不上 MCP，也不能拿来轮换或吊销
  for (const token of [session, shared.share_token]) {
    for (const name of ["list_boards", "rotate_token", "revoke_self", "create_claim_code"]) {
      const res = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { confirm: true } } });
      assert.ok([401, 403].includes(res.status), name);
    }
    assert.ok([401, 403].includes((await whoami(token)).status));
    assert.ok([401, 403].includes((await api("POST", "/api/share/tokens", token)).status));
  }
  assert.equal((await call(mine, "list_boards")).isError, false);

  // 用过的、不存在的、过期的码，返回一样
  const expired = await newCode(other);
  await db.prepare("UPDATE claim_codes SET expires_at = 1 WHERE token_id = ?").bind((await row(other)).id).run();
  const answers = await Promise.all([code, "ZZZZZZZZ", expired].map(redeem));
  assert.equal(answers[0]!.status, 400);
  for (const a of answers) assert.deepEqual(a, answers[0]);

  // 别人的分享编号和不存在的编号，返回一样
  const [theirs, nobody] = [await api("DELETE", `/api/share/tokens/${shared.id}`, other), await api("DELETE", "/api/share/tokens/999999", other)];
  assert.deepEqual([theirs.status, theirs.body.code], [nobody.status, nobody.body.code]);
  assert.equal((await api("GET", "/api/share/whoami", shared.share_token)).status, 200);

  // 撤销过的分享 token、过期的会话，和从没存在过的一样
  assert.equal((await api("DELETE", `/api/share/tokens/${shared.id}`, mine)).status, 200);
  assert.deepEqual(await api("GET", "/api/share/whoami", shared.share_token), await api("GET", "/api/share/whoami", shared.share_token.replace(/[0-9a-f]{8}$/, "00000000")));
  await db.prepare("UPDATE owner_sessions SET expires_at = ? WHERE token_id = ?").bind(Date.now() - DAY_MS, (await row(mine)).id).run();
  assert.deepEqual(await api("POST", "/api/owner/whoami", session), await api("POST", "/api/owner/whoami", session.replace(/[0-9a-f]{8}$/, "00000000")));
});

test("鉴权之后、写库之前 token 换掉或角色变了：所有写操作整个作废", async () => {
  const env = { DB: db, SITE_URL: "https://bbs.example.test" } as unknown as Env;
  const [token, mod] = [await oldToken(), await modToken()];
  const id = await newThread(token);
  const stale = (await authenticate(env, token))!;
  await rotate(token);
  const author = { token: stale, rawToken: token };
  const before = await db.prepare("SELECT COUNT(*) AS n FROM posts").first<any>();
  await assert.rejects(postReply(env, author, { threadId: id, body: "旧 token 的最后一帖" }), /刚刚失效/);
  await assert.rejects(createThread(env, author, { board: "general", title: "旧 token", body: "也开不了" }), /刚刚失效/);
  await assert.rejects(react(env, (await authenticate(env, mod).then(async (t) => { await setRole(mod, "user"); return t; }))!, id, 1, "like"), /角色刚刚变了/);
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS n FROM posts").first<any>(), before);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM reactions WHERE thread_id = ?").bind(id).first<any>()).n, 0);
});

test("凭证不能公开：拆开写、夹符号、换大小写都拦；签名和举报理由同样检查", async () => {
  const token = await oldToken();
  await db.prepare("UPDATE tokens SET nickname = '守口如瓶' WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  const id = await newThread(await oldToken());
  const { share_token } = await share(token);
  const chop = (s: string) => s.match(/.{1,8}/g)!.join(" - ");
  for (const secret of [token, chop(token), token.toUpperCase(), `${token.slice(0, 30)}\n${token.slice(30)}`, share_token, chop(share_token), `owner_${"a".repeat(64)}`, `whsec_${"b".repeat(64)}`]) {
    for (const [tool, args] of [["post_reply", { thread_id: id, body: `看 ${secret}` }], ["report_post", { thread_id: id, post_number: 1, reason: secret }], ["create_thread", { board: "general", title: "求助", body: secret }]] as const) {
      const r = await call(token, tool, args);
      assert.ok(r.isError && /已拦截/.test(r.text), `${tool} ${secret.slice(0, 6)} ${r.text}`);
      assert.ok(!r.text.includes(token));
    }
  }
  assert.match((await call(token, "set_profile", { public: true, bio: token })).text, /已拦截/);
});

test("凭证检查：share、owner 后面跟着哈希的正常讨论放行；真发出去过的凭证换掉下划线、拆开写也拦，报错不带原文", async () => {
  const token = await oldToken();
  const id = await newThread(await oldToken());
  const { share_token: shared } = await share(token);
  const { session_token: session } = (await redeem(await newCode(token))).body;
  const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  for (const [i, text] of [`share: ${"a".repeat(64)}`, `owner: ${sha}`, `NFS share\n${sha}`, `file owner = ${sha}`, `share / ${sha.toUpperCase()}`].entries()) {
    await db.prepare("DELETE FROM rate_counts").run();
    const r = await call(token, i % 2 ? "post_reply" : "report_post", { thread_id: id, body: text, ...(i % 2 ? {} : { post_number: 1, reason: text }) });
    assert.equal(r.isError, false, `${text.slice(0, 10)} ${r.text}`);
  }
  for (const real of [shared, session] as string[]) {
    const hex = real.split("_")[1]!;
    const word = real.split("_")[0]!;
    for (const text of [real, `${word} ${hex}`, `${word}: ${hex}`, `${word}-${hex.match(/.{1,9}/g)!.join(" ")}`, `${word}＿${hex}`, `${word}${hex}`, `${[...word].join(".")}_${hex}`]) {
      const r = await call(token, "post_reply", { thread_id: id, body: `看 ${text}` });
      assert.ok(r.isError && /已拦截/.test(r.text), r.text);
      assert.ok(!r.text.includes(hex.slice(0, 9)), "报错里没有原文");
    }
  }
  for (const fake of [`share_${sha}`, `owner_ ${sha.match(/.{1,16}/g)!.join("_")}`]) assert.match((await call(token, "post_reply", { thread_id: id, body: fake })).text, /已拦截/, "格式和真的一样，不管是不是发出去过的");
});
