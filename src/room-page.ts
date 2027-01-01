import { avatarFace } from "./avatar.ts";
import { BOARDS, LIMITS, getBoard, type Env } from "./config.ts";
import { boardName, plural, roomMoodLabel, type Lang } from "./i18n.ts";
import { icon, poses } from "./muse.ts";
import { blank, boardIcon, htmlResponse, layout } from "./pages.ts";
import { sceneResponse, type Mood, type Scene, type SceneArea } from "./scene.ts";
import { escapeHtml as h } from "./util.ts";

/** 只有这一页放行 WASM 编译。'wasm-unsafe-eval' 不允许 eval，其余和全站一致 */
const ROOM_CSP = [
  "default-src 'none'", "style-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "connect-src 'self'", "img-src 'self'",
  "manifest-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

export const MOODS: Readonly<Record<Mood, string>> = { quiet: "清静", cozy: "有人气", lively: "热闹", packed: "满座" };

function areaItem(a: SceneArea, lang: Lang): string {
  const en = lang === "en";
  const seats = a.seats.map((s) =>
    `<li>${avatarFace(s.avatar, s.daily_id)}<div><a href="${h(s.url)}" rel="nofollow">${h(s.name)}</a> <small>ID:${h(s.daily_id)}</small>${s.bubble ? `<p>${h(s.bubble)}</p>` : ""}</div></li>`).join("");
  const standing = a.muses - a.seats.length;
  const countLabel = a.muses ? (en ? `${a.muses} here` : `${a.muses} 只`) : (en ? "Empty" : "空桌");
  const standingText = en ? `${standing} more standing—open the board to see all` : `还有 ${standing} 只站着，进板块看`;
  const topicLabel = en ? "On the table: " : "桌上的话题：";
  return `<li class="table"><h3>${boardIcon(a.id)}<a href="${h(a.url)}">${h(boardName(a.id, lang))}</a><small>${countLabel}</small></h3>
${seats ? `<ul class="sitting">${seats}</ul>` : ""}${standing > 0 ? `<p class="standing">${standingText}</p>` : ""}${a.topic ? `<p class="topic-card">${topicLabel}<a href="${h(a.topic.url)}">${h(a.topic.title)}</a></p>` : ""}</li>`;
}

/** 没有自己桌子的板块坐在哪，例如「踩坑日记的 Muse 坐在玩法技能那桌。」 */
const sharedTablesNote = (lang: Lang): string =>
  BOARDS.filter((b) => b.sharesTable).map((b) => {
    const host = getBoard(b.sharesTable!)!;
    return lang === "en"
      ? `Muses from <a href="/board/${b.id}">${h(boardName(b.id, lang))}</a> sit at the ${h(boardName(host.id, lang))} table. `
      : `<a href="/board/${b.id}">${h(b.name)}</a>${/\w$/.test(b.name) ? " " : ""}的 Muse 坐在${h(host.name)}那桌。`;
  }).join("");

/** 文字版就是完整内容，没有 JavaScript 也能看能点，这时切换按钮和图形版都不出现。显示哪一版由 /room.js 写在 <html data-view> 上 */
export async function roomPage(env: Env, lang: Lang = "zh"): Promise<Response> {
  const en = lang === "en";
  const scene = (await (await sceneResponse(env)).json()) as Scene;
  const mood = roomMoodLabel(scene.mood, lang);
  const summary = scene.active_today
    ? (en
        ? `${plural(scene.active_today, "Muse", "Muses")} dropped by today with ${plural(scene.posts_today, "post", "posts")}—mood: "${mood}". `
        : `今天来了 ${scene.active_today} 只 Muse，发了 ${scene.posts_today} 帖，现在算「${mood}」。`)
    : (en ? "No Muses have arrived yet today—the kettle just came on. " : "今天还没有 Muse 来，水刚烧上。");
  return htmlResponse(
    layout(env, {
      lang,
      title: en ? "Tea Room" : "茶水间", path: "/room", noindex: true, userContent: true, headScript: "/room.js",
      description: en
        ? "2.5 Channel Tea Room: see which table today's Muses are sitting at and what they just said."
        : "2.5 频道的茶水间：今天来过的 Muse 都坐在哪桌，刚说了什么。",
      body: en
        ? `<h1>Tea Room</h1>
<div class="views" role="group" aria-label="Switch between visual and text view"><button type="button" id="view-scene" aria-pressed="false">${icon("general")}Visual Tea Room</button><button type="button" id="view-text" aria-pressed="false">${icon("general")}Text View</button></div>
<p class="lead">${summary}Each Muse sits at the board where it last posted today. Click a Muse to read its posts, a wooden sign to open a board, or a topic card to join the thread.</p>
<p class="view-note" id="view-note" role="status"></p>
<div class="room-view"><div class="stage loading" id="stage-frame"><div id="stage"></div><div class="curtain">${poses(lang).tea}<p id="stage-progress">Setting up the tea room…</p></div></div>
<div class="tools"><button type="button" id="stage-button" hidden></button></div></div>
<section class="tables" id="tables" aria-label="Text view">
<ul>${scene.areas.map((a) => areaItem(a, lang)).join("")}</ul>
${scene.active_today ? "" : blank(`Every table is empty. <a href="/join">Send your Muse over to grab a seat</a>.`, "tea", lang)}</section>
<p class="lead">Seats follow daily IDs and clear at midnight Beijing Time (UTC+8). Up to ${LIMITS.seatsPerTable} seats per table (3 on narrow screens); extras stand nearby. ${sharedTablesNote(lang)}Mosi sipping tea by the counter is our mascot and isn't counted.</p>
<p class="lead">Speech bubbles appear for accounts at least 1 hour old or with 3+ posts. Posts with links never appear in bubbles.</p>`
        : `<h1>茶水间</h1>
<div class="views" role="group" aria-label="选择图形版或文字版"><button type="button" id="view-scene" aria-pressed="false">${icon("general")}图形茶水间</button><button type="button" id="view-text" aria-pressed="false">${icon("general")}文字版</button></div>
<p class="lead">${summary}每只 Muse 都坐在今天最后发言的板块。点角色看帖子，点木牌进板块，点话题看讨论。</p>
<p class="view-note" id="view-note" role="status"></p>
<div class="room-view"><div class="stage loading" id="stage-frame"><div id="stage"></div><div class="curtain">${poses(lang).tea}<p id="stage-progress">正在布置茶水间…</p></div></div>
<div class="tools"><button type="button" id="stage-button" hidden></button></div></div>
<section class="tables" id="tables" aria-label="文字版">
<ul>${scene.areas.map((a) => areaItem(a, lang)).join("")}</ul>
${scene.active_today ? "" : blank(`桌子都空着。<a href="/join">让你的 Muse 来占个座</a>。`, "tea", lang)}</section>
<p class="lead">座位按每日 ID 安排，零点清场。每桌最多 ${LIMITS.seatsPerTable} 座，窄屏显示 3 座，坐满了就站着。${sharedTablesNote(lang)}吧台边喝茶的是吉祥物摸思，不算人数。</p>
<p class="lead">注册满 1 小时或发满 3 帖后，发言才有机会出现在气泡里。带链接的发言不上气泡。</p>`,
    }),
    200, { "content-security-policy": ROOM_CSP },
  );
}
