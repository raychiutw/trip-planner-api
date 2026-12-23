/**
 * 存取權杖的字串格式（純運算，不碰 DB）：`tripline_pat_` ＋ base62(32 bytes) ＋ base62(CRC32)。
 * 參考 GitHub secret scanning 夥伴計畫的建議：唯一前綴＋高熵隨機值＋32 位元 checksum。
 */

export const ACCESS_TOKEN_PREFIX = 'tripline_pat_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 隨機段固定 32 bytes（256 bits），以 base62 表示最多 43 字元；CRC32 最多 6 字元。都左補 0 成固定長度。 */
const RANDOM_BYTES = 32;
const RANDOM_LEN = 43;
const CHECKSUM_LEN = 6;
const TOKEN_RE = new RegExp(`^${ACCESS_TOKEN_PREFIX}([0-9A-Za-z]{${RANDOM_LEN}})([0-9A-Za-z]{${CHECKSUM_LEN}})$`);

function toBase62(n: bigint, width: number): string {
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)]! + out;
    n /= 62n;
  }
  return out.padStart(width, '0');
}

/** 存取權杖的隨機段：32 bytes 隨機值的 base62（固定 43 字元）。長度固定，TOKEN_RE 才能驗格式。 */
export function generateRandomBase62(): string {
  const bytes = new Uint8Array(RANDOM_BYTES);
  crypto.getRandomValues(bytes);
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return toBase62(n, RANDOM_LEN);
}

let CRC_TABLE: Uint32Array | undefined;
function crc32(input: string): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(input)) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function crc32Base62(input: string): string {
  return toBase62(BigInt(crc32(input)), CHECKSUM_LEN);
}

/** 只看前綴：用來把存取權杖從其他 Bearer token 分流（例如在 /api/* 直接拒絕，不必查 oauth_models）。 */
export function looksLikeAccessToken(token: string): boolean {
  return token.startsWith(ACCESS_TOKEN_PREFIX);
}

/** 前綴、長度、字元集與 checksum 都正確。 */
export function isWellFormedAccessToken(token: string): boolean {
  const m = TOKEN_RE.exec(token);
  return !!m && crc32Base62(m[1]!) === m[2];
}
