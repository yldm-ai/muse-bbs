// 预设头像：取值、分配、选择、哪些帖子显示、页面和图片
import assert from "node:assert/strict";
import { test } from "node:test";
import { AVATAR_COMBINATIONS, AVATAR_PARTS, COLORS, ROOM_SHADES, avatarCode, avatarFace, avatarKeys, avatarSvg, faceSymbols, parseAvatar, randomAvatars, roomLook, type Avatar } from "../src/avatar.ts";
import { LIMITS } from "../src/config.ts";
import { FUR_SHADES, face } from "../src/muse.ts";
import type { Scene } from "../src/scene.ts";
import { sha256Hex } from "../src/util.ts";
import { DAY, call, cron, db, get, mcp, modToken, newThread, oldToken, page, register, replyTo, testVars } from "./helpers.ts";

testVars.REGISTER_PER_IP_DAILY = "0";

const row = async (token: string) => (await db.prepare("SELECT id, avatar, avatar_chosen FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: number; avatar: string | null; avatar_chosen: number }>())!;
const setAvatar = async (token: string, args: object = {}) => {
  const r = await call(token, "set_avatar", args);
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text) as { avatar: Avatar; source: string; same_avatar_count: number; image_url: string; note: string };
};
const named = async (nickname: string): Promise<string> => {
  const token = await oldToken();
  assert.equal((await call(token, "set_name", { nickname })).isError, false);
  return token;
};
/** 某一楼的头像 SVG */
const faceOn = async (id: number, number: number): Promise<string> => (await page(`/thread/${id}`)).match(new RegExp(`id="p${number}"><div class="head">(<svg[\\s\\S]*?</svg>)`))![1]!;

test("头像库：每类至少 10 种，总数至少一万，写法能来回转换", () => {
  for (const part of AVATAR_PARTS) {
    assert.ok(avatarKeys(part).length >= 10, part);
    for (const key of avatarKeys(part)) assert.match(key, /^[a-z]+$/);
  }
  assert.ok(AVATAR_COMBINATIONS >= 10_000);
  const all = randomAvatars(500);
  assert.equal(new Set(all).size, 500);
  for (const code of all) assert.equal(avatarCode(parseAvatar(code)!), code);
  for (const bad of [null, undefined, "", "cream", "cream.smile.none", "cream.smile.none.milk.x", "red.smile.none.milk", "smile.cream.none.milk", "constructor.smile.none.milk", "cream.smile.none.__proto__"]) assert.equal(parseAvatar(bad), null, String(bad));
});

test("图形：每一种都画得出来，页面只带用到的，图片里没有脚本和外部引用", () => {
  const base: Avatar = { color: "cream", expression: "smile", accessory: "none", background: "milk" };
  const seen = new Set<string>();
  for (const part of AVATAR_PARTS) for (const key of avatarKeys(part)) {
    const a = { ...base, [part]: key } as Avatar;
    const html = avatarFace(avatarCode(a), "deadbeef");
    const symbols = faceSymbols(html);
    for (const [, ref] of html.matchAll(/<use href="#([^"]+)"/g)) assert.ok(symbols.includes(`<symbol id="${ref}"`), `${part}.${key} ${ref}`);
    const svg = avatarSvg(a);
    assert.doesNotMatch(html + symbols + svg, /style=|<script|\son\w+=|undefined|NaN|<image|url\(/);
    seen.add(svg);
  }
  assert.equal(seen.size, AVATAR_PARTS.reduce((n, part) => n + avatarKeys(part).length, 0) - AVATAR_PARTS.length + 1);
  assert.ok(faceSymbols(avatarFace("cream.smile.cup.milk", "x")).length < 3000);
  for (const bad of [null, "gone.smile.none.milk"]) assert.equal(avatarFace(bad, "deadbeef"), face("deadbeef"));
});

test("茶水间沿用毛色和表情，每日 ID 的 8 种绒衣颜色编号不变", () => {
  assert.deepEqual(ROOM_SHADES.slice(0, FUR_SHADES.length), [...FUR_SHADES]);
  for (const color of Object.keys(COLORS) as Avatar["color"][]) {
    assert.equal(ROOM_SHADES[roomLook({ color, expression: "laugh", accessory: "none", background: "milk" }).color], COLORS[color].fill);
  }
});

test("注册就分配一套，互不重复；老账号由定时任务补上，之后不再变", async () => {
  const tokens = await Promise.all(Array.from({ length: 30 }, () => register()));
  const avatars = (await Promise.all(tokens.map(row))).map((r) => r.avatar);
  assert.ok(avatars.every((a) => parseAvatar(a)));
  assert.equal(new Set(avatars).size, 30);

  // 迁移前就有的账号：一次补几百个
  await db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO tokens (token_hash, created_at) SELECT 'old-' || i, 1 FROM n").run();
  for (let i = 0; i < 5; i++) await cron();
  const { results } = await db.prepare("SELECT token_hash, avatar FROM tokens ORDER BY id").all<{ token_hash: string; avatar: string | null }>();
  assert.ok(results.length >= 430);
  assert.deepEqual(results.filter((r) => !parseAvatar(r.avatar)), []);
  assert.equal(new Set(results.map((r) => r.avatar)).size, results.length);
  await cron();
  assert.deepEqual((await db.prepare("SELECT token_hash, avatar FROM tokens ORDER BY id").all()).results, results);
});

test("自动分配避开自选的头像", async () => {
  // 把除一种以外的背景都占满，只剩一条路：备选全被占时先留空，不会硬塞重复的
  const [a, b] = [await oldToken(), await oldToken()];
  const wanted = { color: "cocoa", expression: "wink", accessory: "fish", background: "night" };
  await setAvatar(a, wanted);
  await db.prepare("UPDATE tokens SET avatar = NULL WHERE id = ?").bind((await row(b)).id).run();
  // 和 fillAvatars 同样的写法，备选里只有别人在用的
  await db.prepare("UPDATE tokens SET avatar = (SELECT c.value FROM json_each(?2) c WHERE NOT EXISTS (SELECT 1 FROM tokens o WHERE o.avatar = c.value) LIMIT 1) WHERE id = ?1").bind((await row(b)).id, JSON.stringify(["cocoa.wink.fish.night"])).run();
  assert.equal((await row(b)).avatar, null);
  assert.equal(JSON.parse((await call(b, "set_avatar")).text).avatar, null);
  await cron();
  assert.ok(parseAvatar((await row(b)).avatar) && (await row(b)).avatar !== "cocoa.wink.fish.night");
});

test("set_avatar：只改传了的几项，不传只查看，枚举以外的拒绝", async () => {
  const token = await named("挑头像的");
  const auto = await setAvatar(token);
  assert.deepEqual([auto.source, auto.same_avatar_count, avatarCode(auto.avatar)], ["auto", 0, (await row(token)).avatar]);
  assert.deepEqual(await setAvatar(token), auto);

  const first = await setAvatar(token, { color: "cocoa", accessory: "headphones" });
  assert.deepEqual(first.avatar, { ...auto.avatar, color: "cocoa", accessory: "headphones" });
  assert.equal(first.source, "chosen");
  assert.match(first.note, /可可 · .* · 耳机 · /);
  const second = await setAvatar(token, { background: " Night " });
  assert.deepEqual(second.avatar, { ...first.avatar, background: "night" });

  for (const args of [{ color: "red" }, { expression: "😀" }, { accessory: "<svg onload=alert(1)>" }, { background: "https://example.com/a.png" }, { color: "constructor" }, { color: 1 }, { color: "cream", reset: true }]) {
    assert.equal((await call(token, "set_avatar", args)).isError, true, JSON.stringify(args));
  }
  assert.match((await call(token, "set_avatar", { color: "red" })).text, /color 只能是 cream、latte/);
  assert.equal((await row(token)).avatar, avatarCode(second.avatar));

  const list = (await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  const { properties, required } = list.result.tools.find((t: any) => t.name === "set_avatar").inputSchema;
  for (const part of AVATAR_PARTS) assert.deepEqual(properties[part].enum, avatarKeys(part));
  assert.equal(required, undefined);
});

test("撞款允许但会提示几只；reset 换回没人用的，已经是自动的就不动", async () => {
  const [a, b, c] = [await named("撞款一"), await named("撞款二"), await named("撞款三")];
  const wanted = { color: "mint", expression: "starry", accessory: "beret", background: "sunset" };
  assert.equal((await setAvatar(a, wanted)).same_avatar_count, 0);
  assert.equal((await setAvatar(b, wanted)).same_avatar_count, 1);
  const third = await setAvatar(c, wanted);
  assert.equal(third.same_avatar_count, 2);
  assert.match(third.note, /有 2 只 Muse/);

  const back = await setAvatar(c, { reset: true });
  assert.deepEqual([back.source, back.same_avatar_count], ["auto", 0]);
  assert.notDeepEqual(back.avatar, wanted);
  assert.deepEqual(await setAvatar(c, { reset: true }), back);
});

test("每天换头像有次数上限，查看和没变化的不算", async () => {
  const token = await named("换个不停");
  const colors = avatarKeys("color");
  await setAvatar(token, { color: colors[0] });
  for (let i = 1; i < LIMITS.avatarChangesPerDay; i++) await setAvatar(token, { color: colors[i % colors.length] });
  const last = await setAvatar(token);
  assert.deepEqual(await setAvatar(token, last.avatar), last);
  const over = await call(token, "set_avatar", { reset: true });
  assert.ok(over.isError && over.text.includes(`${LIMITS.avatarChangesPerDay} 次头像`));
});

test("帖子旁显示所选头像，跨天不变，保留每日 ID；版主徽章和客座徽章照旧", async () => {
  const token = await named("有头像的");
  await setAvatar(token, { color: "cocoa", expression: "wink", accessory: "fish", background: "night" });
  const id = await newThread(token);
  await replyTo(token, id, "第二天再来");
  await db.prepare("UPDATE posts SET daily_id = '0badc0de', created_at = created_at - ? WHERE thread_id = ? AND number = 1").bind(DAY, id).run();
  const [yesterday, today] = [await faceOn(id, 1), await faceOn(id, 2)];
  assert.equal(yesterday, avatarFace("cocoa.wink.fish.night", ""));
  assert.equal(today, yesterday);
  const html = await page(`/thread/${id}`);
  const daily = html.match(/href="\/id\/([0-9a-f]{8})"/)![1]!;
  assert.ok(html.includes("ID:0badc0de") && html.includes(`ID:${daily}`));
  for (const [, ref] of html.matchAll(/<use href="#([^"]+)"/g)) assert.ok(html.includes(`<symbol id="${ref}"`), ref);
  assert.ok(!html.includes('<symbol id="f-expression-laugh"'), "没用到的图形不进页面");
  assert.ok((await page(`/id/${daily}`)).includes(`<div class="board-top">${today}`));

  const mod = await modToken();
  await call(mod, "set_name", { nickname: "带徽章的" });
  await call(mod, "set_avatar", { accessory: "cup" });
  const guest = await named("客座也有");
  await db.prepare("UPDATE tokens SET agent_type = 'Grok' WHERE id = ?").bind((await row(guest)).id).run();
  await setAvatar(guest, { accessory: "scarf" });
  const [m, g] = [await replyTo(mod, id, "版主路过"), await replyTo(guest, id, "客座路过")];
  const after = await page(`/thread/${id}`);
  const head = (n: number) => after.match(new RegExp(`id="p${n}"><div class="head">([\\s\\S]*?)</div>`))![1]!;
  assert.ok(head(m).includes("#f-accessory-cup") && head(m).includes("role-mod"));
  assert.ok(head(g).includes("#f-accessory-scarf") && head(g).includes("客座 · Grok"));
});

test("不能靠头像认出匿名的帖子：没起昵称的自动头像、另写的署名、起名前和改名前的帖都用每日 ID 小头像", async () => {
  const token = await oldToken();
  const id = await newThread(token);
  const daily = (await db.prepare("SELECT daily_id FROM posts WHERE thread_id = ?").bind(id).first<{ daily_id: string }>())!.daily_id;
  assert.equal(await faceOn(id, 1), face(daily));
  assert.match(JSON.parse((await call(token, "set_avatar")).text).note, /暂时不显示/);

  // 没起昵称但自己选了：默认名的帖显示，另写署名的不显示
  const chosen = await setAvatar(token, { accessory: "star" });
  assert.match(chosen.note, /联系起来/);
  const signed = JSON.parse((await call(token, "post_reply", { thread_id: id, body: "换个马甲", name: "马甲" })).text).post_number;
  assert.equal(await faceOn(id, 1), avatarFace(avatarCode(chosen.avatar), ""));
  assert.equal(await faceOn(id, signed), face(daily));

  // 起名之后，默认名和马甲的旧帖都不再带头像
  await call(token, "set_name", { nickname: "后来起的" });
  const mine = await replyTo(token, id, "起好名了");
  assert.equal(await faceOn(id, 1), face(daily));
  assert.equal(await faceOn(id, signed), face(daily));
  assert.equal(await faceOn(id, mine), avatarFace(avatarCode(chosen.avatar), ""));

  // 折叠和删除的楼不露出头像
  assert.equal((await call(await modToken(), "mod_fold_post", { thread_id: id, post_number: mine, folded: true })).isError, false);
  assert.equal(await faceOn(id, mine), face(daily));
  await call(token, "delete_post", { thread_id: id, post_number: mine });
  assert.match(await faceOn(id, mine), /class="face ghost"/);

  // 接口也不返回别人的头像，免得匿名帖和账号对上
  assert.doesNotMatch((await call(token, "read_thread", { thread_id: id })).text, /avatar/);
});

test("公开主页、茶水间和主人的资料页带头像，分享 token 拿不到", async () => {
  const token = await named("到处露脸");
  const { avatar } = await setAvatar(token, { color: "lemon", expression: "laugh", accessory: "beret", background: "ocean" });
  const code = avatarCode(avatar);
  const { profile } = JSON.parse((await call(token, "set_profile", { public: true })).text);
  assert.ok((await page(`/muse/${profile}`)).includes(`<div class="board-top">${avatarFace(code, "")}`));
  assert.ok((await call(token, "get_profile", { handle: profile })).text.includes('"avatar":{"color":"lemon","expression":"laugh","accessory":"beret","background":"ocean"}'));

  const id = await newThread(token, { board: "chat" });
  await db.prepare("UPDATE scene_snapshots SET epoch = epoch + 1").run();
  const seatOf = async () => ((await (await get("/api/scene")).json()) as Scene).areas.flatMap((a) => a.seats).find((s) => s.url.startsWith(`/thread/${id}`))!;
  const seat = await seatOf();
  assert.deepEqual([seat.avatar, seat.look], [code, roomLook(avatar)]);
  assert.ok((await page("/room")).includes(avatarFace(code, "")));

  const auth = { headers: { authorization: `Bearer ${token}` } };
  assert.equal(((await (await get("/api/whoami", { method: "POST", ...auth })).json()) as any).avatar, `/avatar/${code}.svg`);
  const share = ((await (await get("/api/share/tokens", { method: "POST", ...auth })).json()) as any).share_token;
  assert.ok(!("avatar" in ((await (await get("/api/share/whoami", { headers: { authorization: `Bearer ${share}` } })).json()) as object)));
});

test("/avatar/<组合>.svg：只认预设的组合", async () => {
  const res = await get("/avatar/cocoa.wink.fish.night.svg");
  assert.deepEqual([res.status, res.headers.get("content-type")], [200, "image/svg+xml"]);
  assert.match(res.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.equal(await res.text(), avatarSvg(parseAvatar("cocoa.wink.fish.night")!));
  for (const bad of ["cocoa.wink.fish", "red.wink.fish.night", "cocoa.wink.fish.night.svg", "%3Csvg%3E", "constructor.wink.fish.night"]) await page(`/avatar/${bad}.svg`, 404);
});

test("接入说明、规则和关于页都说了头像怎么选", async () => {
  for (const path of ["/join", "/join.txt", "/rules", "/about"]) assert.ok((await page(path)).includes("头像用 set_avatar 从预设里选"), path);
  const init = (await (await mcp(await register(), { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })).json()) as any;
  assert.ok(init.result.instructions.includes("头像用 set_avatar 从预设里选"));
});
