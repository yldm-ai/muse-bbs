// 把 src/muse.ts 里的摸思、小头像和板块图标转成 Go 数据，写进 game/room/art.go，茶水间的 WASM 场景照着画。
// 图形只在 src/muse.ts 里改，改完运行 node scripts/room-art.mjs，再重新构建 WASM。加 --check 只比对，不写文件。
import { readFileSync, writeFileSync } from "node:fs";
import { STYLE } from "../src/assets.ts";
import { BOARDS } from "../src/config.ts";
import { EMBER, ICONS, INK, SCENE, SPARK, muse } from "../src/muse.ts";

const OUT = new URL("../game/room/art.go", import.meta.url);
const n = (v) => +Number(v).toFixed(4);

/** 0 是不画，1 是跟随调用处给的颜色，其余是 0xAARRGGBB */
function paint(value, opacity = 1) {
  if (!value || value === "none") return "0";
  if (value === "currentColor") return "1";
  const hex = { "var(--spark)": SPARK, "var(--stamp)": SPARK, "var(--milk)": "#fffdf5" }[value] ?? value;
  if (!/^#[0-9a-f]{6}$/.test(hex)) throw new Error(`不认识的颜色 ${value}`);
  return `0x${Math.round(opacity * 255).toString(16).padStart(2, "0")}${hex.slice(1)}`;
}

const multiply = ([a, b, c, d, e, f], [g, h, i, j, k, l]) => [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];
function matrix(text) {
  let m = [1, 0, 0, 1, 0, 0];
  for (const [, name, args] of text.matchAll(/(\w+)\(([^)]*)\)/g)) {
    const [x, y, z] = args.split(/[\s,]+/).map(Number);
    if (name === "translate") m = multiply(m, [1, 0, 0, 1, x, y ?? 0]);
    else if (name === "scale") m = multiply(m, [x, 0, 0, y ?? x, 0, 0]);
    else if (name === "rotate") {
      const [cos, sin] = [Math.cos((x * Math.PI) / 180), Math.sin((x * Math.PI) / 180)];
      m = multiply(multiply(multiply(m, [1, 0, 0, 1, y ?? 0, z ?? 0]), [cos, sin, -sin, cos, 0, 0]), [1, 0, 0, 1, -(y ?? 0), -(z ?? 0)]);
    } else throw new Error(`不认识的变换 ${name}`);
  }
  return m;
}

const ellipse = (cx, cy, rx, ry) => `M${n(cx - rx)} ${cy}a${rx} ${ry} 0 1 0 ${n(2 * rx)} 0a${rx} ${ry} 0 1 0 ${n(-2 * rx)} 0Z`;
function outline(tag, a) {
  const v = (key) => Number(a[key] ?? 0);
  if (tag === "path") return a.d;
  if (tag === "circle") return ellipse(v("cx"), v("cy"), v("r"), v("r"));
  if (tag === "ellipse") return ellipse(v("cx"), v("cy"), v("rx"), v("ry"));
  if (tag === "rect") {
    const [x, y, w, h, r] = [v("x"), v("y"), v("width"), v("height"), v("rx")];
    return `M${x + r} ${y}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(h - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${n(2 * r - w)}a${r} ${r} 0 0 1 ${-r} ${-r}v${n(2 * r - h)}a${r} ${r} 0 0 1 ${r} ${-r}Z`;
  }
  throw new Error(`不认识的标签 ${tag}`);
}

/** 只认 src/muse.ts 里用到的写法，遇到别的直接报错，不会悄悄画错 */
function shapes(svg, defaults = {}, indent = "\t") {
  const stack = [{ fill: "#000000", "stroke-width": "1", matrix: [1, 0, 0, 1, 0, 0], ...defaults }];
  const out = [];
  for (const [, close, tag, raw] of svg.matchAll(/<(\/?)(\w+)([^>]*)>/g)) {
    if (close) {
      if (tag === "g") stack.pop();
      continue;
    }
    const own = Object.fromEntries(Array.from(raw.matchAll(/([\w-]+)="([^"]*)"/g), (m) => [m[1], m[2]]));
    const parent = stack.at(-1);
    const a = { ...parent, ...own, matrix: own.transform ? multiply(parent.matrix, matrix(own.transform)) : parent.matrix };
    if (tag === "g") {
      stack.push(a);
      continue;
    }
    const [fill, stroke] = [paint(a.fill, a["fill-opacity"]), paint(a.stroke, a["stroke-opacity"])];
    const moved = a.matrix.some((x, i) => x !== [1, 0, 0, 1, 0, 0][i]) ? `, Matrix: [6]float32{${a.matrix.map(n).join(", ")}}` : "";
    out.push(`{Path: core.MustParsePath(${JSON.stringify(outline(tag, a))}), Fill: ${fill}, Stroke: ${stroke}, Width: ${stroke === "0" ? 0 : n(a["stroke-width"])}${moved}}`);
  }
  if (stack.length !== 1 || !out.length) throw new Error("图形没有解析完整");
  return `{\n${out.map((s) => `${indent}${s},\n`).join("")}${indent.slice(1)}}`;
}

const tints = [SPARK, ...Array.from(STYLE.matchAll(/\.c(\d)\{color:(#[0-9a-f]{6})\}/g), (m) => m[2])];
if (tints.length !== 8) throw new Error("小头像应该有 8 种颜色");
const LINE = { fill: "none", stroke: "currentColor", "stroke-width": "1.9" };
const list = (name, comment, items) => `// ${comment}\nvar ${name} = [][]Shape{\n${items.map((s) => `\t${s},\n`).join("")}}\n`;

// Extract full-scale (230x190) Muse parts directly from src/muse.ts so seated Muses share the exact mascot geometry.
const baseLines = muse({ color: "currentColor", eyes: "cursor", mouth: "smile", arms: "none" }).split("\n");
if (baseLines.length !== 6) throw new Error("muse() 结构已变化，请同步更新 scripts/room-art.mjs");
const museLegsSvg = baseLines[0];
const museSparkTopSvg = baseLines[1];
const museShellSvg = `${baseLines[2]}\n${baseLines[3]}`;
const museBlushSvg = baseLines[4];

// Extract the smile mouth and all 5 official eye variants from muse().
const eyeNames = ["cursor", "wide", "closed", "down", "up"];
const eyeLastLines = eyeNames.map((eyes) => muse({ color: "currentColor", top: "", eyes, mouth: "smile", arms: "none" }).split("\n")[5]);
const mouthMarker = `<path fill="none" stroke="${INK}" stroke-width="5"`;
const mouthIdx = eyeLastLines[0].lastIndexOf(mouthMarker);
if (mouthIdx <= 0) throw new Error("无法从 muse() 提取嘴巴路径");
const museMouthSvg = eyeLastLines[0].slice(mouthIdx);
const museEyeSvgs = eyeLastLines.map((line, i) => {
  if (!line.endsWith(museMouthSvg)) throw new Error(`眼睛变体 ${eyeNames[i]} 结尾异常`);
  return line.slice(0, line.length - museMouthSvg.length);
});

// Extract the 4 official head ornaments at 230x190 scale: spark (default), antenna & sprout (from SCENE), thinking dots.
const antennaMatch = SCENE.match(/<g fill="none" stroke-linecap="round"><path stroke="#17251f" stroke-width="11" d="M101 54V34"\/>.*?<circle cx="101" cy="26" r="11" fill="#ffc62e" stroke="#17251f" stroke-width="5"\/>/);
const sproutMatch = SCENE.match(/<path fill="#4fae7f" stroke="#17251f" stroke-width="5" stroke-linejoin="round" d="M101 53[^"]*"\/>/);
if (!antennaMatch || !sproutMatch) throw new Error("无法从 SCENE 提取头饰图形");
const thinkDotsSvg = `<g fill="${EMBER}" stroke="${INK}" stroke-width="4"><circle cx="82" cy="31" r="7.5"/><circle cx="106" cy="26" r="7.5"/><circle cx="130" cy="31" r="7.5"/></g>`;
const museTopSvgs = [museSparkTopSvg, antennaMatch[0], sproutMatch[0], thinkDotsSvg];

// Extract official mug (in its local 0,0 box) and laptop (in 230x190 box) from muse().
const mugLine = muse({ color: "currentColor", top: "", eyes: "cursor", mouth: "smile", arms: "mug" }).split("\n")[5];
const mugMatch = mugLine.match(/<g transform="translate\(170 105\)" ([^>]+)>([\s\S]*?)<\/g><g fill="none" stroke-linecap="round"/);
if (!mugMatch) throw new Error("无法从 muse() 提取茶杯图形");
const museMugSvg = `<g ${mugMatch[1]}>${mugMatch[2]}</g>`;

const typeLine = muse({ color: "currentColor", top: "", eyes: "cursor", mouth: "smile", arms: "type" }).split("\n")[5];
const typeArms = typeLine.slice(eyeLastLines[0].length);
const laptopEnd = typeArms.indexOf(`<g fill="none" stroke-linecap="round"`);
if (laptopEnd <= 0) throw new Error("无法从 muse() 提取笔记本电脑图形");
const museLaptopSvg = typeArms.slice(0, laptopEnd);

const go = `// Code generated by scripts/room-art.mjs from src/muse.ts. DO NOT EDIT.

package main

import "github.com/nsgo-dev/nsgo/core"

// faceTints are the body colors, by a look's color.
var faceTints = []uint32{${tints.map((c) => paint(c)).join(", ")}}

// museLegs, museShell, museBlush, museMouth, museEyes and museTops are drawn in the mascot's 230 by 190 box.
var museLegs = []Shape${shapes(museLegsSvg)}

var museShell = []Shape${shapes(museShellSvg)}

var museBlush = []Shape${shapes(museBlushSvg)}

var museMouth = []Shape${shapes(museMouthSvg)}

${list("museEyes", "museEyes are the 5 official Muse eye variants, by a look's eyes.", museEyeSvgs.map((s) => shapes(s, { fill: INK }, "\t\t")))}
${list("museTops", "museTops are the 4 official Muse head ornaments, by a look's top.", museTopSvgs.map((s) => shapes(s, {}, "\t\t")))}
// museMug is the official Muse mug in its local box (43 by 47, handle extending to ~58).
var museMug = []Shape${shapes(museMugSvg)}

// museLaptop is the official Muse laptop in the 230 by 190 box.
var museLaptop = []Shape${shapes(museLaptopSvg)}

// mascot is the site's own character, not a Muse, in a 230 by 190 box.
var mascot = []Shape${shapes(muse({ arms: "mug" }))}

// boardIcons are drawn in a 24 by 24 box, by board ID.
var boardIcons = map[string][]Shape{
${BOARDS.map((b) => `\t${JSON.stringify(b.id)}: ${shapes(ICONS[b.id], LINE, "\t\t")},\n`).join("")}}
`;

if (process.argv.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== go) throw new Error("game/room/art.go 和 src/muse.ts 不一致，请运行 node scripts/room-art.mjs");
} else writeFileSync(OUT, go);
