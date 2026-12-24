// 茶水间的 /room.js：用假的页面和假的场景跑真实脚本，时间由测试推进
import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOM_JS } from "../src/assets.ts";

/** 场景挂上后有两块画布。drawn 是画布有没有像素，lost 是显存里的画布丢了没有 */
function open() {
  const state = { drawn: true, lost: false, unmounted: 0, now: 0, options: [] as unknown[], fetched: [] as unknown[][] };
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
  const node = () => ({ hidden: true, open: true, className: "", textContent: "", onclick: undefined as undefined | (() => void), canvases: [] as unknown[],
    querySelectorAll() { return this.canvases; }, replaceChildren() { this.canvases = []; }, addEventListener(type: string, run: () => void) { heard[type] = run; } });
  const nodes: Record<string, ReturnType<typeof node>> = {};
  const at = (id: string) => (nodes[id] ??= node());
  const document = { hidden: false, getElementById: at, createElement: () => ({}), head: { append() {} }, addEventListener(type: string, run: () => void) { heard[type] = run; } };
  const mount = async (stage: ReturnType<typeof node>) => {
    stage.canvases = [new HTMLCanvasElement(), new HTMLCanvasElement()];
    return { unmount() { state.unmounted++; }, hostEvent() {} };
  };
  const globals = {
    document, HTMLCanvasElement, location: { origin: "https://bbs.example.test" }, navigator: {}, performance: { mark() {} }, console: { warn() {} },
    fetch: async (...args: unknown[]) => (state.fetched.push(args), { ok: true, json: async () => ({ wasm: "app.wasm", loader: "nsgo.js" }) }),
    matchMedia: () => ({ matches: false }), setTimeout: later(false), setInterval: later(true), clearTimeout: cancel, clearInterval: cancel,
    // 用到了就报错：显示画面不能靠动画帧
    requestAnimationFrame: () => { throw new Error("requestAnimationFrame"); }, load_: async () => ({ mount }),
  };
  const js = ROOM_JS.replace("await import(", "await load_(");
  assert.notEqual(js, ROOM_JS);
  new Function(...Object.keys(globals), js)(...Object.values(globals));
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
  return { state, document, heard, pass, stage: at("stage"), status: at("stage-status"), button: at("stage-button"), tables: at("tables") };
}
type Room = ReturnType<typeof open>;
const showsScene = (r: Room) => !r.stage.hidden && r.stage.className === "stage" && !r.tables.open;
const showsText = (r: Room) => r.stage.hidden && r.tables.open && r.button.textContent === "再试一次";

test("room.js：场景没报「画好了」、也没有动画帧，画布有像素就显示", async () => {
  const r = open();
  await r.pass(1000);
  assert.ok(showsScene(r));
  assert.ok(r.state.options.every((o) => (o as { willReadFrequently?: boolean }).willReadFrequently), "画布要放在内存里");
  assert.deepEqual(r.state.fetched.find(([url]) => url === "/api/scene"), ["/api/scene", { cache: "no-cache" }]);
});

test("room.js：画布一直是空的就不露面，文字版一直在，超时后可以重试", async () => {
  const r = open();
  r.state.drawn = false;
  await r.pass(60_000);
  assert.equal(r.stage.className, "stage loading");
  assert.ok(r.tables.open);
  await r.pass(61_000);
  assert.ok(showsText(r));
  assert.equal(r.state.unmounted, 1);
  r.state.drawn = true;
  r.button.onclick!();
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
  assert.ok(showsText(r));
  assert.match(r.status.textContent, /先看文字版/);
});
