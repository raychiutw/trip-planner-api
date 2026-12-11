import type { AuthData } from '../types';

export interface BotSource {
  name: string;
  credentialId: string;
}

export function botSourceFromAuth(auth: AuthData): BotSource | null {
  const d = auth.delegated;
  if (!d) return null;
  return { name: d.name ?? d.credentialId, credentialId: d.credentialId };
}
