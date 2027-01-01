/**
 * 套完全部 migrations 的資料庫快照。
 * 整輪測試由 global-setup.ts 建一次，createD1() 還原它；這裡不 import vitest，兩邊才能共用。
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type Migration = { num: number; name: string; sql: string };
/** file：快照檔；fingerprint：建快照當下的 migrations 指紋。 */
export type SavedSnapshot = { file: string; fingerprint: string };

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

/** 目錄內的 migrations，按編號排序。 */
export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return fs.readdirSync(dir).filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()
    .map((name) => ({ num: Number(name.slice(0, 4)), name, sql: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

/** 依序套用；失敗時錯誤訊息帶檔名，否則 globalSetup 只會印出一句 SQL 錯誤。 */
export function applyMigrations(raw: DatabaseSync, migrations: Migration[]): void {
  for (const m of migrations) {
    try {
      raw.exec(m.sql);
    } catch (e) {
      throw new Error(`migration ${m.name} 套用失敗：${(e as Error).message}`, { cause: e });
    }
  }
}

function buildSnapshot(migrations: Migration[]): Uint8Array {
  const raw = new DatabaseSync(':memory:');
  try {
    applyMigrations(raw, migrations);
    return raw.serialize();
  } finally {
    raw.close();
  }
}

/** 檔名與內容都算進去：新增、刪除、改名、改內容都會換指紋。 */
function fingerprintOf(migrations: Migration[]): string {
  return createHash('sha256').update(JSON.stringify(migrations.map((m) => [m.name, m.sql]))).digest('hex');
}

export function saveSnapshot(file: string, migrations: Migration[] = readMigrations()): SavedSnapshot {
  fs.writeFileSync(file, buildSnapshot(migrations));
  return { file, fingerprint: fingerprintOf(migrations) };
}

/**
 * 讀回快照。migrations 在建快照之後變過（watch 模式不會重跑 globalSetup）就當場重建，不用過期的。
 */
export function loadSnapshot(saved: SavedSnapshot, migrations: Migration[] = readMigrations()): Uint8Array {
  return saved.fingerprint === fingerprintOf(migrations) ? fs.readFileSync(saved.file) : buildSnapshot(migrations);
}
