import { createHash } from 'node:crypto';
import { HASHED_ID_MODELS } from '../../src/lib/oauth-token-id';

export const tokenId = (token: string): string => `h1:${createHash('sha256').update(token).digest('base64url')}`;

export const storedId = (name: string, id: string): string => (HASHED_ID_MODELS.has(name) ? tokenId(id) : id);
