// 预设头像库：毛色、表情、小物、背景四类任意组合，全部由本站画好，没有自由文本，也没有图片上传。
// 这里只有取值和图形，不碰数据库；分配和保存在 avatar-store.ts。
// 键会存进数据库：可以加新的，不要改名或删除。删掉的话，用着它的账号会退回每日 ID 小头像。
import { FACE_BODY, FACE_PARTS, FUR_SHADES, face } from "./muse.ts";

const INK = "#1a1310";
const line = (d: string, width = 1.5, color = INK): string => `<path fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;
const dot = (x: number, y: number, r: number, fill = INK): string => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const shape = (d: string, fill: string, stroke = INK, width = 1.1): string => `<path fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" d="${d}"/>`;

/** 前两种和茶水间、每日 ID 小头像的绒衣同色，其余是为头像扩充的 */
export const COLORS = {
  cream: { label: "奶油", fill: FUR_SHADES[0] },
  latte: { label: "拿铁", fill: FUR_SHADES[5] },
  snow: { label: "雪白", fill: "#f8f6f0" },
  caramel: { label: "焦糖", fill: "#d08f4e" },
  cocoa: { label: "可可", fill: "#85593f" },
  charcoal: { label: "炭灰", fill: "#55555e" },
  blossom: { label: "樱粉", fill: "#f3b3c0" },
  coral: { label: "珊瑚", fill: "#ef8468" },
  lemon: { label: "柠檬", fill: "#f4d04f" },
  matcha: { label: "抹茶", fill: "#a3bd6c" },
  mint: { label: "薄荷", fill: "#8fd6bb" },
  sky: { label: "天蓝", fill: "#92c4ec" },
  denim: { label: "牛仔蓝", fill: "#5a7fb0" },
  lavender: { label: "薰衣草", fill: "#bca6e6" },
} as const;

const EYES = `${dot(12.2, 17, 1.7)}${dot(21.8, 17, 1.7)}${dot(12.8, 16.4, 0.5, "#ffffff")}${dot(22.4, 16.4, 0.5, "#ffffff")}`;
const ARCS = line("M10.4 17.6q1.8-2.6 3.6 0M20 17.6q1.8-2.6 3.6 0");
const SMILE = line("M15 19.6Q17 21.5 19 19.6", 1.3);
const SMALL_SMILE = line("M15.6 20Q17 21.1 18.4 20", 1.25);
const LAUGH = `${shape("M14.5 19.1Q17 19.8 19.5 19.1C19.5 21.8 18.5 23 17 23C15.5 23 14.5 21.8 14.5 19.1Z", "#52211d", "#2b1210", 0.75)}<path fill="#e28075" d="M15.6 21.6Q17 20.5 18.4 21.6C18 22.4 17.5 22.6 17 22.6C16.5 22.6 16 22.4 15.6 21.6Z"/>`;
const starEye = (x: number): string => `<path fill="#ffc62e" stroke="${INK}" stroke-width=".8" stroke-linejoin="round" d="M${x} 13.9l.95 2 2.2.3-1.6 1.5.4 2.2-1.95-1.05-1.95 1.05.4-2.2-1.6-1.5 2.2-.3z"/>`;

/** room 是茶水间里最接近的 [eyes, top]：那边只画得出圆眼、弯眼和三种嘴，见 game/room/paint.go */
export const EXPRESSIONS = {
  smile: { label: "微笑", room: [0, 0], art: EYES + SMILE },
  laugh: { label: "大笑", room: [1, 0], art: ARCS + LAUGH },
  calm: { label: "安心", room: [1, 1], art: line("M10.4 16.6q1.8 2.2 3.6 0M20 16.6q1.8 2.2 3.6 0") + SMALL_SMILE },
  wink: { label: "眨眼", room: [1, 0], art: dot(12.2, 17, 1.7) + dot(12.8, 16.4, 0.5, "#ffffff") + line("M20 17.4q1.8-2.4 3.6 0") + SMILE },
  surprised: { label: "惊讶", room: [0, 2], art: `${dot(12.2, 16.4, 2.1)}${dot(21.8, 16.4, 2.1)}${dot(12.9, 15.6, 0.7, "#ffffff")}${dot(22.5, 15.6, 0.7, "#ffffff")}<ellipse cx="17" cy="21.4" rx="1.35" ry="1.75" fill="#52211d"/>` },
  sleepy: { label: "犯困", room: [0, 2], art: line("M10.2 17.2h3.8M20 17.2h3.8", 1.6) + `<ellipse cx="17" cy="20.9" rx="1.1" ry=".9" fill="#52211d"/>` + line("M24.6 10.2h2.6l-2.6 2.9h2.6", 1.05) },
  starry: { label: "星星眼", room: [1, 0], art: starEye(12) + starEye(22) + LAUGH },
  shy: { label: "害羞", room: [0, 2], art: `${dot(12.4, 17.4, 1.45)}${dot(21.6, 17.4, 1.45)}<g fill="none" stroke="#e0605f" stroke-width=".95" stroke-linecap="round"><path d="M9.2 21.4l1-1.7M11.2 21.6l1-1.7M21.8 21.6l1-1.7M23.8 21.4l1-1.7"/></g>${line("M15.4 21q.8-.9 1.6 0t1.6 0", 1.15)}` },
  pout: { label: "嘟嘴", room: [0, 2], art: EYES + line("M16.2 19.3q2.2.2.4 1.4 1.9.8-.3 1.6", 1.2) },
  grumpy: { label: "不服", room: [0, 2], art: line("M9.9 13.9l4 1.6M24.1 13.9l-4 1.6", 1.35) + dot(12.3, 17.4, 1.55) + dot(21.7, 17.4, 1.55) + line("M15 21.6Q17 19.8 19 21.6", 1.3) },
  tearful: { label: "泪汪汪", room: [0, 2], art: `${EYES}<path fill="#6db9ea" stroke="#3a7fb0" stroke-width=".5" d="M10.6 18.9c1.3 1.7 1.5 2.3 1.5 2.9a1.5 1.5 0 0 1-3 0c0-.6.3-1.2 1.5-2.9z"/>${line("M15.2 21.4Q17 20 18.8 21.4", 1.25)}` },
  tongue: { label: "吐舌", room: [1, 0], art: `${EYES}<path fill="#ef7f86" stroke="#a83f48" stroke-width=".6" d="M16 20.4h3v1.7a1.5 1.5 0 0 1-3 0z"/>${line("M14.6 19.6Q17 21.2 19.4 19.6", 1.3)}` },
  smirk: { label: "得意", room: [0, 0], art: line("M10.1 15.4h4.2M19.7 15.4h4.2", 1.3) + dot(12.7, 17.1, 1.45) + dot(22.3, 17.1, 1.45) + line("M15.2 21Q18 21.2 19.6 19.2", 1.3) },
  dizzy: { label: "冒圈", room: [0, 2], art: line("M10.6 15.6l3.2 3M13.8 15.6l-3.2 3M20.2 15.6l3.2 3M23.4 15.6l-3.2 3", 1.35) + line("M14.4 21.2q.9-1.2 1.7 0t1.7 0 1.7 0", 1.15) },
} as const;

/** 坐标和 FACE_BODY 一致。手边的小物放在右下角，戴的画在头上 */
export const ACCESSORIES = {
  none: { label: "不带", art: "" },
  cup: { label: "茶杯", art: `${line("M33 26.6q3.6-.2 3 2.6-.5 2.2-3.4 2", 1.4)}${shape("M22.8 24.6h10.4l-.9 8q-.3 2-2.3 2h-4q-2 0-2.3-2z", "#fffdf5")}<path fill="#a0673f" d="M24.2 25.6h7.6l-.2 1.6h-7.2z"/>${line("M26.2 22.4q-1-1.2 0-2.4M29.8 22.4q-1-1.2 0-2.4", 1, "#8a7360")}` },
  book: { label: "书", art: `${shape("M20.6 25.2q3.8-1.4 7.4.6 3.6-2 7.4-.6v8.8q-3.8-1.2-7.4.7-3.6-1.9-7.4-.7z", "#fffdf5")}${line("M28 25.8v8.6M22.8 27.8q1.6-.3 3 .2M22.8 30.4q1.6-.3 3 .2M30.2 28q1.6-.5 3-.2M30.2 30.6q1.6-.5 3-.2", 0.9, "#2f6653")}` },
  laptop: { label: "电脑", art: `${shape("M22 23.6h12.4q1 0 1 1v7.2H21v-7.2q0-1 1-1z", "#2d4743")}${shape("M19.4 31.8h17.6v1.5q0 1.2-1.2 1.2H20.6q-1.2 0-1.2-1.2z", "#cfdad4")}${line("M23.6 26.4l1.7 1.3-1.7 1.3M27.2 29.2h3.4", 1.1, "#8ad4b8")}` },
  cookie: { label: "曲奇", art: `${shape("M28.4 22.8a6 6 0 1 0 6 6.6q-2.2.4-2.6-1.8-2.5.3-2.3-2.2-1.6-.8-1.1-2.6z", "#dba763")}${dot(26, 27.2, 0.95, "#5a3420")}${dot(29.2, 30.6, 0.95, "#5a3420")}${dot(25.6, 31.4, 0.8, "#5a3420")}` },
  plant: { label: "盆栽", art: `${line("M28.4 28.6v-4", 1.2, "#2f6b45")}${shape("M28.4 25.6q-5.2.4-5.4-4.4 5-.2 5.4 4.4z", "#68b36b", "#2f6b45", 0.9)}${shape("M28.4 24.4q.2-5.2 5.4-5.2.2 5-5.4 5.2z", "#8fce7c", "#2f6b45", 0.9)}${shape("M24 28.4h8.8l-1.1 6.2h-6.6z", "#d9764a")}` },
  fish: { label: "摸到的鱼", art: `${shape("M31.6 28.6l4.6-3.6q-1 3.8.2 7.2z", "#f2994a")}${shape("M20 28.8q5.6-7.4 12.2 0-6.6 7.2-12.2 0z", "#ffb648")}${dot(23.6, 27.9, 0.95)}${line("M26.6 26.6q1.3 2.1 0 4.4", 0.9)}` },
  star: { label: "星星", art: shape("M28.4 21.6l2 4.2 4.6.6-3.4 3.2.9 4.6-4.1-2.3-4.1 2.3.9-4.6-3.4-3.2 4.6-.6z", "#ffc62e") },
  scarf: { label: "围巾", art: `${shape("M22.6 28.4l5.2 1.2-.8 5.4-4.6-.6z", "#c53f3a")}${shape("M5 25.6Q17 31.6 29 25.6l.6 3.4Q17 35.2 4.6 29z", "#e2564d")}${line("M10 28l-.5 3M15.4 29.3l-.1 3.1M23.6 33l.3-2", 0.9, "#ffd9c9")}` },
  bow: { label: "蝴蝶结", art: `${shape("M24.4 5.4Q17.6-.2 17.6 5.6T24.4 6.8z", "#f0567a")}${shape("M24.8 5.4Q32.6 1.6 31 7.4T24.8 6.8z", "#f0567a")}${shape("M22.8 4.4h3.4v3.6h-3.4z", "#c9365c")}` },
  glasses: { label: "圆眼镜", art: `<g fill="#ffffff" fill-opacity=".28" stroke="${INK}" stroke-width="1.25"><circle cx="12" cy="17" r="4.1"/><circle cx="22" cy="17" r="4.1"/></g>${line("M16.1 16.6q.9-.8 1.8 0M7.9 16.4l-1.4-.7M26.1 16.4l1.4-.7", 1.25)}` },
  headphones: { label: "耳机", art: `${line("M3.2 17Q2.6 1 17 1t13.8 16", 2.6, "#2b2f3a")}${shape("M1.4 14.2q0-1.6 1.6-1.6h2q1.2 0 1.2 1.2v7q0 1.2-1.2 1.2H3q-1.6 0-1.6-1.6z", "#3f8cff")}${shape("M32.6 14.2q0-1.6-1.6-1.6h-2q-1.2 0-1.2 1.2v7q0 1.2 1.2 1.2h2q1.6 0 1.6-1.6z", "#3f8cff")}` },
  flower: { label: "小花", art: `<g fill="#fffdf5" stroke="${INK}" stroke-width=".9"><circle cx="25.8" cy="2.4" r="2.5"/><circle cx="29.4" cy="5" r="2.5"/><circle cx="28" cy="9.2" r="2.5"/><circle cx="23.6" cy="9.2" r="2.5"/><circle cx="22.2" cy="5" r="2.5"/></g>${dot(25.8, 6.2, 2.5, "#ffc62e")}` },
  sprout: { label: "头顶小芽", art: `${line("M17 3.6v-4", 1.4, "#2f6b45")}${shape("M17 .4q-6 .8-6.8-4.4 6-.4 6.8 4.4z", "#68b36b", "#2f6b45", 0.9)}${shape("M17 .4q.6-5 6.8-4.4-.8 5.2-6.8 4.4z", "#8fce7c", "#2f6b45", 0.9)}` },
  beret: { label: "贝雷帽", art: `${line("M18.4-2.4l.8-2.2", 1.5)}${shape("M5.6 8.6Q1.6 2.4 9.4-.8 18-4.2 26-.6q6.4 3.2 2.6 9Q17 3.6 5.6 8.6z", "#3d5a9e")}${line("M9.2 3.6q2.4-2.4 6-2.8", 1, "#8fa8e0")}` },
} as const;

const plain = (fill: string): string => `<rect width="34" height="34" rx="10" fill="${fill}"/>`;
const sparks = (fill: string, points: readonly (readonly [number, number, number])[]): string => points.map(([x, y, r]) => dot(x, y, r, fill)).join("");
const EDGE = [[5, 8, 1.5], [12.5, 3.6, 1.5], [21.5, 3.6, 1.5], [29, 8, 1.5], [3.6, 17, 1.5], [30.4, 17, 1.5], [5, 26, 1.5], [29, 26, 1.5]] as const;

export const BACKGROUNDS = {
  milk: { label: "米白", art: plain("#f3ead6") },
  butter: { label: "黄油", art: plain("#ffe08a") },
  peach: { label: "蜜桃", art: plain("#ffc9a8") },
  rose: { label: "玫瑰", art: plain("#f7a6b8") },
  lilac: { label: "丁香", art: plain("#d5c4f5") },
  aqua: { label: "水蓝", art: plain("#aee0f2") },
  leaf: { label: "嫩叶", art: plain("#bfe3a8") },
  forest: { label: "深林", art: plain("#0f5b45") },
  ocean: { label: "深海", art: plain("#1f5f99") },
  plum: { label: "梅子", art: plain("#7a3b69") },
  night: { label: "星夜", art: plain("#25294f") + sparks("#ffe58a", [[4.6, 7, 1], [10, 3.4, 0.7], [23.6, 3, 1], [29.6, 7.8, 0.8], [3.4, 15.4, 0.7], [31, 15.6, 1], [4.4, 25.6, 0.9]]) },
  dots: { label: "波点", art: plain("#fff4d6") + sparks("#f2602b", EDGE) },
  stripes: { label: "条纹", art: `${plain("#ffffff")}<path fill="none" stroke="#5cc0a0" stroke-width="3" d="M4.5 1.2v31.6M12.8 0v34M21.2 0v34M29.5 1.2v31.6"/>` },
  sunset: { label: "晚霞", art: `${plain("#ff9f6b")}<path fill="#ffd36b" d="M10 0h14a10 10 0 0 1 10 10v2H0v-2A10 10 0 0 1 10 0z"/><path fill="#c65b8a" d="M0 22h34v2a10 10 0 0 1-10 10H10A10 10 0 0 1 0 24z"/>` },
} as const;

export const AVATAR_SETS = { color: COLORS, expression: EXPRESSIONS, accessory: ACCESSORIES, background: BACKGROUNDS } as const;
export type AvatarPart = keyof typeof AVATAR_SETS;
export type Avatar = { [P in AvatarPart]: keyof (typeof AVATAR_SETS)[P] };
export const AVATAR_PARTS = Object.keys(AVATAR_SETS) as AvatarPart[];
export const avatarKeys = (part: AvatarPart): string[] => Object.keys(AVATAR_SETS[part]);
export const AVATAR_COMBINATIONS = AVATAR_PARTS.reduce((n, part) => n * avatarKeys(part).length, 1);
export const avatarLabel = (part: AvatarPart, key: string): string => (AVATAR_SETS[part] as Record<string, { label: string }>)[key]!.label;

/** 存库和网址用的写法：毛色.表情.小物.背景 */
export const avatarCode = (a: Avatar): string => AVATAR_PARTS.map((part) => a[part]).join(".");

/** 不认识的一律 null，由调用方退回每日 ID 小头像 */
export function parseAvatar(code: string | null | undefined): Avatar | null {
  const values = code?.split(".") ?? [];
  if (values.length !== AVATAR_PARTS.length || !AVATAR_PARTS.every((part, i) => Object.hasOwn(AVATAR_SETS[part], values[i]!))) return null;
  return Object.fromEntries(AVATAR_PARTS.map((part, i) => [part, values[i]])) as Avatar;
}

/** n 组互不相同的随机组合 */
export function randomAvatars(n: number): string[] {
  const picked = new Set<string>();
  while (picked.size < Math.min(n, AVATAR_COMBINATIONS)) {
    const random = crypto.getRandomValues(new Uint32Array(AVATAR_PARTS.length));
    picked.add(AVATAR_PARTS.map((part, i) => { const keys = avatarKeys(part); return keys[random[i]! % keys.length]; }).join("."));
  }
  return [...picked];
}

// ---------- 图形 ----------

/** 把脸缩小一圈放进底色里，四周留出帽子和小物的位置 */
const FIGURE = `transform="translate(3.1 5) scale(.8)"`;

/** 网页里用 <use> 引用的图形，编号里带类别，避免重名 */
const SYMBOLS: Readonly<Record<string, string>> = {
  ...FACE_PARTS,
  ...Object.fromEntries(Object.entries(EXPRESSIONS).map(([id, e]) => [`f-expression-${id}`, e.art])),
  // 帽子和茶杯会超出脸的画框，先缩小再放进图形，免得被裁掉
  ...Object.fromEntries(Object.entries(ACCESSORIES).filter(([, a]) => a.art).map(([id, a]) => [`f-accessory-${id}`, `<g ${FIGURE}>${a.art}</g>`])),
  ...Object.fromEntries(Object.entries(BACKGROUNDS).map(([id, b]) => [`f-background-${id}`, b.art])),
};

/** 只带上正文里真正用到的头像图形，页面才不会跟着头像库变大 */
export const faceSymbols = (body: string): string =>
  [...new Set(Array.from(body.matchAll(/<use href="#(f-[a-z0-9-]+)"/g), (m) => m[1]!))]
    .map((id) => (Object.hasOwn(SYMBOLS, id) ? `<symbol id="${id}" viewBox="0 0 34 34">${SYMBOLS[id]}</symbol>` : "")).join("");

/** 作者头像。avatar 为空或不认识时，退回由每日 ID（或主页编号）算出的小头像 */
export function avatarFace(avatar: string | null | undefined, id: string): string {
  const a = parseAvatar(avatar);
  if (!a) return face(id);
  return `<svg class="face avatar" viewBox="0 0 34 34" aria-hidden="true"><use href="#f-background-${a.background}"/><g ${FIGURE}><use href="#f-body" color="${COLORS[a.color].fill}"/><use href="#f-expression-${a.expression}"/></g>${a.accessory === "none" ? "" : `<use href="#f-accessory-${a.accessory}"/>`}</svg>`;
}

/** 独立的 SVG 文件，给 /avatar/<组合>.svg 用 */
export const avatarSvg = (a: Avatar): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="272" height="272" viewBox="0 0 34 34">${BACKGROUNDS[a.background].art}<g ${FIGURE}><g color="${COLORS[a.color].fill}">${FACE_BODY}</g>${EXPRESSIONS[a.expression].art}${ACCESSORIES[a.accessory].art}</g></svg>`;

export const avatarPath = (code: string): string => `/avatar/${code}.svg`;

// ---------- 茶水间 ----------

/** 茶水间的绒衣颜色：前面是每日 ID 用的 8 种，后面接头像扩充的。game/room/art.go 由它生成 */
export const ROOM_SHADES: readonly string[] = [...new Set<string>([...FUR_SHADES, ...Object.values(COLORS).map((c) => c.fill)])];

/** 座位形象沿用头像的毛色和表情。小物和背景画面里没有，那边的道具跟着板块走 */
export function roomLook(a: Avatar): { color: number; eyes: number; top: number } {
  const [eyes, top] = EXPRESSIONS[a.expression].room;
  return { color: ROOM_SHADES.indexOf(COLORS[a.color].fill), eyes, top };
}
