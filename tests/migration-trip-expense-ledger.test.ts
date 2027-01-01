import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const tableSql = (raw: ReturnType<typeof createD1>['raw'], table: string) =>
  (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;

const fks = (raw: ReturnType<typeof createD1>['raw'], table: string) =>
  raw.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string; from: string; on_delete: string }[];

describe('0115 分帳成員與支出', () => {
  it('兩張表都不用 CHECK 寫死幣別、分類、分攤方式；既有行程套用後沒有任何資料列', () => {
    d1 = createD1({ through: 114 });
    d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    d1.raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('t1', 't1', 'u1', 'T', 'JP')").run();
    d1.applyMigrationsAfter(114);
    for (const table of ['trip_expense_members', 'trip_expenses']) {
      const sql = tableSql(d1.raw, table);
      expect(sql, table).toBeDefined();
      expect(sql, table).not.toMatch(/\bCHECK\b/i);
      expect(d1.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
    }
  });

  it('隨行程刪除（ON DELETE CASCADE）；指向 users 的外鍵一律 ON DELETE SET NULL', () => {
    d1 = createD1({ through: Infinity });
    for (const table of ['trip_expense_members', 'trip_expenses']) {
      const list = fks(d1.raw, table);
      expect(list.find((f) => f.table === 'trips')?.on_delete, table).toBe('CASCADE');
      const toUsers = list.filter((f) => f.table === 'users');
      expect(toUsers.length, table).toBeGreaterThan(0);
      for (const f of toUsers) expect(f.on_delete, `${table}.${f.from}`).toBe('SET NULL');
    }
  });

  it('同一趟行程裡一個帳號最多對應一位分帳成員；沒有對應帳號的成員不受限', () => {
    d1 = createD1({ through: Infinity });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title) VALUES ('t1', 't1', 'u1', 'T'), ('t2', 't2', 'u1', 'T')").run();
    raw.prepare("INSERT INTO trip_expense_members (id, trip_id, name, user_id) VALUES ('m1', 't1', 'A', 'u1'), ('m2', 't2', 'A', 'u1'), ('m3', 't1', 'B', NULL), ('m4', 't1', 'C', NULL)").run();
    expect(() => raw.prepare("INSERT INTO trip_expense_members (id, trip_id, name, user_id) VALUES ('m5', 't1', 'D', 'u1')").run()).toThrow(/UNIQUE/);
  });

  it('帳號刪除時成員的對應與建立者、修改者變成 NULL，資料列保留', () => {
    d1 = createD1({ through: Infinity });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('c', 'c@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title) VALUES ('t1', 't1', 'owner', 'T')").run();
    raw.prepare("INSERT INTO trip_expense_members (id, trip_id, name, user_id, created_by, updated_by) VALUES ('m1', 't1', 'C', 'c', 'c', 'c')").run();
    raw.prepare(`INSERT INTO trip_expenses (id, trip_id, currency, amount, payer_id, split_method, splits, created_by, updated_by)
      VALUES ('e1', 't1', 'JPY', 100, 'm1', 'equal', '[{"memberId":"m1"}]', 'c', 'c')`).run();
    raw.prepare("DELETE FROM users WHERE id = 'c'").run();
    expect(raw.prepare("SELECT user_id, created_by, updated_by FROM trip_expense_members WHERE id = 'm1'").get()).toEqual({ user_id: null, created_by: null, updated_by: null });
    expect(raw.prepare("SELECT created_by, updated_by FROM trip_expenses WHERE id = 'e1'").get()).toEqual({ created_by: null, updated_by: null });
  });
});
