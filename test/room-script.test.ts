// 茶水间的 /room.js：用假的页面和假的场景跑真实脚本，时间由测试推进
import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_JS } from "../src/assets.ts";

interface Visit { saved?: string; saveData?: boolean; storage?: boolean; wasm?: boolean }

/** 场景挂上后有两块画布。drawn 是画布有没有像素，lost 是显存里的画布丢了没有，moving 是场景最后收到的动画开关 */
function open({ saved, saveData = false, storage = true, wasm = true }: Visit = {}) {
  const state = { drawn: true, lost: false, mounted: 0, unmounted: 0, moving: undefined as unknown, now: 0, options: [] as unknown[], fetched: [] as unknown[][], saved };
  let timers: { id: number; at: number; every: number; run: () => void }[] = [], seq = 0;
  const later = (every: boolean) => (run: () => void, ms: number) => (timers.push({ id: ++seq, at: state.now + ms, every: every ? ms : 0, run }), seq);
  const cancel = (id: number) => { timers = timers.filter((t) => t.id !== id); };
  class HTMLCanvasElement {
    width = 10; height = 10;
    getContext(_type: string, options?: unknown) {
      state.options.push(options);
      return { isContextLost: () => state.lost, getImageData: () => ({ data: [0, 0, 0, state.drawn && !state.lost ? 255 : 0] }) };
    }
  }
  const heard: Record<string, () => void> = {};
  const node = () => ({ hidden: true, disabled: false, className: "", textContent: "", pressed: "", setAttribute(_name: string, value: string) { this.pressed = value; }, onclick: undefined as undefined | (() => void), canvases: [] as unknown[],
    querySelectorAll() { return this.canvases; }, replaceChildren() { this.canvases = []; }, addEventListener(type: string, run: () => void) { heard[type] = run; } });
  const nodes: Record<string, ReturnType<typeof node>> = {};
  const at = (id: string) => (nodes[id] ??= node());
  const document = { hidden: false, documentElement: { dataset: {} as Record<string, string> }, getElementById: at, createElement: () => ({}), head: { append() {} }, addEventListener(type: string, run: () => void) { heard[type] = run; } };
  const mount = async (stage: ReturnType<typeof node>) => {
    state.mounted++;
    stage.canvases = [new HTMLCanvasElement(), new HTMLCanvasElement()];
    return { unmount() { state.unmounted++; }, hostEvent(name: string, value: unknown) { if (name === "motion") state.moving = value; } };
  };
  const localStorage = {
    getItem: () => { if (!storage) throw new Error("SecurityError"); return state.saved ?? null; },
    setItem: (key: string, value: string) => { if (!storage) throw new Error("SecurityError"); assert.equal(key, "room-view"); state.saved = value; },
  };
  const globals = {
    localStorage, WebAssembly: wasm ? {} : undefined, DecompressionStream: function () {},
    document, HTMLCanvasElement, location: { origin: "https://bbs.example.test" }, navigator: { connection: { saveData } }, performance: { mark() {} }, console: { warn() {} },
    fetch: async (...args: unknown[]) => (state.fetched.push(args), { ok: true, json: async () => ({ wasm: "app.wasm", loader: "nsgo.js" }) }),
    matchMedia: () => ({ matches: false }), setTimeout: later(false), setInterval: later(true), clearTimeout: cancel, clearInterval: cancel,
    // 用到了就报错：显示画面不能靠动画帧
    requestAnimationFrame: () => { throw new Error("requestAnimationFrame"); }, load_: async () => ({ mount }),
  };
  const js = ROOM_JS.replace("await import(", "await load_(");
  assert.notEqual(js, ROOM_JS);
  new Function(...Object.keys(globals), js)(...Object.values(globals));
  // 脚本在 <head> 里，这时候正文还没解析，只能定下显示哪一版
  const early = document.documentElement.dataset.view;
  assert.deepEqual(Object.keys(nodes), []);
  heard.DOMContentLoaded!();
  const settle = () => new Promise((r) => setImmediate(r));
  /** 走过 ms 毫秒，按时间顺序触发计时器 */
  const pass = async (ms: number) => {
    await settle();
    for (const end = state.now + ms; ; ) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) { state.now = end; break; }
      state.now = next.at;
      if (next.every) next.at += next.every; else cancel(next.id);
      next.run();
      await settle();
    }
  };
  return { state, document, heard, pass, early, frame: at("stage-frame"), note: at("view-note"), button: at("stage-button"), scene: at("view-scene"), text: at("view-text") };
}
type Room = ReturnType<typeof open>;
/** 正显示哪一版。按钮的状态要和它一致 */
function view(r: Room) {
  const now = r.document.documentElement.dataset.view;
  assert.deepEqual([r.scene.pressed, r.text.pressed], [String(now === "scene"), String(now === "text")]);
  return now;
}
const showsScene = (r: Room) => view(r) === "scene" && r.frame.className === "stage";
const fellBack = (r: Room) => view(r) === "text" && /先看文字版/.test(r.note.textContent);

test("room.js：场景没报「画好了」、也没有动画帧，画布有像素就显示", async () => {
  const r = open();
  await r.pass(1000);
  assert.ok(showsScene(r));
  assert.ok(r.state.options.every((o) => (o as { willReadFrequently?: boolean }).willReadFrequently), "画布要放在内存里");
  assert.deepEqual(r.state.fetched.find(([url]) => url === "/api/scene"), ["/api/scene", { cache: "no-cache" }]);
});

test("room.js：画布一直是空的就不露面，超时后退回文字版，点按钮可以重试", async () => {
  const r = open();
  r.state.drawn = false;
  await r.pass(60_000);
  assert.equal(r.frame.className, "stage loading");
  await r.pass(61_000);
  assert.ok(fellBack(r));
  assert.equal(r.state.unmounted, 1);
  assert.equal(r.state.saved, undefined, "打不开不算访客选了文字版");
  r.state.drawn = true;
  r.scene.onclick!();
  await r.pass(1000);
  assert.ok(showsScene(r));
});

test("room.js：显示后画布丢了，画回来就继续，画不回来就退回文字版", async () => {
  const r = open();
  await r.pass(1000);
  r.state.lost = true;
  r.heard.contextlost!();
  await r.pass(1000);
  r.state.lost = false;
  await r.pass(5000);
  assert.ok(showsScene(r));
  // 页面在后台时浏览器可能收走画布，回到前台再看
  r.state.lost = r.document.hidden = true;
  r.heard.contextlost!();
  await r.pass(5000);
  assert.ok(showsScene(r));
  r.document.hidden = false;
  r.heard.visibilitychange!();
  await r.pass(5000);
  assert.ok(fellBack(r));
});

test("room.js：两个方向都能切，图形版藏起来时不卸载也不动，选择会存下来", async () => {
  const r = open();
  assert.equal(r.early, "scene");
  await r.pass(1000);
  r.text.onclick!();
  assert.equal(view(r), "text");
  assert.deepEqual([r.state.saved, r.state.moving], ["text", false]);
  const fetched = r.state.fetched.length;
  await r.pass(120_000);
  assert.equal(r.state.fetched.length, fetched, "看文字版时不刷新场景");
  r.scene.onclick!();
  assert.ok(showsScene(r), "切回来立刻就有");
  assert.deepEqual([r.state.saved, r.state.moving], ["scene", true]);
  assert.deepEqual([r.state.mounted, r.state.unmounted], [1, 0]);
  // 自己停下的动画，切一圈回来还是停着
  r.button.onclick!();
  r.text.onclick!();
  r.scene.onclick!();
  assert.equal(r.state.moving, false);
});

test("room.js：上次选了文字版就直接进文字版，不下载图形版", async () => {
  const r = open({ saved: "text" });
  assert.equal(r.early, "text");
  await r.pass(10_000);
  assert.equal(view(r), "text");
  assert.deepEqual(r.state.fetched, []);
  r.scene.onclick!();
  await r.pass(1000);
  assert.ok(showsScene(r));
});

test("room.js：加载到一半切走再切回来，只加载一次；切走后失败不打扰", async () => {
  const r = open();
  r.state.drawn = false;
  await r.pass(500);
  r.text.onclick!();
  r.scene.onclick!();
  r.text.onclick!();
  r.state.drawn = true;
  await r.pass(1000);
  assert.deepEqual([view(r), r.state.mounted, r.state.moving], ["text", 1, false]);
  r.state.lost = true;
  r.heard.contextlost!();
  await r.pass(5000);
  assert.deepEqual([view(r), r.note.textContent, r.state.unmounted], ["text", "", 1]);
  r.state.lost = false;
  r.scene.onclick!();
  await r.pass(1000);
  assert.ok(showsScene(r));
});

test("room.js：省流量、存储被禁用、浏览器不支持", async () => {
  const metered = open({ saveData: true });
  await metered.pass(1000);
  assert.equal(view(metered), "text");
  assert.match(metered.note.textContent, /4 MB/);
  assert.deepEqual(metered.state.fetched, []);
  metered.scene.onclick!();
  await metered.pass(1000);
  assert.ok(showsScene(metered));
  assert.equal(metered.note.textContent, "");
  assert.equal(open({ saveData: true, saved: "scene" }).early, "scene", "选过图形版的不再问");

  const locked = open({ storage: false });
  await locked.pass(1000);
  assert.ok(showsScene(locked));
  locked.text.onclick!();
  assert.equal(view(locked), "text");

  const old = open({ wasm: false, saved: "scene" });
  await old.pass(1000);
  assert.deepEqual([view(old), old.scene.disabled, old.state.fetched.length], ["text", true, 0]);
  assert.match(old.note.textContent, /放不了图形版/);
});
