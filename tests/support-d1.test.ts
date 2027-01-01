/// <reference types="node" />
/**
 * 測試資料庫由快照還原：migration 整輪只在 tests/support/global-setup.ts 跑一次，
 * 還原出來的資料庫必須與逐一套用 migration 的結果分不出差別。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createD1 } from './support/d1';
import { loadSnapshot, readMigrations, saveSnapshot } from './support/migrated-snapshot';

const opened: Array<() => void> = [];
const open = (...args: Parameters<typeof createD1>) => {
  const d1 = createD1(...args);
  opened.push(d1.close);
  return d1;
};

afterEach(() => {
  vi.restoreAllMocks();
  while (opened.length) opened.pop()!();
});

/** 套用當下寫入的時間，兩邊必然不同，遮掉再比。 */
const maskTime = (v: unknown) => (typeof v === 'string' ? v.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, '<時間>') : v);

/** 每張表的全部資料列。 */
function dump(raw: DatabaseSync) {
  const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [
    name,
    raw.prepare(`SELECT * FROM "${name}"`).all().map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, maskTime(v)]))),
  ]));
}

/** 影響寫入與查詢語意的連線／檔案設定。 */
const PRAGMAS = ['foreign_keys', 'defer_foreign_keys', 'ignore_check_constraints', 'recursive_triggers', 'legacy_alter_table',
  'writable_schema', 'trusted_schema', 'case_sensitive_like', 'encoding', 'journal_mode', 'synchronous', 'locking_mode', 'auto_vacuum',
  'page_size', 'user_version', 'application_id'];
const pragmas = (raw: DatabaseSync) => Object.fromEntries(PRAGMAS.map((p) => [p, raw.prepare(`PRAGMA ${p}`).all()]));

describe('createD1()', () => {
  it('不重跑 migration；帶 through 時才真的逐一套用', () => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    open();
    expect(exec).not.toHaveBeenCalled();
    open({ through: 3 });
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('schema、migration 寫入的資料與 PRAGMA 都和逐一套用相同', () => {
    const restored = open().raw;
    const migrated = open({ through: Infinity }).raw;
    const schema = (raw: DatabaseSync) => raw.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY rowid').all();
    expect(schema(migrated).length).toBeGreaterThan(0);
    expect(schema(restored)).toEqual(schema(migrated));
    expect(dump(restored)).toEqual(dump(migrated));
    expect(pragmas(restored)).toEqual(pragmas(migrated));
    expect(restored.limits.likePatternLength).toBe(50);
  });

  it('外鍵約束真的會擋，不只是 PRAGMA 顯示開啟', () => {
    expect(() => open().raw.exec("INSERT INTO trip_days (trip_id, day_num) VALUES ('不存在', 1)")).toThrow(/FOREIGN KEY/);
  });

  it('每次都是獨立的新資料庫：資料與 schema 的改動都不外洩', () => {
    const before = open().raw;
    const a = open().raw;
    a.exec("DELETE FROM app_settings; CREATE TABLE leaked (id INTEGER)");
    for (const other of [before, open().raw]) {
      expect(other.prepare('SELECT COUNT(*) AS n FROM app_settings').get()!.n).toBeGreaterThan(0);
      expect(other.prepare("SELECT name FROM sqlite_schema WHERE name = 'leaked'").all()).toEqual([]);
    }
  });
});

describe('快照不會過期', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tables = (bytes: Uint8Array) => {
    const raw = new DatabaseSync(':memory:');
    raw.deserialize(bytes);
    const names = raw.prepare('SELECT name FROM sqlite_schema ORDER BY name').all().map((r) => r.name);
    raw.close();
    return names;
  };

  it.each([
    ['沒有變動', () => {}, ['a']],
    ['新增檔案', () => fs.writeFileSync(path.join(dir, '0002_b.sql'), 'CREATE TABLE b (id);'), ['a', 'b']],
    ['改了內容', () => fs.writeFileSync(path.join(dir, '0001_a.sql'), 'CREATE TABLE c (id);'), ['c']],
  ] as const)('建好之後 migrations %s', (_, change, expected) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-'));
    fs.writeFileSync(path.join(dir, '0001_a.sql'), 'CREATE TABLE a (id);');
    const saved = saveSnapshot(path.join(dir, 'snapshot.sqlite'), readMigrations(dir));
    change();
    expect(tables(loadSnapshot(saved, readMigrations(dir)))).toEqual(expected);
  });

  it('migration 有錯時指出是哪個檔案', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-'));
    fs.writeFileSync(path.join(dir, '0001_bad.sql'), 'BROKEN;');
    expect(() => saveSnapshot(path.join(dir, 'snapshot.sqlite'), readMigrations(dir))).toThrow(/0001_bad\.sql.*syntax error/);
  });
});
