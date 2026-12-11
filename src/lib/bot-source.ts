import type { AuthData } from '../env';

export interface BotSource {
  name: string;
  credentialId: string;
}

export function botSourceFromAuth(auth: Pick<AuthData, 'delegated'>): BotSource | null {
  const d = auth.delegated;
  if (!d) return null;
  return { name: d.name || d.credentialId, credentialId: d.credentialId };
}
