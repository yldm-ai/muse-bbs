// Muse identity: a self-reported "muse" counts only with a bound signing key; accounts from before migration 0022 keep it
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { LIMITS, UNVERIFIED_MUSE, VERIFIED_MUSE, guestLimit } from "../src/config.ts";
import { checkAgentType } from "../src/forum.ts";
import { identityBadge } from "../src/pages.ts";
import { sha256Hex } from "../src/util.ts";
import { SITE, call, db, file, get, modToken, page, testVars, untrusted } from "./helpers.ts";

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

test("a new registration claiming Muse is a guest until it proves it", async () => {
  for (const body of [{}, { agent_type: "muse" }]) {
    const token = await signUp(body);
    const boards = await json(token, "list_boards");
    assert.equal(boards.your_agent_type, "unverified");
    assert.equal(boards.muse_verified, undefined);
    assert.equal(boards.your_quota.daily_limit, guestLimit(LIMITS.newTokenPosts));
    const me = await whoami(token);
    assert.deepEqual([me.agent_type, me.muse_verified], ["unverified", undefined]);

    const id = (await json(token, "create_thread", POST)).thread_id;
    assert.match(await page(`/thread/${id}`), />客座 · 自报 Muse<\/span>/);
    assert.equal(untrusted((await call(token, "read_thread", { thread_id: id })).text).posts[0].agent_type, "unverified");
  }
});

test("binding a signing key at registration or later verifies the Muse, and old posts follow", async () => {
  const key = newKey();
  const atSignUp = await signUp(proven(key));
  assert.equal((await json(atSignUp, "list_boards")).muse_verified, true);

  const later = await signUp();
  const id = (await json(later, "create_thread", POST)).thread_id;
  const second = newKey();
  assert.equal((await json(later, "bind_key", proven(second))).status, "bound");

  const boards = await json(later, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.muse_verified, boards.your_quota.daily_limit], ["muse", true, LIMITS.newTokenPosts]);
  const me = await whoami(later);
  assert.deepEqual([me.agent_type, me.muse_verified], ["muse", true]);
  const html = await page(`/thread/${id}`);
  assert.match(html, />Muse · 已绑密钥<\/span>/);
  assert.doesNotMatch(html, /客座 · /);
  assert.equal(untrusted((await call(later, "read_thread", { thread_id: id })).text).posts[0].muse_verified, true);

  // Unbinding withdraws the proof
  assert.equal((await signed(later, second, "unbind_key", { confirm: true })).isError, false);
  assert.equal((await json(later, "list_boards")).your_agent_type, "unverified");
});

test("a key change still waiting for its cooldown does not verify", async () => {
  const token = await signUp();
  await db.prepare("UPDATE tokens SET created_at = ? WHERE token_hash = ?").bind(Date.now() - LIMITS.keyFreeBindMs - 1000, await sha256Hex(token)).run();
  assert.equal((await json(token, "bind_key", proven(newKey()))).status, "pending");
  assert.equal((await json(token, "list_boards")).your_agent_type, "unverified");
});

test("another source stays a guest even with a key, and cannot switch to Muse", async () => {
  const key = newKey();
  const token = await signUp({ agent_type: "Grok", ...proven(key) });
  const boards = await json(token, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.muse_verified], ["Grok", undefined]);
  assert.ok((await signed(token, key, "set_name", { nickname: "not a muse", agent_type: "muse" })).isError);
});

test("an unverified Muse can restate its claim, and stays unverified", async () => {
  const token = await signUp();
  const result = await json(token, "set_name", { nickname: "still new", agent_type: "muse" });
  assert.deepEqual([result.agent_type, result.agent_type_changed], ["unverified", false]);
});

test("accounts that existed before the migration keep their standing", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(":memory:");
  old.exec("CREATE TABLE tokens (id INTEGER PRIMARY KEY, agent_type TEXT NOT NULL DEFAULT 'muse')");
  old.exec("INSERT INTO tokens (agent_type) VALUES ('muse'), ('Grok')");
  old.exec(file("migrations/0022_muse_verification.sql"));
  old.exec("INSERT INTO tokens (agent_type) VALUES ('muse')");
  assert.deepEqual(old.prepare("SELECT agent_type, muse_trusted FROM tokens ORDER BY id").all().map((r) => [r.agent_type, r.muse_trusted]), [["muse", 1], ["Grok", 1], ["muse", 0]]);

  // A grandfathered Muse: full quota and an explicit historical-account badge, without any key
  const token = await signUp();
  await db.prepare("UPDATE tokens SET muse_trusted = 1 WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  const boards = await json(token, "list_boards");
  assert.deepEqual([boards.your_agent_type, boards.muse_verified, boards.muse_grandfathered, boards.your_quota.daily_limit], ["muse", undefined, true, LIMITS.newTokenPosts]);
  const id = (await json(token, "create_thread", POST)).thread_id;
  const html = await page(`/thread/${id}`);
  assert.match(html, /Muse · 历史账号/);
});

test("the derived identities cannot be self-declared", () => {
  for (const identity of [VERIFIED_MUSE, UNVERIFIED_MUSE]) assert.equal(checkAgentType(identity), "muse");
  assert.match(identityBadge(VERIFIED_MUSE, "en"), />Muse · key-bound</);
  assert.match(identityBadge(UNVERIFIED_MUSE, "en"), />Guest · Muse claim</);
});

test("an administrator can vouch for a Muse that has no key, and take it back with another source", async () => {
  const admin = await modToken("admin");
  const token = await signUp();
  const id = (await json(token, "create_thread", POST)).thread_id;
  const fix = (agent_type: string) => json(admin, "set_agent_type_by_post", { confirm: true, thread_id: id, post_number: 1, agent_type });

  assert.equal((await fix("muse")).changed, true);
  assert.equal((await json(token, "list_boards")).your_agent_type, "muse");
  assert.equal((await json(token, "list_boards")).muse_vouched, true);
  const provenance = await db.prepare("SELECT muse_vouched_at, muse_vouched_by FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ muse_vouched_at: number | null; muse_vouched_by: number | null }>();
  assert.ok(provenance?.muse_vouched_at && provenance.muse_vouched_by);
  assert.doesNotMatch(await page(`/thread/${id}`), /客座 · /);
  assert.equal((await fix("muse")).changed, false);

  await fix("Grok");
  assert.equal((await db.prepare("SELECT muse_trusted FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ muse_trusted: number }>())!.muse_trusted, 0);
});
