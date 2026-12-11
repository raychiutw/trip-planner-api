/**
 * #114：測試夾具用。秘密型 oauth_models（AccessToken／RefreshToken／AuthorizationCode／PasswordReset／EmailVerification）
 * 的 id 只存 `h1:` ＋ SHA-256（base64url）。直接寫 SQL 插入或查詢這些列時，用 tokenId(明文) 當 id。
 * 刻意用 node:crypto 的同步實作（跟產品碼的 crypto.subtle 是兩套），夾具可在同步的 raw.prepare() 裡用，也能交叉驗證。
 */
import { createHash } from 'node:crypto';

export const tokenId = (token: string): string => `h1:${createHash('sha256').update(token).digest('base64url')}`;

const HASHED = new Set(['AccessToken', 'RefreshToken', 'AuthorizationCode', 'PasswordReset', 'EmailVerification']);

/** model 名稱 ＋ 呼叫端看到的 id → oauth_models.id 實際存的值（秘密型 model 是雜湊，其他照原樣）。 */
export const storedId = (name: string, id: string): string => (HASHED.has(name) ? tokenId(id) : id);
