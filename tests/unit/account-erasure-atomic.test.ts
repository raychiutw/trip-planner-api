/**
 * eraseUserAccount 是單一 D1 batch：末段失敗整批回滾，修復後可重試
 * （自舊入口 tests/unit/account-erasure.test.ts 的新增案例移植）。
 * 另外驗證 token／grant／challenge 都在同一批內被抹除（$.user_id 與 $.uid 兩種鍵）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from '../baseline/setup';
import { eraseUserAccount } from '../../src/lib/erasure';

describe('eraseUserAccount：atomic batch', () => {
  let db: D1Database;
  beforeAll(async () => { db = await createTestDb(); }, 60000);
  afterAll(disposeMiniflare);

  async function seedUser(id: string): Promise<void> {
    await db.prepare("INSERT INTO users (id, email, display_name, status) VALUES (?, ?, ?, 'active')").bind(id, `${id}@example.com`, id).run();
  }
  const present = async (sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).first()) !== null;

  it('末段刪除失敗會回滾整批資料（行程、oauth_models 都還在），修復後可重試', async () => {
    const uid = 'erase-retry-u';
    await seedUser(uid);
    await db.prepare('INSERT INTO trips (id, name, owner_user_id, published) VALUES (?, ?, ?, 1)').bind('erase-retry-trip', '仍在', uid).run();
    await db.prepare("INSERT INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', 'erase-retry-tok', ?, ?)")
      .bind(JSON.stringify({ user_id: uid }), Date.now() + 60000).run();
    await db.prepare(`CREATE TRIGGER erase_retry_fail BEFORE DELETE ON users
      WHEN OLD.id = '${uid}' BEGIN SELECT RAISE(ABORT, 'simulated erasure failure'); END`).run();
    try {
      await expect(eraseUserAccount(db, uid)).rejects.toThrow();
      expect(await present('SELECT 1 FROM users WHERE id = ?', uid)).toBe(true);
      expect(await present('SELECT 1 FROM trips WHERE id = ?', 'erase-retry-trip')).toBe(true);
      expect(await present("SELECT 1 FROM oauth_models WHERE id = 'erase-retry-tok'")).toBe(true);
    } finally {
      await db.prepare('DROP TRIGGER erase_retry_fail').run();
    }
    const summary = await eraseUserAccount(db, uid);
    expect(summary.tripsDeleted).toBe(1);
    expect(await present('SELECT 1 FROM users WHERE id = ?', uid)).toBe(false);
    expect(await present("SELECT 1 FROM oauth_models WHERE id = 'erase-retry-tok'")).toBe(false);
  });

  it('oauth_models：$.user_id（token、consent）與 $.uid（challenge、session）都清掉，別人的不動', async () => {
    await seedUser('erase-scope-a'); await seedUser('erase-scope-b');
    const put = (name: string, id: string, payload: object) =>
      db.prepare('INSERT INTO oauth_models (name, id, payload, expires_at) VALUES (?, ?, ?, ?)').bind(name, id, JSON.stringify(payload), Date.now() + 60000).run();
    await put('AccessToken', 'scope-a-at', { user_id: 'erase-scope-a', grantId: 'g' });
    await put('Consent', 'scope-a-consent', { user_id: 'erase-scope-a' });
    await put('AccountDeleteChallenge', 'scope-a-ch', { uid: 'erase-scope-a', status: 'verified' });
    await put('AccessToken', 'scope-b-at', { user_id: 'erase-scope-b', grantId: 'g2' });
    await put('AccountDeleteChallenge', 'scope-b-ch', { uid: 'erase-scope-b', status: 'verified' });
    const summary = await eraseUserAccount(db, 'erase-scope-a');
    expect(summary.tablesCleared['oauth_models']).toBe(3);
    for (const id of ['scope-a-at', 'scope-a-consent', 'scope-a-ch']) expect(await present('SELECT 1 FROM oauth_models WHERE id = ?', id), id).toBe(false);
    for (const id of ['scope-b-at', 'scope-b-ch']) expect(await present('SELECT 1 FROM oauth_models WHERE id = ?', id), id).toBe(true);
  });

  it('擁有的行程的分帳設定也顯式刪除', async () => {
    const uid = 'erase-expense-u';
    await seedUser(uid);
    await db.prepare('INSERT INTO trips (id, name, owner_user_id) VALUES (?, ?, ?)').bind('erase-expense-trip', 'T', uid).run();
    await db.prepare("INSERT INTO trip_expense_settings (trip_id, travel_currencies) VALUES ('erase-expense-trip', '[\"JPY\"]')").run();
    const summary = await eraseUserAccount(db, uid);
    expect(summary.tablesCleared['trip_expense_settings']).toBe(1);
    expect(await present("SELECT 1 FROM trip_expense_settings WHERE trip_id = 'erase-expense-trip'")).toBe(false);
  });

  it('擁有的行程的分帳成員與支出顯式刪除；在別人行程裡的分帳成員只取消對應、建立者與修改者清空', async () => {
    const uid = 'erase-ledger-u';
    const other = 'erase-ledger-other';
    await seedUser(uid); await seedUser(other);
    await db.prepare('INSERT INTO trips (id, name, owner_user_id) VALUES (?, ?, ?), (?, ?, ?)').bind('erase-ledger-mine', 'M', uid, 'erase-ledger-theirs', 'T', other).run();
    await db.prepare(`INSERT INTO trip_expense_members (id, trip_id, name, user_id, created_by, updated_by) VALUES
      ('elm-1', 'erase-ledger-mine', '我', ?, ?, ?), ('elm-2', 'erase-ledger-theirs', '我', ?, ?, ?), ('elm-3', 'erase-ledger-theirs', '他', ?, ?, ?)`)
      .bind(uid, uid, uid, uid, uid, uid, other, other, other).run();
    await db.prepare(`INSERT INTO trip_expenses (id, trip_id, currency, amount, payer_id, split_method, splits, created_by, updated_by) VALUES
      ('ele-1', 'erase-ledger-mine', 'TWD', 1, 'elm-1', 'equal', '[]', ?, ?), ('ele-2', 'erase-ledger-theirs', 'TWD', 1, 'elm-2', 'equal', '[]', ?, ?)`)
      .bind(uid, uid, uid, other).run();
    const summary = await eraseUserAccount(db, uid);
    expect(summary.tablesCleared['trip_expense_members']).toBe(1);
    expect(summary.tablesCleared['trip_expenses']).toBe(1);
    expect(await present("SELECT 1 FROM trip_expense_members WHERE id = 'elm-1'")).toBe(false);
    expect(await db.prepare("SELECT name, user_id, created_by, updated_by FROM trip_expense_members WHERE id = 'elm-2'").first()).toEqual({ name: '我', user_id: null, created_by: null, updated_by: null });
    expect(await db.prepare("SELECT user_id FROM trip_expense_members WHERE id = 'elm-3'").first()).toEqual({ user_id: other });
    expect(await db.prepare("SELECT created_by, updated_by FROM trip_expenses WHERE id = 'ele-2'").first()).toEqual({ created_by: null, updated_by: other });
    expect(summary.tablesCleared['trip_expense_members(unlinked)']).toBe(1);
  });

  it('擁有的行程的還款顯式刪除；在別人行程裡的還款保留、建立者與修改者清空', async () => {
    const uid = 'erase-repay-u';
    const other = 'erase-repay-other';
    await seedUser(uid); await seedUser(other);
    await db.prepare('INSERT INTO trips (id, name, owner_user_id) VALUES (?, ?, ?), (?, ?, ?)').bind('erase-repay-mine', 'M', uid, 'erase-repay-theirs', 'T', other).run();
    await db.prepare(`INSERT INTO trip_expense_repayments (id, trip_id, currency, amount, from_id, to_id, date, created_by, updated_by) VALUES
      ('erp-1', 'erase-repay-mine', 'TWD', 1, 'a', 'b', '2027-01-01', ?, ?), ('erp-2', 'erase-repay-theirs', 'TWD', 1, 'a', 'b', '2027-01-01', ?, ?)`)
      .bind(uid, uid, uid, other).run();
    const summary = await eraseUserAccount(db, uid);
    expect(summary.tablesCleared['trip_expense_repayments']).toBe(1);
    expect(await present("SELECT 1 FROM trip_expense_repayments WHERE id = 'erp-1'")).toBe(false);
    expect(await db.prepare("SELECT created_by, updated_by FROM trip_expense_repayments WHERE id = 'erp-2'").first()).toEqual({ created_by: null, updated_by: other });
  });

  it('刪不存在的 user 不炸（冪等）', async () => {
    await expect(eraseUserAccount(db, 'no-such-user')).resolves.toBeTruthy();
  });
});
