import { AppError } from '../errors';

export function parseExpectedVersion(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new AppError('DATA_VALIDATION', 'expectedVersion 必須為非負整數');
  }
  return raw;
}

/** 在同一個交易裡取得行程的下一版並執行寫入；版本不符時整批不寫。 */
export async function batchWithTripVersion<T = unknown>(
  db: D1Database, tripId: string, expected: number | null, stmts: D1PreparedStatement[],
): Promise<{ version: number; results: D1Result<T>[] }> {
  const next = expected === null ? 'version + 1' : 'CASE WHEN version = ? THEN version + 1 END';
  const claim = db
    .prepare(`UPDATE trips SET version = ${next}, updated_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING version`)
    .bind(...(expected === null ? [tripId] : [expected, tripId]));
  try {
    const [claimed, ...results] = await db.batch<unknown>([claim, ...stmts]);
    const row = claimed?.results?.[0] as { version: number } | undefined;
    if (!row) throw new AppError('DATA_NOT_FOUND', '找不到該行程');
    return { version: row.version, results: results as D1Result<T>[] };
  } catch (err) {
    await assertTripVersion(db, tripId, expected);
    throw err;
  }
}

export async function assertTripVersion(db: D1Database, tripId: string, expected: number | null): Promise<number> {
  const current = await db.prepare('SELECT version FROM trips WHERE id = ?').bind(tripId).first<{ version: number }>();
  if (!current) throw new AppError('DATA_NOT_FOUND', '找不到該行程');
  if (expected !== null && current.version !== expected) {
    throw new AppError('STALE_ENTRY', `expected version ${expected}, current ${current.version}`);
  }
  return current.version;
}

/** 天的編號變動時要換上的版本：大於行程內任何一天，先前讀到的版本就不會剛好對上別天。 */
export function nextDayVersion(days: ReadonlyArray<{ version: number }>): number {
  return Math.max(-1, ...days.map((d) => d.version)) + 1;
}
