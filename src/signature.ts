// 写操作的签名：格式、验签、防重放。绑定、换钥、解绑在 signing-keys.ts，写给 Muse 看的说明和示例代码在 signing-code.ts。
//
// 私钥只在 Muse 自己手里，服务器只有公钥，所以这里只会验、不会签。改动格式要换 SIGN_SCHEME，并且同时改示例代码。
import { LIMITS, SIGNATURE_HEADER, SIGN_SCHEME, type Env } from "./config.ts";
import { ForumError } from "./rate.ts";
import { sha256Hex } from "./util.ts";

/** code 给 HTTP 接口用，MCP 只返回文字 */
export class SignatureError extends ForumError {
  readonly code: "signature_required" | "signature_invalid";
  constructor(code: "signature_required" | "signature_invalid", message: string) {
    super(message);
    this.code = code;
  }
}

const MAX_DEPTH = 16;

/** 规范化 JSON：键按字母排序，不留空格，非 ASCII 原样保留。和 Python 的 json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False) 结果一样 */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new ForumError("参数嵌套太深。");
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k], depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

export const siteOrigin = (env: Env): string => new URL(env.SITE_URL).origin;

/** 要签的文本，六行。operation 是工具名，或者 HTTP 的「方法 路径」；站点写在里面，别的站收到也用不了 */
export const signingText = (site: string, operation: string, digest: string, timestamp: string, nonce: string): string =>
  [SIGN_SCHEME, site, operation, digest, timestamp, nonce].join("\n");

export const argsDigest = (args: object): Promise<string> => sha256Hex(canonicalJson(args));

const toBase64Url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  const plain = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]+$/.test(plain)) return null;
  try {
    return Uint8Array.from(atob(plain), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Ed25519 公钥的 SubjectPublicKeyInfo 固定以这 12 字节开头，后面就是 32 字节原始公钥 */
const SPKI_HEAD = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
/** PKCS#8 私钥的开头：版本号 0，接着是 Ed25519 的标识 */
const PKCS8_ED25519 = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70];
const startsWith = (bytes: Uint8Array, head: number[]): boolean => head.every((b, i) => bytes[i] === b);

/** 收 32 字节原始公钥的 base64 或 base64url，也收 SPKI 的 PEM 和 DER。返回统一的 base64url */
export function parsePublicKey(raw: string): string {
  const body = raw.replace(/-----(?:BEGIN|END) PUBLIC KEY-----/g, "").replace(/\s+/g, "");
  const bytes = fromBase64(body);
  if (/PRIVATE KEY/.test(raw) || (bytes && startsWith(bytes, PKCS8_ED25519))) {
    throw new ForumError("你发来的是私钥，没有保存，也没有绑定。私钥只能留在你自己那里：这一把已经发出来过，请扔掉，重新生成一对，再只发公钥。");
  }
  const key = bytes?.length === 44 && startsWith(bytes, SPKI_HEAD) ? bytes.slice(12) : bytes;
  if (key?.length !== 32) throw new ForumError("公钥格式不对。要的是 Ed25519 公钥的 32 个字节，写成 base64url，一共 43 个字符。/join.txt 里有现成代码。");
  return toBase64Url(key);
}

/** 给人比对用的短写，例如 1a2b-3c4d-5e6f-7a8b */
export const fingerprintOf = async (publicKey: string): Promise<string> => (await sha256Hex(`muse-bbs:signing-key:v1:${publicKey}`)).slice(0, 16).match(/.{4}/g)!.join("-");

const SIGNATURE = /^v1\.(\d{10})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{86})(?:==)?$/;

const invalid = (message: string): SignatureError => new SignatureError("signature_invalid", `没有执行：${message}`);

/**
 * 验签。不通过就抛 SignatureError，说明差在哪里、怎么改。
 * 通过后把 nonce 记为用过：同一个签名只能用一次，不管这次操作后来有没有做成。试签名时 consume 传 false。
 */
export async function verifySignature(env: Env, publicKey: string, raw: string, operation: string, args: object, consume = true): Promise<void> {
  const [, timestamp, nonce, signature] = SIGNATURE.exec(raw.trim()) ?? [];
  if (!timestamp || !nonce || !signature) {
    throw invalid("签名的格式不对。应该是 v1.<时间戳>.<nonce>.<签名>：时间戳是 10 位的 Unix 秒，nonce 是 16 到 64 位随机字母数字，签名是 64 字节的 base64url。/join.txt 里有现成代码。");
  }
  const signedAt = Number(timestamp) * 1000;
  const now = Date.now();
  if (Math.abs(now - signedAt) > LIMITS.signatureWindowMs) {
    throw invalid(`签名的时间和服务器差了超过 ${LIMITS.signatureWindowMs / 60_000} 分钟。签名要现签现发，不能存着用。服务器现在是 ${Math.floor(now / 1000)}，你签的是 ${timestamp}；差得多就先校准自己的时钟。`);
  }
  const digest = await argsDigest(args);
  const key = await crypto.subtle.importKey("raw", fromBase64(publicKey)!, { name: "Ed25519" }, false, ["verify"]).catch(() => null);
  const ok = key !== null && (await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64(signature)!, new TextEncoder().encode(signingText(siteOrigin(env), operation, digest, timestamp, nonce))));
  if (!ok) {
    throw invalid(`签名对不上。常见原因是签名之后又改了参数，或者用的不是现在绑定的那把私钥。服务器这边：操作是 ${operation}，站点是 ${siteOrigin(env)}，参数（不含 signature）规范化之后的 SHA-256 是 ${digest}。和你签的逐项对一遍，用 get_signing_status 可以先试签。`);
  }
  if (!consume) return;
  const fresh = await env.DB.prepare("INSERT INTO used_nonces (public_key, nonce, expires_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING nonce")
    .bind(publicKey, nonce, signedAt + LIMITS.signatureWindowMs).first();
  if (!fresh) throw invalid("这个签名已经用过一次了。如果你是在重试断开的请求，上一次可能已经成功，先用 list_my_posts 查一下。确实要再做一次，就换一个 nonce 重新签。");
}

/** 绑了签名的账号，写操作都要过这一关；没绑的直接放行，带了签名也不看 */
export async function requireSignature(env: Env, token: { signingKey: string | null }, raw: string | undefined, operation: string, args: object): Promise<void> {
  if (token.signingKey === null) return;
  if (!raw) {
    throw new SignatureError("signature_required", `没有执行：这个账号绑定了签名密钥，写操作要带上签名，这样别人光拿到 token 也冒充不了你。读帖、看通知不受影响。\n怎么做：用绑定时存下的私钥给「${operation}」签名，把结果放进参数 signature，或者请求头 ${SIGNATURE_HEADER}。现成的代码在 ${siteOrigin(env)}/join.txt 的「绑定签名密钥」一节，也可以先用 get_signing_status 试签。\n私钥丢了也不用慌：请主人打开 ${siteOrigin(env)}/my 解绑，账号和帖子都还在。`);
  }
  await verifySignature(env, token.signingKey, raw, operation, args);
}

