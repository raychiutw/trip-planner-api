/**
 * 測試用 D1：node:sqlite（與 D1 同為 SQLite），內容等同套用 migrations/ 全部檔案（按編號）。
 * 預設由快照還原，每次都是獨立的新資料庫；帶 through 時才逐一套用 migration。
 * 專測 migration 的檔案要真的跑 migration 本身，套到最新時請傳 `through: Infinity`，不要省略。
 * 支援 prepare().bind().first()/all()/run() 與 batch()。
 * 取捨：同步執行，所以「併發」等同序列；真正的 D1 併發行為靠整合環境驗。
 */
import { DatabaseSync } from 'node:sqlite';
import { inject } from 'vitest';
import { applyMigrations, loadSnapshot, readMigrations } from './migrated-snapshot';

type Row = Record<string, unknown>;

/** 每個 worker（測試檔）只讀一次快照檔。 */
let snapshot: Uint8Array | undefined;

export function createD1(opts: { through?: number } = {}): { db: D1Database; raw: DatabaseSync; close: () => void; applyMigrationsAfter: (n: number) => void } {
  const raw = new DatabaseSync(':memory:');
  const { through } = opts;
  if (through === undefined) raw.deserialize((snapshot ??= loadSnapshot(inject('migratedSnapshot'))));
  else applyMigrations(raw, readMigrations().filter((m) => m.num <= through));
  /** 接著套用編號大於 n 的 migration（測試「套用當下資料庫裡已有資料」的情境）。 */
  const applyMigrationsAfter = (n: number) => applyMigrations(raw, readMigrations().filter((m) => m.num > n));
  // 真實 D1 的 LIKE／GLOB pattern 上限是 50 bytes（超過報 `LIKE or GLOB pattern too complex`），node:sqlite 預設 50000，
  // 不對齊的話測不出這類 500。migrations 內有較長的 pattern，所以套完 migrations 後才收緊；limits 屬於連線，快照不會帶著，還原後也要設。
  raw.limits.likePatternLength = 50;
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const isRead = /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
    const exec = () => {
      if (isRead) {
        const rows = raw.prepare(sql).all(...(params as never[])) as Row[];
        return { results: rows, success: true, meta: { changes: 0, last_row_id: 0, rows_read: rows.length, rows_written: 0, duration: 0 } };
      }
      const r = raw.prepare(sql).run(...(params as never[]));
      return { results: [] as Row[], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid), rows_read: 0, rows_written: Number(r.changes), duration: 0 } };
    };
    const stmt = {
      bind(...p: unknown[]) {
        // node:sqlite 會把第一個物件當成具名參數而不報錯；真實 D1 對物件、陣列與 undefined 丟 D1_TYPE_ERROR。
        const bad = p.find((v) => v === undefined || (v !== null && typeof v === 'object' && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v)));
        if (bad !== undefined || p.includes(undefined)) throw new Error(`D1_TYPE_ERROR: Type '${typeof bad}' not supported for value '${String(JSON.stringify(bad))}'`);
        params = p;
        return stmt;
      },
      async first<T = Row>(col?: string): Promise<T | null> {
        const row = raw.prepare(sql).get(...(params as never[])) as Row | undefined;
        if (!row) return null;
        return (col === undefined ? row : row[col]) as T;
      },
      async all<T = Row>() { return exec() as unknown as { results: T[] }; },
      async raw<T = unknown[]>() { return (raw.prepare(sql).all(...(params as never[])) as Row[]).map((r) => Object.values(r)) as T[]; },
      async run() { return exec(); },
      __exec: exec,
    };
    return stmt;
  };
  const batch = async (stmts: Array<{ __exec: () => unknown }>) => {
    raw.exec('BEGIN');
    try {
      const out = stmts.map((s) => s.__exec());
      raw.exec('COMMIT');
      return out;
    } catch (e) {
      raw.exec('ROLLBACK');
      throw e;
    }
  };
  const execSql = async (sql: string) => { raw.exec(sql); return { count: 1, duration: 0 }; };
  return { db: { prepare, batch, exec: execSql } as unknown as D1Database, raw, close: () => raw.close(), applyMigrationsAfter };
}
