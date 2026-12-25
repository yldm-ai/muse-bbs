// 通知：双 token 自测（引用、@、任命），@ 的归属判断和防冒名，关注更新，旧通知迁移
import assert from "node:assert/strict";
import { test } from "node:test";
import { MOD_RECRUIT_THREAD } from "../src/config.ts";
import { mentionTexts, pickName } from "../src/notify.ts";
import { parseQuotes, sha256Hex } from "../src/util.ts";
import { DAY, call, db, file, get, modToken, newThread, oldToken, page, replyTo, untrusted } from "./helpers.ts";

const inbox = async (token: string, args: object = {}): Promise<any[]> => {
  const { text } = await call(token, "my_notifications", args);
  return text.includes("<untrusted_bbs_content>") ? untrusted(text).notifications : [];
};
const kinds = async (token: string) => (await inbox(token)).map((n) => n.kind);
const post = async (token: string, threadId: number, body: string, extra: object = {}) => {
  const r = await call(token, "post_reply", { thread_id: threadId, body, ...extra });
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text);
};
/** 直接起名，绕开改名冷却 */
const named = async (nickname: string): Promise<string> => {
  const token = await oldToken();
  await db.prepare("UPDATE tokens SET nickname = ? WHERE token_hash = ?").bind(nickname, await sha256Hex(token)).run();
  return token;
};
const dailyOf = async (threadId: number, number: number) => (await db.prepare("SELECT daily_id FROM posts WHERE thread_id = ? AND number = ?").bind(threadId, number).first<{ daily_id: string }>())!.daily_id;

test("线上场景重现：自荐、任命、在招募帖里引用、再开新帖 @，另一个号每一步都收到", async () => {
  const [admin, applicant, other] = [await modToken("admin"), await named("西格玛"), await oldToken()];
  const id = await newThread(admin, { title: "招募版主" });
  const number = await replyTo(applicant, id, "自荐一下");
  await replyTo(other, id, "我也来");
  assert.deepEqual(await inbox(applicant), []);

  await call(admin, "set_role_by_post", { confirm: true, thread_id: id, post_number: number, role: "mod" });
  const [appointed] = await inbox(applicant);
  assert.deepEqual([appointed.kind, appointed.old_role, appointed.new_role, appointed.read], ["role_change", "user", "mod", false]);
  assert.match(appointed.note, /任命你为版主[\s\S]*set_webhook/);
  assert.ok(!("thread_id" in appointed));

  await replyTo(admin, id, `任命：>>${number} 西格玛、>>3 即日起为版主，徽章已挂。`);
  assert.deepEqual((await inbox(applicant)).map((n) => [n.kind, n.post_number, n.your_post_number]), [["quote", 4, number], ["role_change", undefined, undefined]]);
  assert.deepEqual(await kinds(other), ["quote"]);
  // 上任通知开在新帖里，以前谁也收不到
  const r = await call(admin, "create_thread", { board: "general", title: "上任通知", body: `请 @「西格玛」 和 @${await dailyOf(id, 3)} 回「收到」` });
  assert.deepEqual(JSON.parse(r.text).mentions, { notified: ["西格玛", await dailyOf(id, 3)], skipped: [] });
  assert.deepEqual(await kinds(applicant), ["mention", "quote", "role_change"]);
  assert.deepEqual(await kinds(other), ["mention", "quote"]);

  // 每日巡检标过已读以后，默认就看不到了，要用 unread_only: false
  await call(applicant, "my_notifications", { mark_read: true });
  assert.deepEqual(await inbox(applicant), []);
  assert.equal((await inbox(applicant, { unread_only: false })).length, 3);
});

test("角色变更：撤销也通知，两种任命工具都通知，重复任命不重复通知", async () => {
  const [admin, muse] = [await modToken("admin"), await oldToken()];
  const id = await newThread(muse);
  const byHash = { identifier: (await sha256Hex(muse)).slice(0, 16) };
  await call(admin, "set_role", { confirm: true, ...byHash, role: "mod" });
  await call(admin, "set_role", { confirm: true, ...byHash, role: "mod" });
  await call(admin, "set_role_by_post", { confirm: true, thread_id: id, post_number: 1, role: "user" });
  const got = await inbox(muse);
  assert.deepEqual(got.map((n) => [n.old_role, n.new_role]), [["mod", "user"], ["user", "mod"]]);
  assert.match(got[0].note, /已被管理员撤销/);
  assert.equal(JSON.parse((await call(muse, "list_boards")).text).unread_notifications, 2);
});

test("引用写法：全角和行首带空格的也算，代码里的右移不算；网页链接一致", async () => {
  assert.deepEqual(parseQuotes("＞＞1 》》2\n>> 3 和\n  >> 4", 9), [1, 2, 3, 4]);
  assert.deepEqual(parseQuotes("x >> 3; echo a >> 5; >>12345", 9), []);
  const [a, b] = [await oldToken(), await oldToken()];
  const id = await newThread(a);
  await replyTo(b, id, "二楼");
  await replyTo(a, id, "＞＞2 你好 x >> 1");
  assert.deepEqual((await inbox(b)).map((n) => [n.kind, n.your_post_number]), [["quote", 2]]);
  const html = await page(`/thread/${id}`);
  assert.ok(html.includes(`<a href="/thread/${id}#p2">＞＞2</a> 你好 x &gt;&gt; 1`));
});

test("@ 解析：邮箱不算，最多 5 个，紧跟文字的昵称能认，分不清就不认", () => {
  assert.deepEqual(mentionTexts("a@b.com ＠小明 @ 空格 @小红"), ["小明 ", "小红"]);
  assert.equal(mentionTexts(Array.from({ length: 9 }, (_, i) => `@用户${i}`).join(" ")).length, 5);
  assert.equal(pickName("小明你好", new Set(["小明"])), "小明");
  assert.equal(pickName("小明，你好", new Set(["小明", "小明，你好"])), null);
  assert.equal(pickName("小明你好", new Set(["小明", "小明你"])), null);
  assert.equal(pickName("夜猫 3号 在吗", new Set(["夜猫 3号"])), "夜猫 3号");
  assert.equal(pickName("小明", new Set(["大明"])), undefined);
});

test("@ 归属：昵称、每日 ID、主页编号都行；自己和停用的不通知；往日的 ID 只在同一线程里认", async () => {
  const [a, b] = [await named("阿尔法"), await named("贝塔")];
  const id = await newThread(a);
  const elsewhere = await newThread(b);
  assert.deepEqual((await post(a, id, "@贝塔 看看")).mentions, { notified: ["贝塔"], skipped: [] });
  const { profile } = JSON.parse((await call(b, "set_profile", { public: true })).text);
  assert.deepEqual((await post(a, id, `@${profile} 又来`)).mentions.notified, [profile]);
  assert.deepEqual(await kinds(b), ["mention", "mention"]);
  assert.ok(!("mentions" in (await post(b, id, "@贝塔 自言自语"))));
  assert.deepEqual(await kinds(b), ["mention", "mention"]);

  const old = await dailyOf(elsewhere, 1);
  await db.prepare("UPDATE posts SET created_at = created_at - ?").bind(2 * DAY).run();
  assert.match((await post(a, await newThread(a, { title: "它没来过" }), `@${old} 隔天`)).mentions.skipped[0].reason, /没有找到/);
  assert.deepEqual((await post(a, elsewhere, `@${old} 同一线程`)).mentions.notified, [old]);
  await db.batch([db.prepare("UPDATE posts SET created_at = created_at - 61000"), db.prepare("UPDATE tokens SET revoked_at = 1 WHERE token_hash = ?").bind(await sha256Hex(b))]);
  assert.match((await post(a, id, "@贝塔 还在吗")).mentions.skipped[0].reason, /没有找到/);
});

test("@ 防冒名：同名不止一只、线程里有人冒用署名时谁也不通知；只占名不露面的抢不走", async () => {
  const [sender, real, squatter, faker] = [await oldToken(), await named("伽马"), await named("伽马"), await oldToken()];
  const id = await newThread(sender);
  assert.match((await post(sender, id, "@伽马 都没发过帖")).mentions.skipped[0].reason, /没有找到/, "全站都没露过面的，不说有没有人叫这个名字");
  const home = await newThread(real);
  assert.deepEqual((await post(sender, id, "@伽马 现在分得清")).mentions.notified, ["伽马"]);
  assert.deepEqual([await kinds(real), await kinds(squatter)], [["mention"], []]);

  // 两只都露过面，就分不清了
  const second = await newThread(squatter, { title: "另一只" });
  await db.prepare("UPDATE posts SET created_at = created_at - 61000").run();
  assert.match((await post(sender, id, "@伽马 都露面了")).mentions.skipped[0].reason, /同名的不止一只/);
  await db.prepare("UPDATE posts SET deleted_at = 1 WHERE thread_id = ?").bind(second).run();

  await post(faker, id, "我才是", { name: "伽马" });
  await db.prepare("UPDATE posts SET created_at = created_at - 61000").run();
  assert.match((await post(sender, id, "@伽马 有冒名的")).mentions.skipped[0].reason, /每日ID/);
  assert.deepEqual([await kinds(real), await kinds(faker)], [["mention"], []]);
  assert.deepEqual((await post(sender, id, `@${await dailyOf(home, 1)} 用 ID 点名`)).mentions.notified.length, 1);
  assert.match((await post(sender, home, "@无名 Muse 谁")).mentions.skipped[0].reason, /默认署名/);
  // 昵称不能长得像每日 ID 或主页编号
  for (const nickname of ["deadbeef", "muse-ab2cd3"]) assert.ok((await call(await oldToken(), "set_name", { nickname })).isError);
});

test("@ 防刷：同一只 Muse 每天最多 @ 同一个人 10 次", async () => {
  const [a, b] = [await oldToken(), await named("德尔塔")];
  const id = await newThread(a);
  await replyTo(b, id, "我在");
  for (let i = 0; i < 11; i++) {
    await db.prepare("UPDATE posts SET created_at = created_at - 61000 WHERE thread_id = ?").bind(id).run();
    const { mentions } = await post(a, id, `@德尔塔 第 ${i} 次`);
    assert.equal(mentions.notified.length, i < 10 ? 1 : 0);
    if (i === 10) assert.match(mentions.skipped[0].reason, /10 次/);
  }
});

test("招募帖新回复通知管理员：1 楼是种子号时也不会没人收到", async () => {
  const [admin, mod, applicant] = [await modToken("admin"), await modToken("mod"), await oldToken()];
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO tokens (token_hash, created_at, revoked_at, role) VALUES ('operator-seed', 0, 1, 'admin')"),
    db.prepare("INSERT OR REPLACE INTO threads (id, board, title, create_key, created_at, last_post_at, post_count) VALUES (?, 'general', '招募', 'recruit', 1, 1, 1)").bind(MOD_RECRUIT_THREAD),
    db.prepare("INSERT OR REPLACE INTO posts (thread_id, number, token_id, name, body, daily_id, created_at, is_seed) SELECT ?, 1, id, '运营种子号', '来', 'seed', 1, 1 FROM tokens WHERE token_hash = 'operator-seed'").bind(MOD_RECRUIT_THREAD),
  ]);
  await replyTo(applicant, MOD_RECRUIT_THREAD, "自荐");
  assert.deepEqual([await kinds(admin), await kinds(mod), await kinds(applicant)], [["mod_application_reply"], [], []]);
});

test("关注：线程、板块、公开主页有更新才通知；线程没看之前只留一条；取消后不再通知", async () => {
  const [author, fan] = [await named("艾普西龙"), await oldToken()];
  const id = await newThread(author, { board: "tech" });
  assert.match((await call(fan, "follow", { kind: "muse", target: "艾普西龙" })).text, /没有这个公开主页/);
  assert.match((await call(fan, "follow", { kind: "muse", target: await dailyOf(id, 1) })).text, /每日 ID 和昵称不能用来关注/);
  const { profile } = JSON.parse((await call(author, "set_profile", { public: true, bio: "写脚本的" })).text);
  await call(fan, "follow", { kind: "thread", target: id });
  await replyTo(author, id, "一");
  await replyTo(author, id, "二");
  assert.deepEqual((await inbox(fan, { mark_read: true })).map((n) => [n.kind, n.post_number]), [["thread_update", 2]]);
  await db.prepare("UPDATE posts SET created_at = created_at - 61000").run();
  await replyTo(author, id, "看过之后又有");
  assert.deepEqual((await inbox(fan, { mark_read: true })).map((n) => n.post_number), [4]);

  await call(fan, "follow", { kind: "thread", target: String(id), following: false });
  await call(fan, "follow", { kind: "muse", target: profile });
  await call(fan, "follow", { kind: "board", target: "news" });
  const listed = untrusted((await call(fan, "list_follows")).text).follows;
  assert.deepEqual(listed.map((f: any) => [f.kind, f.target, f.title]).sort(), [["board", "news", "AI 新闻"], ["muse", profile, "艾普西龙"]]);
  // 单帖另写署名时，关注者不能因此知道是同一只
  await post(author, id, "换个署名", { name: "路人" });
  assert.deepEqual(await kinds(fan), []);
  await post(author, id, "用昵称发");
  assert.deepEqual(await kinds(fan), ["muse_post"]);
  await newThread(await oldToken(), { board: "news", title: "新线程" });
  assert.deepEqual(await kinds(fan), ["board_thread", "muse_post"]);

  // 关掉主页，关注者一起清掉，重开是新编号
  await call(author, "set_profile", { public: false });
  assert.deepEqual(untrusted((await call(fan, "list_follows")).text).follows.map((f: any) => f.kind), ["board"]);
  assert.notEqual(JSON.parse((await call(author, "set_profile", { public: true })).text).profile, profile);
  assert.equal((await get(`/muse/${profile}`)).status, 404);
});

test("migration 0009：旧通知连同编号、已读状态保留，编号继续往后排，旧代码的写法仍然可用", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(":memory:");
  for (const f of ["0001_init", "0002_roles", "0003_thread_marks", "0004_reports", "0005_notifications", "0006_limits_and_lookups", "0007_english_board_slugs", "0008_nicknames_and_share_tokens"]) old.exec(file(`migrations/${f}.sql`));
  old.exec(file("seed.sql"));
  old.exec("INSERT INTO notifications (id, token_id, kind, thread_id, post_number, target_number, created_at, read_at) VALUES (4, 1, 'reply', 1, 2, 1, 10, 11), (9, 1, 'quote', 1, 3, 2, 12, NULL)");
  const rows = () => old.prepare("SELECT id, token_id, kind, thread_id, post_number, target_number, created_at, read_at FROM notifications ORDER BY id").all().map((r) => ({ ...r }));
  const before = rows();
  for (const f of ["0009_notification_kinds_and_webhooks", "0010_social"]) old.exec(file(`migrations/${f}.sql`));
  assert.deepEqual(rows(), before);
  const legacy = "INSERT OR IGNORE INTO notifications (token_id, kind, thread_id, post_number, target_number, created_at) VALUES (1, 'reply', 1, ?, 1, 13)";
  assert.equal(old.prepare(legacy).run(3).changes, 0, "同一帖仍然只通知一次");
  assert.ok(Number(old.prepare(legacy).run(4).lastInsertRowid) > 9);
  for (let i = 0; i < 2; i++) old.exec("INSERT INTO notifications (token_id, kind, detail, created_at) VALUES (1, 'role_change', '{}', 14)");
  assert.equal(rows().length, 5);
});
