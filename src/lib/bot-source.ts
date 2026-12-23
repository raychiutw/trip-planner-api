import type { AuthData } from '../types';

export interface BotSource {
  name: string;
  credentialId: string;
}

export interface BotSourceColumns {
  created_by_bot_name: string | null;
  created_by_credential_id: string | null;
  updated_by_bot_name: string | null;
  updated_by_credential_id: string | null;
}

const botOf = (name: string | null, credentialId: string | null): BotSource | null =>
  name !== null && credentialId !== null ? { name, credentialId } : null;

export function presentBotSource(row: BotSourceColumns | null): { createdByBot: BotSource | null; updatedByBot: BotSource | null } {
  if (!row) return { createdByBot: null, updatedByBot: null };
  return {
    createdByBot: botOf(row.created_by_bot_name, row.created_by_credential_id),
    updatedByBot: botOf(row.updated_by_bot_name, row.updated_by_credential_id),
  };
}

export function botSourceFromAuth(auth: AuthData): BotSource | null {
  const d = auth.delegated;
  if (!d) return null;
  return { name: d.name ?? d.credentialId, credentialId: d.credentialId };
}
