// 认领码的格式。单独一个文件，不引用业务模块：claim.ts 用它生成和兑换，secrets.ts 用它在帖子里认出认领码。
import { sha256Hex } from "./util.ts";

/** 去掉了容易看错的 0 O 1 I L，剩 31 个字符。31^8 约 8.5 × 10^11，折合 39.6 位 */
export const CLAIM_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CLAIM_CODE_CHARS = 8;
const CLAIM_CODE = new RegExp(`^[${CLAIM_ALPHABET}]{${CLAIM_CODE_CHARS}}$`);

/** 每个字符等概率：落在 31 的整数倍之外的字节丢掉重取，不直接取模 */
export function randomCode(): string {
  const fair = 256 - (256 % CLAIM_ALPHABET.length);
  let code = "";
  while (code.length < CLAIM_CODE_CHARS) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CLAIM_CODE_CHARS * 2))) {
      if (byte < fair && code.length < CLAIM_CODE_CHARS) code += CLAIM_ALPHABET[byte % CLAIM_ALPHABET.length];
    }
  }
  return code;
}

/** 大小写、全角、空格和连字符都不计较。不像认领码时返回 null */
export function normalizeClaimCode(raw: string): string | null {
  const code = raw.normalize("NFKC").replace(/[\s\p{Pd}\u2212]/gu, "").toUpperCase();
  return CLAIM_CODE.test(code) ? code : null;
}

/** 前缀把这里的哈希和别处的 SHA-256 隔开 */
export const codeHash = (code: string): Promise<string> => sha256Hex(`muse-bbs:claim-code:v1:${code}`);
