import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

describe('0116 分帳成員與分帳設定的 Bot 來源', () => {
  it('既有的分帳成員與分帳設定保留，Bot 來源四欄都是 NULL', () => {
    d1 = createD1({ through: 115 });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('t1', 't1', 'u1', 'T', 'JP')").run();
    raw.prepare("INSERT INTO trip_expense_members (id, trip_id, name, created_by, updated_by) VALUES ('m1', 't1', '阿明', 'u1', 'u1')").run();
    raw.prepare("INSERT INTO trip_expense_settings (trip_id, travel_currencies, version) VALUES ('t1', '[\"JPY\"]', 1)").run();
    d1.applyMigrationsAfter(115);
    const cols = 'name, created_by_bot_name, created_by_credential_id, updated_by_bot_name, updated_by_credential_id';
    expect(raw.prepare(`SELECT ${cols} FROM trip_expense_members`).all()).toEqual([
      { name: '阿明', created_by_bot_name: null, created_by_credential_id: null, updated_by_bot_name: null, updated_by_credential_id: null },
    ]);
    expect(raw.prepare(`SELECT ${cols.replace('name', 'travel_currencies')} FROM trip_expense_settings`).all()).toEqual([
      { travel_currencies: '["JPY"]', created_by_bot_name: null, created_by_credential_id: null, updated_by_bot_name: null, updated_by_credential_id: null },
    ]);
  });
});
