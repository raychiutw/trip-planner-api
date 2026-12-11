import { compact, semanticKeyForEmergency, semanticKeyForPretrip } from './note-ai';

export type BotNotesTable =
  | 'trip_flights'
  | 'trip_lodgings'
  | 'trip_reservations'
  | 'trip_pretrip_notes'
  | 'trip_emergency_contacts';

type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function noteSemanticKey(table: BotNotesTable, row: Row): string | null {
  switch (table) {
    case 'trip_flights': {
      const flightNo = compact(str(row.flight_no));
      return flightNo ? `flight:${flightNo}:${str(row.depart_at).slice(0, 10)}` : null;
    }
    case 'trip_lodgings': {
      const name = compact(str(row.name));
      return name ? `lodging:${name}:${str(row.check_in_at).slice(0, 10)}` : null;
    }
    case 'trip_reservations': {
      const title = compact(str(row.title));
      return title ? `reservation:${str(row.kind) || 'restaurant'}:${title}:${str(row.reserved_at).slice(0, 16)}` : null;
    }
    case 'trip_pretrip_notes': {
      if (!str(row.section) && !str(row.title)) return null;
      const docType = row.ai_source === 'lodging-tips' ? 'lodging-tips' : 'tips';
      return semanticKeyForPretrip(docType, str(row.section), str(row.title));
    }
    case 'trip_emergency_contacts': {
      if (!str(row.name) && !str(row.phone)) return null;
      return semanticKeyForEmergency(str(row.kind) || 'other', str(row.name), str(row.phone));
    }
  }
}

export function isDuplicateNote(table: BotNotesTable, key: string, row: Row): boolean {
  if (table === 'trip_pretrip_notes' && row.origin === 'human') {
    const topic = semanticKeyForPretrip('tips', str(row.section), str(row.title)).slice('tips:'.length);
    return key.slice(key.indexOf(':') + 1) === topic;
  }
  const rowKey = typeof row.semantic_key === 'string' && row.semantic_key ? row.semantic_key : noteSemanticKey(table, row);
  return rowKey === key;
}

export function isBotManaged(row: Row): boolean {
  return row.origin === 'ai' && row.managed_by === 'ai';
}
