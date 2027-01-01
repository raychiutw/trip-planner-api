import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

describe('0116 還款', () => {
  it('不用 CHECK 寫死幣別；既有行程套用後沒有任何資料列', () => {
    d1 = createD1({ through: 115 });
    d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    d1.raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('t1', 't1', 'u1', 'T', 'JP')").run();
    d1.applyMigrationsAfter(115);
    const sql = (d1.raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trip_expense_repayments'").get() as { sql: string } | undefined)?.sql;
    expect(sql).toBeDefined();
    expect(sql).not.toMatch(/\bCHECK\b/i);
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM trip_expense_repayments').get()).toEqual({ n: 0 });
  });

  it('隨行程刪除；帳號刪除時建立者、修改者變成 NULL，資料列保留', () => {
    d1 = createD1({ through: Infinity });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('c', 'c@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title) VALUES ('t1', 't1', 'owner', 'T'), ('t2', 't2', 'owner', 'T')").run();
    raw.prepare(`INSERT INTO trip_expense_repayments (id, trip_id, currency, amount, from_id, to_id, date, created_by, updated_by)
      VALUES ('r1', 't1', 'JPY', 100, 'm1', 'm2', '2027-03-01', 'c', 'c'), ('r2', 't2', 'TWD', 5, 'm1', 'm2', '2027-03-01', 'owner', 'owner')`).run();
    raw.prepare("DELETE FROM users WHERE id = 'c'").run();
    expect(raw.prepare("SELECT created_by, updated_by FROM trip_expense_repayments WHERE id = 'r1'").get()).toEqual({ created_by: null, updated_by: null });
    raw.prepare("DELETE FROM trips WHERE id = 't2'").run();
    expect(raw.prepare('SELECT id FROM trip_expense_repayments').all()).toEqual([{ id: 'r1' }]);
  });
});
