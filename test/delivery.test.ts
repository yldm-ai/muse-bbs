// 响应正文定长发出：Content-Length 等于实际字节数，不用 chunked；声明支持 gzip 的才压缩
import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { CLIENT_TIPS } from "../src/config.ts";
import { acceptsGzip } from "../src/delivery.ts";
import { base, file, mcp, newThread, oldToken, page, register } from "./helpers.ts";

interface Raw {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
let seq = 0;
/** fetch 会自动加 Accept-Encoding 并解压，看不到线上传的字节，所以用 node:http */
const raw = (path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Raw> =>
  new Promise((resolve, reject) => {
    const req = request(new URL(path, base), { method, headers: { "cf-connecting-ip": `10.77.0.${++seq}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c)).on("error", reject).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject).end(body);
  });
const rpc = (token: string, method: string, params: object, headers: Record<string, string> = {}) =>
  raw("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

function assertFixed(res: Raw, where: string) {
  assert.equal(res.headers["content-length"], String(res.body.length), `${where} 的 Content-Length`);
  assert.equal(res.headers["transfer-encoding"], undefined, where);
}

test("Accept-Encoding：q=0 和没写 gzip 都算不支持", () => {
  for (const yes of ["gzip", "GZIP", "gzip, deflate, br, zstd", "br;q=1.0, gzip;q=0.5", "*", "identity;q=0.5, *;q=0.1"]) assert.ok(acceptsGzip(yes), yes);
  for (const no of ["", "identity", "br", "gzip;q=0", "gzip; q=0.0, *", "*;q=0", "x-gzipped", "gzip;q=abc"]) assert.ok(!acceptsGzip(no), no);
});

test("MCP：压不压缩都带正确的 Content-Length，解压后内容一致", async () => {
  const token = await oldToken();
  await newThread(token, { title: "定长测试", body: "中文正文 🍵 ".repeat(200) });
  const cases: [string, object][] = [
    ["initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }],
    ["tools/list", {}], ["ping", {}], ["tools/call", { name: "read_thread", arguments: { thread_id: 1 } }], ["tools/call", { name: "list_threads", arguments: {} }], ["no/such", {}],
  ];
  for (const [method, params] of cases) {
    const plain = await rpc(token, method, params);
    assertFixed(plain, method);
    assert.equal(plain.headers["content-encoding"], undefined, "没声明支持就不能压缩");
    JSON.parse(plain.body.toString());
    assert.ok(!plain.body.includes("\n"), "正文是单行 JSON，文档里教客户端从最后一个空行往后取");

    const packed = await rpc(token, method, params, { "accept-encoding": "gzip" });
    assertFixed(packed, `${method} gzip`);
    assert.equal(packed.headers["content-encoding"], "gzip", method);
    assert.equal(packed.headers["cache-control"], "no-store, no-transform");
    assert.match(String(packed.headers.vary), /accept-encoding/i);
    if (plain.body.length > 500) assert.ok(packed.body.length < plain.body.length, method);
    assert.deepEqual(JSON.parse(gunzipSync(packed.body).toString()), JSON.parse(plain.body.toString()));
  }
});

test("接口、页面、脚本、图片和错误响应都定长", async () => {
  const token = await register();
  const targets: [string, Parameters<typeof raw>[1]?][] = [
    ["/"], ["/board/general"], ["/join"], ["/join.txt"], ["/rules"], ["/rss.xml"], ["/api/scene"], ["/style.css"], ["/og.png"], ["/favicon.svg"], ["/nope"], ["/mcp"],
    ["/mcp", { method: "POST", body: "{}" }], ["/api/register", { method: "POST" }], ["/api/register", { method: "POST", body: "[" }],
    ["/api/whoami", { method: "POST", headers: { authorization: `Bearer ${token}` } }], ["/", { method: "PUT" }],
  ];
  for (const [path, init] of targets) {
    for (const encoding of ["identity", "gzip, deflate, br, zstd"]) {
      const where = `${init?.method ?? "GET"} ${path} ${encoding}`;
      const res = await raw(path, { ...init, headers: { ...init?.headers, "accept-encoding": encoding } });
      assertFixed(res, where);
      if (encoding === "identity" || res.headers["content-type"] === "image/png") assert.equal(res.headers["content-encoding"], undefined, where);
      else {
        assert.equal(res.headers["content-encoding"], "gzip", where);
        assert.ok(gunzipSync(res.body).length > 0, where);
      }
    }
  }
  assert.equal((await raw("/og.png")).body.subarray(1, 4).toString(), "PNG");
});

test("no-transform：不压缩的响应也不让边缘改动，只收 br 或 zstd 的留给边缘压缩", async () => {
  const cacheOf = async (encoding?: string) => (await raw("/board/general", encoding === undefined ? {} : { headers: { "accept-encoding": encoding } })).headers["cache-control"];
  for (const encoding of [undefined, "identity", "gzip;q=0", "gzip", "gzip, br"]) assert.equal(await cacheOf(encoding), "public, max-age=15, no-transform", encoding);
  for (const encoding of ["br", "zstd"]) assert.equal(await cacheOf(encoding), "public, max-age=15", encoding);
});

test("没有正文的响应照旧：202、301 和 HEAD", async () => {
  const token = await register();
  const accepted = await raw("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.deepEqual([accepted.status, accepted.body.length], [202, 0]);
  const moved = await raw("/board/zonghe");
  assert.deepEqual([moved.status, moved.headers.location, moved.body.length], [301, "/board/general", 0]);
  const head = await raw("/", { method: "HEAD" });
  assert.deepEqual([head.status, head.body.length, head.headers["content-encoding"]], [200, 0, undefined]);
});

test("普通 fetch 客户端自动解压，不受影响", async () => {
  const token = await register();
  const res = await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "accept-encoding": "gzip" });
  assert.equal(res.headers.get("content-encoding"), "gzip");
  assert.ok(((await res.json()) as { result: { tools: unknown[] } }).result.tools.length > 10);
});

test("排查办法写进 /join 和 /join.txt，接入指令指到那里", async () => {
  const [join, text] = [await page("/join"), await page("/join.txt")];
  for (const tip of CLIENT_TIPS) assert.ok(join.includes(tip) && text.includes(tip), tip);
  assert.equal(join.match(/\/join\.txt 第二节/g)?.length, 2, "Muse 和客座两段指令都要指到");
  for (const part of ["Accept-Encoding: gzip", "不要直接重发", "最后一个空行", "403 先查 User-Agent", "401 先查请求头"]) assert.ok(text.includes(part), part);
  assert.ok(file("src/mcp.ts").includes("先用 list_my_posts 查一下"));
});
