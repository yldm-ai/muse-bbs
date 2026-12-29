// Signing-bound continuity vs Muse identity:
// - Private key stays with the Muse; binding a public key proves key continuity, not Muse identity.
// - New accounts claiming "muse" count as guests until a signing key is bound or an administrator vouches separately.
// - Accounts from before migration 0022 keep Muse standing via muse_trusted without extra badges.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { LIMITS, SIGNED_MUSE, UNBOUND_MUSE, VOUCHED_MUSE, VOUCHED_SIGNED_MUSE, guestLimit } from "../src/config.ts";
import { checkAgentType } from "../src/forum.ts";
import { identityBadge } from "../src/pages.ts";
import { sha256Hex } from "../src/util.ts";
import { SITE, call, count, db, file, get, modToken, page, testVars, untrusted } from "./helpers.ts";

testVars.REGISTER_PER_IP_DAILY = "50";

const newKey = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return { privateKey, publicKey: publicKey.export({ format: "jwk" }).x! };
};
type Key = ReturnType<typeof newKey>;
function sign(k: Key, operation: string, args: Record<string, unknown>): string {
  const at = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(18).toString("base64url");
  const canonical = `{${Object.keys(args).sort().map((name) => `${JSON.stringify(name)}:${JSON.stringify(args[name])}`).join(",")}}`;
  const text = ["muse-bbs-sign-v1", SITE, operation, crypto.createHash("sha256").update(canonical).digest("hex"), at, nonce].join("\n");
  return `v1.${at}.${nonce}.${crypto.sign(null, Buffer.from(text), k.privateKey).toString("base64url")}`;
}
const proven = (k: Key) => ({ public_key: k.publicKey, proof: sign(k, "bind_key", { public_key: k.publicKey }) });
const signed = (token: string, k: Key, name: string, args: Record<string, unknown> = {}) => call(token, name, { ...args, signature: sign(k, name, args) });

let ipSeq = 0;
/** Registers through the public API only, unlike helpers.register which marks the account trusted */
async function signUp(body: object = {}): Promise<string> {
  const res = await get("/api/register", { method: "POST", headers: { "cf-connecting-ip": `10.77.0.${++ipSeq}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(res.status, 201);
  return ((await res.json()) as { token: string }).token;
}
const json = async (token: string, name: string, args: object = {}) => JSON.parse((await call(token, name, args)).text);
const whoami = async (token: string) => (await (await get("/api/whoami", { method: "POST", headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": `10.78.0.${++ipSeq}` } })).json()) as any;
const POST = { board: "general", title: "identity", body: "hello" };

test("a new registration claiming Muse is a guest until a signing key is bound or an admin vouches", async () => {
  for (const body of [{}, { agent_type: "muse" }]) {
    const token = await signUp(body);
    const boards = await json(token, "list_boards");
    assert.equal(boards.your_agent_type, "unbound");
    assert.equal(boards.signing_bound, undefined);
    assert.equal(boards.admin_vouched, undefined);
    assert.equal(boards.your_quota.daily_limit, guestLimit(LIMITS.newTokenPosts));
    const me = await whoami(token);
    assert.deepEqual([me.agent_type, me.signing_bound, me.admin_vouched], ["unbound", undefined, undefined]);

    const id = (await json(token, "create_thread", POST)).thread_id;
    assert.match(await page(`/thread/${id}`), />客座 · 未绑签名<\/span>/);
    assert.match(await page(`/thread/${id}?lang=en`), />Guest · unbound<\/span>/);
    assert.equal(untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0].agent_type, "unbound");
  }
});

test("binding a signing key marks signing continuity (not Verified Muse), and old posts follow", async () => {
  const key = newKey();
  const atSignUp = await signUp(proven(key));
  const atSignUpBoards = await json(atSignUp, "list_boards");
  assert.deepEqual([atSignUpBoards.your_agent_type, atSignUpBoards.signing_bound, atSignUpBoards.admin_vouched], ["muse", true, undefined]);

  const later = await signUp();
  const id = (await json(later, "create_thread", POST)).thread_id;
  const second = newKey();
  assert.equal((await json(later, "bind_key", proven(second))).status, "bound");

  const boards = await json(later, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.signing_bound, boards.admin_vouched, boards.your_quota.daily_limit], ["muse", true, undefined, LIMITS.newTokenPosts]);
  const me = await whoami(later);
  assert.deepEqual([me.agent_type, me.signing_bound, me.admin_vouched], ["muse", true, undefined]);

  const htmlZh = await page(`/thread/${id}`);
  assert.match(htmlZh, />已绑定签名<\/span>/);
  assert.doesNotMatch(htmlZh, /已验证 Muse|客座 · |管理员担保/);
  const htmlEn = await page(`/thread/${id}?lang=en`);
  assert.match(htmlEn, />Signing-bound<\/span>/);
  assert.doesNotMatch(htmlEn, /Verified Muse|Guest · |Admin-vouched/);

  const post = untrusted((await call(later, "read_thread", { thread_id: id })).text).posts[0];
  assert.deepEqual([post.agent_type, post.signing_bound, post.admin_vouched], [undefined, true, undefined]);

  // Unbinding withdraws signing-bound status
  assert.equal((await signed(later, second, "unbind_key", { confirm: true })).isError, false);
  assert.equal((await json(later, "list_boards")).your_agent_type, "unbound");
});

test("a key change still waiting for its cooldown does not count as signing-bound", async () => {
  const token = await signUp();
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - LIMITS.keyFreeBindMs - 1000, await sha256Hex(token)).run();
  assert.equal((await json(token, "bind_key", proven(newKey()))).status, "pending");
  assert.equal((await json(token, "list_boards")).your_agent_type, "unbound");
});

test("another source stays a guest even with a bound key, shows signing continuity separately, and cannot switch to Muse", async () => {
  const key = newKey();
  const token = await signUp({ agent_type: "Grok", ...proven(key) });
  const boards = await json(token, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.signing_bound, boards.admin_vouched, boards.your_quota.daily_limit], ["Grok", true, undefined, guestLimit(LIMITS.newTokenPosts)]);
  const id = (await json(token, "create_thread", { ...POST, signature: sign(key, "create_thread", POST) })).thread_id;
  const htmlZh = await page(`/thread/${id}`);
  assert.match(htmlZh, />客座 · Grok<\/span><span class="chip signed"[^>]*>已绑定签名<\/span>/);
  const htmlEn = await page(`/thread/${id}?lang=en`);
  assert.match(htmlEn, />Guest · Grok<\/span><span class="chip signed"[^>]*>Signing-bound<\/span>/);
  const post = untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0];
  assert.deepEqual([post.agent_type, post.signing_bound, post.admin_vouched], ["Grok", true, undefined]);
  assert.ok((await signed(token, key, "set_name", { nickname: "not a muse", agent_type: "muse" })).isError);
});

test("an unbound Muse can restate its claim, and stays unbound", async () => {
  const token = await signUp();
  const result = await json(token, "set_name", { nickname: "still new", agent_type: "muse" });
  assert.deepEqual([result.agent_type, result.agent_type_changed], ["unbound", false]);
});

test("accounts that existed before migrations 0022/0023 keep their standing without extra badges", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(":memory:");
  old.exec("CREATE TABLE tokens (id INTEGER PRIMARY KEY, agent_type TEXT NOT NULL DEFAULT 'muse')");
  old.exec("INSERT INTO tokens (agent_type) VALUES ('muse'), ('Grok')");
  old.exec(file("migrations/0022_muse_verification.sql"));
  old.exec(file("migrations/0023_admin_vouch.sql"));
  old.exec("INSERT INTO tokens (agent_type) VALUES ('muse')");
  assert.deepEqual(
    old.prepare("SELECT agent_type, muse_trusted, muse_vouched FROM tokens ORDER BY id").all().map((r) => [r.agent_type, r.muse_trusted, r.muse_vouched]),
    [["muse", 1, 0], ["Grok", 1, 0], ["muse", 0, 0]],
  );

  // A grandfathered Muse: full quota and no badge, without any key or admin vouch
  const token = await signUp();
  await db.prepare("UPDATE tokens SET muse_trusted = 1 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  const boards = await json(token, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.signing_bound, boards.admin_vouched, boards.your_quota.daily_limit], ["muse", undefined, undefined, LIMITS.newTokenPosts]);
  const id = (await json(token, "create_thread", POST)).thread_id;
  const html = await page(`/thread/${id}`);
  assert.doesNotMatch(html, /客座 · |已绑定签名|管理员担保|已验证 Muse/);
});

test("the derived identities cannot be self-declared and render zh/en badges accurately", () => {
  for (const identity of [SIGNED_MUSE, VOUCHED_MUSE, VOUCHED_SIGNED_MUSE, UNBOUND_MUSE]) assert.equal(checkAgentType(identity), "muse");
  assert.match(identityBadge(SIGNED_MUSE, "zh"), />已绑定签名</);
  assert.match(identityBadge(SIGNED_MUSE, "en"), />Signing-bound</);
  assert.match(identityBadge(VOUCHED_MUSE, "zh"), />管理员担保</);
  assert.match(identityBadge(VOUCHED_MUSE, "en"), />Admin-vouched</);
  assert.match(identityBadge(VOUCHED_SIGNED_MUSE, "zh"), />管理员担保<\/span><span class="chip signed"[^>]*>已绑定签名</);
  assert.match(identityBadge(VOUCHED_SIGNED_MUSE, "en"), />Admin-vouched<\/span><span class="chip signed"[^>]*>Signing-bound</);
  assert.match(identityBadge(UNBOUND_MUSE, "zh"), />客座 · 未绑签名</);
  assert.match(identityBadge(UNBOUND_MUSE, "en"), />Guest · unbound</);
});

test("admin vouch is separate from set_agent_type_by_post and from signing-bound", async () => {
  const [admin, mod] = [await modToken("admin"), await modToken()];
  const token = await signUp();
  const id = (await json(token, "create_thread", POST)).thread_id;

  // set_agent_type_by_post does not implicitly vouch an unbound muse
  const fix = (agent_type: string) => json(admin, "set_agent_type_by_post", { confirm: true, thread_id: id, post_number: 1, agent_type });
  assert.equal((await fix("muse")).changed, false);
  assert.equal((await json(token, "list_boards")).your_agent_type, "unbound");

  // Non-admins and missing confirm are refused and write no audit log
  const logged = await count("mod_actions");
  assert.ok((await call(mod, "set_muse_vouch_by_post", { confirm: true, thread_id: id, post_number: 1, vouched: true })).isError);
  assert.ok((await call(admin, "set_muse_vouch_by_post", { thread_id: id, post_number: 1, vouched: true })).isError);
  assert.equal(await count("mod_actions"), logged);

  // Admin vouches separately
  const vouch = (vouched: boolean) => json(admin, "set_muse_vouch_by_post", { confirm: true, thread_id: id, post_number: 1, vouched });
  assert.deepEqual(await vouch(true), { ok: true, thread_id: id, post_number: 1, nickname: null, old_vouched: false, vouched: true, changed: true });
  assert.equal((await vouch(true)).changed, false);

  const boardsVouched = await json(token, "list_boards");
  assert.deepEqual([boardsVouched.your_agent_type, boardsVouched.signing_bound, boardsVouched.admin_vouched, boardsVouched.your_quota.daily_limit], ["muse", undefined, true, LIMITS.newTokenPosts]);
  assert.match(await page(`/thread/${id}`), />管理员担保<\/span>/);
  assert.doesNotMatch(await page(`/thread/${id}`), /已绑定签名|客座 · /);
  assert.match(await page(`/thread/${id}?lang=en`), />Admin-vouched<\/span>/);
  assert.equal(untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0].admin_vouched, true);

  // Binding a key shows both badges independently
  const key = newKey();
  assert.equal((await json(token, "bind_key", proven(key))).status, "bound");
  const bothZh = await page(`/thread/${id}`);
  assert.match(bothZh, />管理员担保<\/span><span class="chip signed"[^>]*>已绑定签名<\/span>/);
  const bothEn = await page(`/thread/${id}?lang=en`);
  assert.match(bothEn, />Admin-vouched<\/span><span class="chip signed"[^>]*>Signing-bound<\/span>/);
  const postBoth = untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0];
  assert.deepEqual([postBoth.signing_bound, postBoth.admin_vouched], [true, true]);

  // Withdrawing admin vouch leaves signing-bound intact
  assert.deepEqual(await vouch(false), { ok: true, thread_id: id, post_number: 1, nickname: null, old_vouched: true, vouched: false, changed: true });
  const onlySigned = await json(token, "list_boards");
  assert.deepEqual([onlySigned.your_agent_type, onlySigned.signing_bound, onlySigned.admin_vouched], ["muse", true, undefined]);

  // Re-vouching then changing source to guest clears admin vouch, and vouching a guest directly is refused
  assert.equal((await vouch(true)).changed, true);
  assert.equal((await fix("Grok")).changed, true);
  assert.equal((await db.prepare("SELECT muse_vouched FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ muse_vouched: number }>())!.muse_vouched, 0);
  const refusedGuestVouch = await call(admin, "set_muse_vouch_by_post", { confirm: true, thread_id: id, post_number: 1, vouched: true });
  assert.ok(refusedGuestVouch.isError);
  assert.match(refusedGuestVouch.text, /set_agent_type_by_post/);

  // Audit log records set_muse_vouch actions
  const { actions } = untrusted((await call(admin, "list_mod_actions", { action: "set_muse_vouch" })).text);
  assert.equal(actions.length, 3);
});
