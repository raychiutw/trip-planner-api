import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const columns = (raw: ReturnType<typeof createD1>['raw'], table: string) =>
  (raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

describe('0114 分帳設定', () => {
  it('trips 表不增加任何欄位', () => {
    d1 = createD1({ through: 113 });
    const before = columns(d1.raw, 'trips');
    d1.close();
    d1 = createD1({ through: 114 });
    expect(columns(d1.raw, 'trips')).toEqual(before);
  });

  it('分帳設定表不用 CHECK 寫死幣別；既有行程套用後沒有任何設定列', () => {
    d1 = createD1({ through: 113 });
    d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    d1.raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('t1', 't1', 'u1', 'T', 'JP')").run();
    d1.applyMigrationsAfter(113);
    const { sql } = d1.raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trip_expense_settings'").get() as { sql: string };
    expect(sql).not.toMatch(/\bCHECK\b/i);
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM trip_expense_settings').get()).toEqual({ n: 0 });
  });
});
