import { AppError } from '../errors';

export function parseExpectedVersion(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new AppError('DATA_VALIDATION', 'expectedVersion 必須為非負整數');
  }
  return raw;
}

/** 行程資料與天的結構（增刪、平移）共用的版本；寫入前先取得下一版，不符就不寫。 */
export async function claimTripVersion(db: D1Database, tripId: string, expected: number | null): Promise<number> {
  const row = await db
    .prepare(`UPDATE trips SET version = version + 1, updated_at = CURRENT_TIMESTAMP
              WHERE id = ?${expected === null ? '' : ' AND version = ?'} RETURNING version`)
    .bind(...(expected === null ? [tripId] : [tripId, expected]))
    .first<{ version: number }>();
  if (row) return row.version;
  const current = await db.prepare('SELECT version FROM trips WHERE id = ?').bind(tripId).first<{ version: number }>();
  if (!current) throw new AppError('DATA_NOT_FOUND', '找不到該行程');
  throw new AppError('STALE_ENTRY', `expected version ${expected}, current ${current.version}`);
}
