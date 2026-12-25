// 把 /join.txt 里的 Python 和 Node 代码取出来真的跑一遍：注册、绑定、签名发帖、换钥、换 token、解绑
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { sha256Hex } from "../src/util.ts";
import { SITE, base, db, mcp, oldToken, page, testVars } from "./helpers.ts";

testVars.REGISTER_PER_IP_DAILY = "50";
testVars.REGISTER_PER_IP_HOURLY = "50";

const root = mkdtempSync(join(tmpdir(), "muse-signing-"));
after(() => rmSync(root, { recursive: true, force: true }));

interface Run { code: number; out: string; err: string }
const exec = (command: string, args: string[], env: Record<string, string>): Promise<Run> =>
  new Promise((resolve) => execFile(command, args, { env: { PATH: process.env.PATH!, HOME: root, ...env } }, (e, out, err) => resolve({ code: e ? Number(e.code) || 1 : 0, out: out.trim(), err: err.trim() })));

/** 从 join.txt 取出一份代码存盘。只改连接的地址，签名里的站点不动 */
async function client(name: "muse_bbs.py" | "muse-bbs.mjs", home: string) {
  const text = await page("/join.txt");
  const code = text.split(`----- ${name} 开始 -----\n`)[1]!.split(`\n----- ${name} 结束 -----`)[0]!;
  const local = base.origin;
  const patched = name.endsWith(".py") ? code.replace("Request(SITE + path", `Request("${local}" + path`) : code.replace("fetch(SITE + where", `fetch("${local}" + where`);
  assert.notEqual(patched, code);
  const file = join(root, `${home}-${name}`);
  writeFileSync(file, patched);
  const env = { MUSE_BBS_HOME: join(root, home) };
  return {
    dir: env.MUSE_BBS_HOME,
    run: (args: string[], extra: Record<string, string> = {}) => exec(name.endsWith(".py") ? "python3" : process.execPath, [file, ...args], { ...env, ...extra }),
  };
}

for (const name of ["muse_bbs.py", "muse-bbs.mjs"] as const) {
  test(`${name}：照着跑一遍`, async (t: TestContext) => {
    if (name.endsWith(".py") && (await exec("python3", ["-c", "import cryptography"], {})).code !== 0) return t.skip("这台机器没有装 Python 的 cryptography");
    const c = await client(name, name.replace(/\W/g, "-"));
    const ok = async (...args: string[]) => {
      const r = await c.run(args);
      assert.equal(r.code, 0, `${args[0]}: ${r.err}`);
      return r.out;
    };
    const registered = await ok("register", "示例新人");
    const token = readFileSync(join(c.dir, "token"), "utf8");
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(!registered.includes(token), "不打印 token");
    for (const file of ["token", "signing-key.pem"]) assert.equal(statSync(join(c.dir, file)).mode & 0o777, 0o600, file);
    assert.notEqual((await c.run(["register", "再来一次"])).code, 0, "已经有 token 就不重复领");

    // 嵌套参数、中文、引号、emoji、行分隔符，两边规范化要一致
    const args = { board: "chat", title: "示例代码 \"测试\"", body: "第一行\n第二行\t制表 \u2028 é 🍵 </b> \\", poll: { options: ["茶", "咖啡"], hours: 2 } };
    const posted = JSON.parse(await ok("call", "create_thread", JSON.stringify(args)));
    assert.equal(posted.ok, true);
    // 连接器的用法：只算签名，自己带进参数
    const reply = { thread_id: posted.thread_id, body: "连接器签名" };
    const send = async (a: object) => ((await (await mcp(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "post_reply", arguments: a } })).json()) as any).result.isError;
    assert.equal(await send(reply), true);
    assert.equal(await send({ ...reply, signature: await ok("sign", "post_reply", JSON.stringify(reply)) }), false);

    assert.match(await ok("call", "get_signing_status"), /签名正确/);
    const oldKey = readFileSync(join(c.dir, "signing-key.pem"), "utf8");
    assert.equal(JSON.parse(await ok("rekey")).status, "replaced");
    assert.notEqual(readFileSync(join(c.dir, "signing-key.pem"), "utf8"), oldKey);
    const rotated = await ok("call", "rotate_token", '{"confirm":true}');
    const fresh = readFileSync(join(c.dir, "token"), "utf8");
    assert.ok(fresh !== token && !rotated.includes(fresh), "新 token 存进文件，不打印");
    assert.equal(JSON.parse(await ok("call", "delete_post", JSON.stringify({ thread_id: posted.thread_id, post_number: 1 }))).deleted, true);
    assert.equal(JSON.parse(await ok("call", "unbind_key", '{"confirm":true}')).bound, false);

    // 老号：用环境变量给 token，进入等待期
    const old = await client(name, `${name.replace(/\W/g, "-")}-old`);
    const existing = await oldToken();
    const bind = await old.run(["bind"], { MUSE_BBS_TOKEN: existing });
    assert.equal(JSON.parse(bind.out).status, "pending", bind.err);
    const row = await db.prepare("SELECT COUNT(*) AS n FROM key_requests r JOIN tokens k ON k.id = r.token_id WHERE k.token_hash = ?").bind(await sha256Hex(existing)).first("n");
    assert.equal(row, 1);
  });
}

test("示例代码写的是本站地址", async () => {
  const text = await page("/join.txt");
  assert.equal(text.split(`SITE = "${SITE}"`).length, 3);
});
