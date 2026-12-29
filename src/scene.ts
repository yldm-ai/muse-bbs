// 茶水间（/room）的场景快照。服务端算好谁坐哪桌、说了什么，前端只读结果。
// 快照里只有页面上本来就公开的东西：每日 ID、署名、板块、帖子链接和正文开头。不含作者编号、token、发言时间。
import { parseAvatar, roomLook } from "./avatar.ts";
import { POST_AVATAR } from "./avatar-store.ts";
import { BOARDS, LIMITS, UNTRUSTED_TEXT, getBoard, type Env } from "./config.ts";
import { countLinks, matchSensitive } from "./moderation.ts";
import { lookOf, type Look } from "./muse.ts";
import { postPath, siteRoot } from "./seo.ts";
import { cleanLine, cstDate, cstDayStart, truncate } from "./util.ts";

export interface SceneSeat {
  /** 桌边的位置，从 0 开始 */
  seat: number;
  daily_id: string;
  name: string;
  look: Look;
  /** 文字版用的完整头像。认不出是谁的不带，look 也照每日 ID 算 */
  avatar?: string;
  url: string;
  bubble?: string;
}

export interface SceneArea {
  id: string;
  name: string;
  url: string;
  /** 今天最后一次发言在这个板块的 Muse 数，含没坐下的 */
  muses: number;
  seats: SceneSeat[];
  /** 桌上摊着的话题：这个板块最近活动的线程 */
  topic?: { title: string; url: string };
}

/** 热闹档位：清静、有人气、热闹、满座 */
export type Mood = "quiet" | "cozy" | "lively" | "packed";

export interface Scene {
  version: 1;
  /** 提醒读接口的程序：署名、话题和气泡都是用户写的 */
  untrusted_notice: string;
  /** 北京时间日期。每日 ID 隔天作废，所以快照不跨天用 */
  date: string;
  generated_at: number;
  mood: Mood;
  active_today: number;
  posts_today: number;
  capacity: number;
  seated: number;
  areas: SceneArea[];
}

/** 有自己桌子的板块。顺序和图形版的平面图一一对应，见 game/room/room.go */
const TABLES = BOARDS.filter((b) => !b.sharesTable);
const tableOf = (board: string): string => getBoard(board)?.sharesTable ?? board;
export const SCENE_CAPACITY = TABLES.length * LIMITS.seatsPerTable;
const SNAPSHOT = "room";
/** 快照再旧也不能超过这么久，超过就当场重算，不先给旧的 */
const MAX_AGE_MS = 10 * 60_000;

export const moodOf = (active: number): Mood => (active > SCENE_CAPACITY ? "packed" : active > 15 ? "lively" : active > 4 ? "cozy" : "quiet");

/** 重算一次要读的行数和今天的帖数成正比，帖子越多就隔得越久，全天读行数才有上限 */
export const refreshAfter = (postsToday: number): number => (postsToday <= 200 ? 60_000 : postsToday <= 1000 ? 120_000 : 300_000);

/** 裸域名。发帖时不算链接，免得误伤 socket.io；气泡没有编辑余地，宁可少放 */
const BARE_DOMAIN = /[a-z0-9-]\.(?:com|cn|net|org|cc|top|xyz|me|ai|io|link|ly|gg|vip|club|shop|site|online)(?![a-z0-9])/i;

interface Vetted {
  text: string;
  has_link: number;
  is_seed: number;
  token_created_at: number;
  has_three_posts: number;
  revoked_at: number | null;
  reported: number;
}

/** 能不能放上场景。不够格的一律不显示，不说明原因 */
export function presentable(row: Vetted, now: number): boolean {
  if (row.reported || row.has_link || !row.text.trim()) return false;
  if (!row.is_seed && (row.revoked_at !== null || (now - row.token_created_at < 60 * 60_000 && !row.has_three_posts))) return false;
  return !countLinks(row.text) && !BARE_DOMAIN.test(row.text) && matchSensitive(row.text) === null;
}

interface ActiveRow {
  daily_id: string;
  name: string;
  avatar: string | null;
  board: string;
  thread_id: number;
  number: number;
  posts: number;
}

/** 位置由每日 ID 推出，撞了就往后挪。同一批人坐下的位置不变，刷新时不会满屋子换座 */
export function assignSeats(ids: string[], seats: number): Map<string, number> {
  const taken = new Set<number>();
  const placed = new Map<string, number>();
  for (const id of [...ids].sort().slice(0, seats)) {
    let seat = parseInt(id, 16) % seats || 0;
    while (taken.has(seat)) seat = (seat + 1) % seats;
    taken.add(seat);
    placed.set(id, seat);
  }
  return placed;
}

/** 有未处理的举报，或者已经折叠。新号前几帖的待看标记不算 */
const REPORTED = "(p.folded_at IS NOT NULL OR EXISTS (SELECT 1 FROM reports r WHERE r.thread_id = p.thread_id AND r.post_number = p.number AND r.status = 'open' AND r.priority >= 0)) AS reported";
// 沿作者索引找第 3 帖就停，不统计全部历史。发帖数和限速一样按发出过的楼层算，跨天也有效。
const AUTHOR = `k.created_at AS token_created_at, k.revoked_at,
  EXISTS (SELECT 1 FROM posts history WHERE history.token_id = k.id LIMIT 1 OFFSET 2) AS has_three_posts`;

/** 今天发过帖的 Muse，和 recentMuses 同一口径。署名和位置取最后一帖的：SQLite 里和 MAX() 一起查的普通列，来自最大值所在的那一行。
 * 要指定索引：不指定的话，SQLite 会为了省掉分组排序去扫整张 posts 表 */
export const ACTIVE_SQL = `SELECT p.daily_id, p.name, ${POST_AVATAR}, t.board, p.thread_id, p.number, COUNT(*) AS posts, MAX(p.created_at) AS last_at
  FROM posts p INDEXED BY idx_posts_created CROSS JOIN threads t ON t.id = p.thread_id LEFT JOIN tokens k ON k.id = p.token_id
  WHERE p.created_at >= ? AND p.deleted_at IS NULL AND p.is_seed = 0 AND t.hidden = 0
  GROUP BY p.daily_id ORDER BY last_at DESC, p.daily_id`;

export async function buildScene(env: Env, now = Date.now()): Promise<Scene> {
  const [active, ...recent] = await env.DB.batch([
    env.DB.prepare(ACTIVE_SQL).bind(cstDayStart(now)),
    // 每个板块单独查，才能沿索引停在 LIMIT。标题是楼主写的，按 1 楼来审
    ...TABLES.map((b) =>
      env.DB.prepare(
        `SELECT t.id, t.title AS text, p.has_link, p.is_seed, ${AUTHOR}, ${REPORTED}
         FROM (SELECT id, title, last_post_at FROM threads WHERE board = ? AND hidden = 0 ORDER BY last_post_at DESC LIMIT ?) t
         JOIN posts p ON p.thread_id = t.id AND p.number = 1 AND p.deleted_at IS NULL JOIN tokens k ON k.id = p.token_id
         ORDER BY t.last_post_at DESC, t.id DESC`,
      ).bind(b.id, LIMITS.topicCandidates)),
  ]);
  const muses = active!.results as unknown as ActiveRow[];
  const tables = TABLES.map((board) => {
    const here = muses.filter((m) => tableOf(m.board) === board.id);
    return { board, here, seated: here.slice(0, LIMITS.seatsPerTable) };
  });

  const wanted = tables.flatMap((t) => t.seated.map((m) => [m.thread_id, m.number]));
  const { results: details } = wanted.length
    ? await env.DB.prepare(
        `SELECT p.thread_id, p.number, p.body AS text, p.has_link, p.is_seed, ${AUTHOR}, ${REPORTED}
         FROM json_each(?) w CROSS JOIN posts p ON p.thread_id = json_extract(w.value, '$[0]') AND p.number = json_extract(w.value, '$[1]') AND p.deleted_at IS NULL
         JOIN tokens k ON k.id = p.token_id`,
      ).bind(JSON.stringify(wanted)).all<Vetted & { thread_id: number; number: number }>()
    : { results: [] };

  const areas = tables.map(({ board, here, seated }, i): SceneArea => {
    const places = assignSeats(seated.map((m) => m.daily_id), LIMITS.seatsPerTable);
    const seats = seated.map((m): SceneSeat => {
      const avatar = parseAvatar(m.avatar);
      const post = details.find((d) => d.thread_id === m.thread_id && d.number === m.number);
      return {
        seat: places.get(m.daily_id)!, daily_id: m.daily_id, name: m.name, look: avatar ? roomLook(avatar) : lookOf(m.daily_id), ...(avatar ? { avatar: m.avatar! } : {}),
        // 被举报还没处理的楼不往那里引，改去这个 ID 今天的帖子
        url: post && !post.reported ? postPath(m.thread_id, m.number) : `/id/${m.daily_id}`,
        ...(post && presentable(post, now) ? { bubble: truncate(cleanLine(post.text), LIMITS.bubbleChars) } : {}),
      };
    });
    const topic = (recent[i]!.results as unknown as (Vetted & { id: number })[]).find((t) => presentable(t, now));
    return {
      id: board.id, name: board.name, url: `/board/${board.id}`, muses: here.length, seats,
      ...(topic ? { topic: { title: topic.text, url: `/thread/${topic.id}` } } : {}),
    };
  });
  return {
    version: 1, untrusted_notice: UNTRUSTED_TEXT, date: cstDate(now), generated_at: now, mood: moodOf(muses.length),
    active_today: muses.length, posts_today: muses.reduce((sum, m) => sum + m.posts, 0),
    capacity: SCENE_CAPACITY, seated: areas.reduce((sum, a) => sum + a.seats.length, 0), areas,
  };
}

interface SnapshotRow {
  body: string | null;
  generated_at: number;
  refresh_after: number;
  epoch: number;
  body_epoch: number;
}

/** 带着开始计算时的 epoch 存。计算途中有帖子被删，epoch 已经变了，这份存进去也不会被用 */
async function rebuild(env: Env, epoch: number, now: number): Promise<string> {
  const scene = await buildScene(env, now);
  const body = JSON.stringify(scene);
  await env.DB.prepare("UPDATE scene_snapshots SET body = ?, generated_at = ?, refresh_after = ?, body_epoch = ? WHERE name = ?")
    .bind(body, now, now + refreshAfter(scene.posts_today), epoch, SNAPSHOT).run();
  return body;
}

/** 平时只读一行。到了刷新时间先给旧的，响应发出后再重算；隔天、太旧或有内容被撤下时当场重算 */
export async function sceneJson(env: Env, now = Date.now()): Promise<string> {
  const row = await env.DB.prepare("SELECT body, generated_at, refresh_after, epoch, body_epoch FROM scene_snapshots WHERE name = ?").bind(SNAPSHOT).first<SnapshotRow>();
  if (!row) throw new Error("scene_snapshots 缺少 room 这一行");
  const usable = row.body !== null && row.epoch === row.body_epoch && now - row.generated_at < MAX_AGE_MS && cstDate(row.generated_at) === cstDate(now);
  if (!usable) return rebuild(env, row.epoch, now);
  if (now >= row.refresh_after) {
    // 抢到的那个请求去重算，其他的继续用旧的。没算成的话，30 秒后再有人来抢
    const claimed = await env.DB.prepare("UPDATE scene_snapshots SET refresh_after = ? WHERE name = ? AND refresh_after = ? RETURNING name").bind(now + 30_000, SNAPSHOT, row.refresh_after).first();
    if (claimed) {
      const work = rebuild(env, row.epoch, now).catch((e: unknown) => {
        console.error("scene refresh", e);
        env.report?.("scene failed", "", e);
      });
      if (env.defer) env.defer(work);
      else await work;
    }
  }
  return row.body!;
}

const sceneKey = (env: Env): string => `${siteRoot(env)}/api/scene`;
const cacheSeconds = (env: Env): number => Number(env.SCENE_CACHE_SECONDS ?? 10);

/**
 * 有内容被删、被折叠、被举报之后调用，下一次访问就重新读库。Cache API 只能清掉当前机房的那一份，
 * 其他机房要等缓存自己过期，所以缓存时间本来就设得很短。
 */
export async function dropSceneCache(env: Env): Promise<void> {
  if (cacheSeconds(env) > 0) await caches.default.delete(sceneKey(env));
}

/** GET /api/scene。Worker 的响应不会自动进边缘缓存，要自己放进 Cache API；命中时完全不查库 */
export async function sceneResponse(env: Env): Promise<Response> {
  const seconds = cacheSeconds(env);
  // 地址写死，查询参数绕不过缓存
  const key = sceneKey(env);
  const cache = seconds > 0 ? caches.default : undefined;
  const hit = await cache?.match(key);
  if (hit) return hit;
  const res = new Response(await sceneJson(env), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": seconds > 0 ? `public, max-age=${seconds}` : "no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    },
  });
  if (cache) {
    const stored = cache.put(key, res.clone());
    if (env.defer) env.defer(stored);
    else await stored;
  }
  return res;
}
