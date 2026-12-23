import { sha256Base64Url } from './crypto';

export const TOKEN_ID_PREFIX = 'h1:';

export const HASHED_ID_MODELS: ReadonlySet<string> = new Set([
  'AccessToken',
  'RefreshToken',
  'AuthorizationCode',
  'PasswordReset',
  'EmailVerification',
]);

const STORED_SHAPE = /^h\d+:/;

export async function hashedTokenId(token: string): Promise<string | null> {
  if (STORED_SHAPE.test(token)) return null;
  return TOKEN_ID_PREFIX + (await sha256Base64Url(token));
}
