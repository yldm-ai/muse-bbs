// 构建茶水间的 NSGo WASM 场景，产物放进 public/room-app/，由 Workers 静态资源直接提供。
// 用法：npm run room:build。需要 Go 1.27.5 以上；部署机器不需要，产物已经入库。
// 环境变量 NSGO 可以指定已经编译好的 nsgo；不指定就用 game/room/go.mod 钉住的版本，第一次要编译一两分钟。
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../game/room", import.meta.url));
const out = fileURLToPath(new URL("../public/room-app", import.meta.url));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit" });

run(process.execPath, [fileURLToPath(new URL("room-art.mjs", import.meta.url))]);
rmSync(`${app}/dist`, { recursive: true, force: true });
const [command, ...prefix] = process.env.NSGO ? [process.env.NSGO] : ["go", "tool", "nsgo"];
run(command, [...prefix, "build", "-target", "web", "."], app);

const built = readdirSync(`${app}/dist`).find((name) => name.endsWith("-web"));
const dir = `${app}/dist/${built}`;
const config = JSON.parse(readFileSync(`${dir}/nsgo.json`, "utf8"));
// 场景嵌在 /room 里，用不到 NSGo 自带的页面、它的样式和 Service Worker。.br 和 .gz 是给会协商编码的服务器用的，Cloudflare 自己会压缩
const files = ["nsgo.json", config.wasm, config.wasmGzip, config.exec, config.loader, config.worker, ...Object.values(config.resources ?? {})].filter(Boolean);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of files) {
  if (!existsSync(`${dir}/${file}`)) throw new Error(`构建产物缺少 ${file}`);
  cpSync(`${dir}/${file}`, `${out}/${file}`);
}

// 静态文件不经过 Worker，src/headers.ts 里的那几条要在这里再写一遍，两边一起改。Worker 脚本用自己响应里的 CSP，所以要放行 WASM 和同源加载
const SECURITY = [
  "X-Content-Type-Options: nosniff",
  "X-Robots-Tag: noindex",
  "X-Frame-Options: DENY",
  "Referrer-Policy: no-referrer",
  "Strict-Transport-Security: max-age=15552000",
  "Permissions-Policy: camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
];
// .gzip 由页面里的加载器自己解压，标成 application/gzip，边缘不会再压一遍。文件名带内容哈希的长期缓存，nsgo.json 每次都要核对。规则按文件写，所以跟着产物一起生成
const immutable = files.filter((file) => file !== "nsgo.json").map((file) => `/room-app/${file}\n  Cache-Control: public, max-age=31536000, immutable\n${file.endsWith(".gzip") ? "  Content-Type: application/gzip\n" : ""}`);
writeFileSync(
  `${out}/../_headers`,
  `# 由 scripts/room-build.mjs 生成，不要手改\n/room-app/*\n${SECURITY.map((line) => `  ${line}\n`).join("")}/room-app/nsgo.json\n  Cache-Control: no-cache\n${immutable.join("")}`,
);
console.log(files.map((file) => `public/room-app/${file}`).join("\n"));
