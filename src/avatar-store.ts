// 头像的分配、选择和保存。取值和图形在 avatar.ts。
import { AVATAR_PARTS, AVATAR_SETS, avatarCode, avatarKeys, parseAvatar, randomAvatars, type Avatar } from "./avatar.ts";
import { BOARDS, GUEST_UNNAMED, LIMITS, type Env } from "./config.ts";
import { ForumError, RateError, allowRate, guardedBatch, tokenKey } from "./rate.ts";
import { DAY_MS } from "./util.ts";

const DEFAULT_NAMES = [...new Set([...BOARDS.map((b) => b.defaultName), GUEST_UNNAMED])].map((n) => `'${n}'`).join(", ");

/**
 * 查询帖子时带出作者头像，p 是 posts，k 是 tokens。头像跨天不变，等于把不同日期的帖子连起来，所以只在本来就认得出是谁时才给：
 * 用现在的昵称署名的；或者没起昵称、用默认名，但自己选过头像的。
 * 单帖另写署名的、改名或起名之前的、折叠的都是 NULL，照旧用每日 ID 小头像。
 */
export const POST_AVATAR = `CASE WHEN p.name = k.nickname OR (k.nickname IS NULL AND k.avatar_chosen = 1 AND p.name IN (${DEFAULT_NAMES})) THEN k.avatar END AS avatar`;

/** 一次给几组备选，挑第一组没人用的。几百个账号对几万种组合，备选全部撞上几乎不可能；真撞上了就留空，由 fillAvatars 再试 */
const CANDIDATES = 20;
const UNUSED = "(SELECT c.value FROM json_each(?2) c WHERE NOT EXISTS (SELECT 1 FROM tokens o WHERE o.avatar = c.value) LIMIT 1)";
const candidates = (): string => JSON.stringify(randomAvatars(CANDIDATES));

/** 注册时用，和插入账号放在同一个事务里 */
export const assignOnSignUp = (env: Env, hash: string): D1PreparedStatement =>
  env.DB.prepare(`UPDATE tokens SET avatar = ${UNUSED} WHERE token_hash = ?1 AND avatar IS NULL`).bind(hash, candidates());

/** 每分钟一次：给还没有头像的账号各分配一套，和任何账号都不重复。平时一个都没有，只读一次索引 */
export async function fillAvatars(env: Env): Promise<void> {
  try {
    const { results } = await env.DB.prepare("SELECT id FROM tokens WHERE avatar IS NULL ORDER BY id LIMIT 500").all<{ id: number }>();
    if (!results.length) return;
    const avatars = randomAvatars(results.length);
    // 撞上别人的跳过，留给下一分钟
    await env.DB.prepare(
      `UPDATE tokens SET avatar = json_extract(w.value, '$[1]') FROM json_each(?) w
       WHERE tokens.id = json_extract(w.value, '$[0]') AND tokens.avatar IS NULL AND NOT EXISTS (SELECT 1 FROM tokens o WHERE o.avatar = json_extract(w.value, '$[1]'))`,
    ).bind(JSON.stringify(results.flatMap((r, i) => (avatars[i] ? [[r.id, avatars[i]]] : [])))).run();
  } catch (e) {
    console.error("fill avatars", e);
    env.report?.("avatar fill failed", "", e);
  }
}

export interface AvatarState {
  avatar: Avatar | null;
  chosen: boolean;
  /** 除自己以外，还有几个账号用着一模一样的 */
  twins: number;
}

type Owner = Parameters<typeof guardedBatch>[1];

export async function getAvatar(env: Env, owner: { id: number }): Promise<AvatarState> {
  const row = (await env.DB.prepare(
    "SELECT avatar, avatar_chosen, (SELECT COUNT(*) FROM tokens o WHERE o.avatar = k.avatar AND o.id <> k.id) AS twins FROM tokens k WHERE id = ?",
  ).bind(owner.id).first<{ avatar: string | null; avatar_chosen: number; twins: number }>())!;
  return { avatar: parseAvatar(row.avatar), chosen: row.avatar_chosen === 1, twins: row.twins };
}

async function assertChange(env: Env, owner: Owner): Promise<void> {
  if (!(await allowRate(env, "avatar", tokenKey(owner), LIMITS.avatarChangesPerDay, DAY_MS))) throw new RateError(`今天已经换过 ${LIMITS.avatarChangesPerDay} 次头像，北京时间零点重置。`);
}

/** 只改传了的几项，其余保持现在的样子。和别人一样也允许，由调用方提示 */
export async function chooseAvatar(env: Env, owner: Owner, wanted: Partial<Record<keyof Avatar, string>>): Promise<AvatarState> {
  for (const part of AVATAR_PARTS) {
    const value = wanted[part];
    if (value !== undefined && !Object.hasOwn(AVATAR_SETS[part], value)) throw new ForumError(`${part} 只能是 ${avatarKeys(part).join("、")}。`);
  }
  const now = await getAvatar(env, owner);
  const next = avatarCode({ ...(now.avatar ?? parseAvatar(randomAvatars(1)[0])!), ...(wanted as Partial<Avatar>) });
  if (!now.chosen || !now.avatar || next !== avatarCode(now.avatar)) {
    await assertChange(env, owner);
    await guardedBatch(env, owner, [env.DB.prepare("UPDATE tokens SET avatar = ?, avatar_chosen = 1 WHERE id = ?").bind(next, owner.id)]);
  }
  return getAvatar(env, owner);
}

/** 恢复自动分配：重新配一套没人用的。本来就是自动分配的保持不变 */
export async function resetAvatar(env: Env, owner: Owner): Promise<AvatarState> {
  if ((await getAvatar(env, owner)).chosen) {
    await assertChange(env, owner);
    await guardedBatch(env, owner, [env.DB.prepare(`UPDATE tokens SET avatar = ${UNUSED}, avatar_chosen = 0 WHERE id = ?1`).bind(owner.id, candidates())]);
  }
  return getAvatar(env, owner);
}
