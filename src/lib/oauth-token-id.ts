/**
 * #114：秘密型 oauth_models 列的儲存 id。
 *
 * 這幾種 model 的 id 就是發給使用者的秘密（token／一次性連結），資料庫只存 `h1:` ＋ SHA-256（base64url），
 * 明文只存在於回應與持有者手上。token 有 256～384 bit 熵，單純 SHA-256 足夠（RFC 6819 §5.1.4.1.3），不加 pepper。
 *
 * 防護：送進來的值本身若長得像儲存 id（`h<數字>:` 開頭），一律視為無效，不雜湊、不查表。
 * 否則拿到資料庫內容的人只要把雜湊值當 token 送進來就能用（雖然雜湊後不會命中，但這裡明確擋掉，
 * 也替日後換演算法（h2:）預留同樣的規則）。base64url 不含 `:`，合法 token 不會被誤擋。
 */
import { sha256Base64Url } from './crypto';

export const TOKEN_ID_PREFIX = 'h1:';

/** id 只存雜湊的 model。其餘（Consent、AuthRequest、SseTicket、DPoP jti、Session…）不經這裡。 */
export const HASHED_ID_MODELS: ReadonlySet<string> = new Set([
  'AccessToken',
  'RefreshToken',
  'AuthorizationCode',
  'PasswordReset',
  'EmailVerification',
]);

const STORED_SHAPE = /^h\d+:/;

/** token 明文 → 儲存 id。`h<數字>:` 開頭（看起來是儲存值）回傳 null，呼叫端當作查無。 */
export async function hashedTokenId(token: string): Promise<string | null> {
  if (STORED_SHAPE.test(token)) return null;
  return TOKEN_ID_PREFIX + (await sha256Base64Url(token));
}
