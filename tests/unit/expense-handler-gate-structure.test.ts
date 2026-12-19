import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const HANDLERS_DIR = path.join(__dirname, '../../src/routes/handlers');
const EXPENSE_SEGMENT = /^(split|expense|ledger|settle|repayment|currenc)/i;

const FORBIDDEN: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brequireTripReadAccess\b/, reason: '已發布行程會放行非成員，改用 requireTripMemberRead' },
  { pattern: /\bhasPermission\b/, reason: '改用 requireTripMemberRead' },
  { pattern: /\bhasWritePermission\b/, reason: '改用 requireTripWrite／requireTripRoleWrite' },
  { pattern: /\btrip_permissions\b/, reason: '不在 handler 內查成員角色' },
  { pattern: /['"`]viewer['"`]/, reason: '不在 handler 內判斷角色，用 requireTripMemberRead 回傳的 canWrite' },
];

function isExpenseHandler(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((seg) => EXPENSE_SEGMENT.test(seg));
}

function findViolations(files: Array<{ relPath: string; source: string }>): string[] {
  const out: string[] = [];
  for (const { relPath, source } of files) {
    if (!isExpenseHandler(relPath)) continue;
    for (const { pattern, reason } of FORBIDDEN) {
      if (pattern.test(source)) out.push(`${relPath}: ${pattern.source}（${reason}）`);
    }
  }
  return out;
}

function listHandlerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return listHandlerFiles(full);
    return /\.ts$/.test(e.name) ? [full] : [];
  });
}

describe('分帳 handler 的權限守門', () => {
  it('辨識分帳 handler 的路徑', () => {
    expect(isExpenseHandler('trips/@id/expenses.ts')).toBe(true);
    expect(isExpenseHandler('trips/@id/expenses/@expenseId.ts')).toBe(true);
    expect(isExpenseHandler('trips/@id/split-settings.ts')).toBe(true);
    expect(isExpenseHandler('trips/@id/ledger.ts')).toBe(true);
    expect(isExpenseHandler('trips/@id/repayments/@rid.ts')).toBe(true);
    expect(isExpenseHandler('currencies.ts')).toBe(true);
    expect(isExpenseHandler('trips/@id/days.ts')).toBe(false);
    expect(isExpenseHandler('trips/@id/notes/emergency.ts')).toBe(false);
  });

  it('擋下沿用 requireTripReadAccess 或在 handler 內自行判斷權限的分帳 handler', () => {
    const bad = (source: string) => findViolations([{ relPath: 'trips/@id/expenses.ts', source }]);
    expect(bad("import { requireTripReadAccess } from '../../../lib/permissions';")).toHaveLength(1);
    expect(bad('if (!(await hasWritePermission(db, auth, id))) throw new AppError("PERM_DENIED");')).toHaveLength(1);
    expect(bad('const ok = await hasPermission(db, auth, id);')).toHaveLength(1);
    expect(bad("db.prepare('SELECT role FROM trip_permissions WHERE user_id = ?')")).toHaveLength(1);
    expect(bad("if (access.role === 'viewer') throw new AppError('PERM_DENIED');")).toHaveLength(1);
    expect(bad('const access = await requireTripMemberRead(db, auth, id);\nawait requireTripWrite(db, auth, id);')).toEqual([]);
    expect(findViolations([{ relPath: 'trips/@id/days.ts', source: 'requireTripReadAccess(db, auth, id)' }])).toEqual([]);
  });

  it('src/routes/handlers 裡的分帳 handler 都守規則', () => {
    const files = listHandlerFiles(HANDLERS_DIR).map((full) => ({
      relPath: path.relative(HANDLERS_DIR, full),
      source: fs.readFileSync(full, 'utf8'),
    }));
    expect(files.length).toBeGreaterThan(0);
    expect(findViolations(files)).toEqual([]);
  });
});

describe('requireTripMemberRead 的共同檢查只維護一份', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/lib/permissions.ts'), 'utf8');
  const body = source.slice(source.indexOf('export async function requireTripMemberRead'));
  const fn = body.slice(0, body.indexOf('\n}\n') + 2);

  it('委派 requireTripReadAccess 做共同檢查，不自己重寫', () => {
    expect(fn).toMatch(/\brequireTripReadAccess\(/);
    for (const dup of [/\brestrictTrip\b/, /\bisTripInDelegatedRange\b/, /\bTRIP_READ_SCOPE\b/, /DATA_NOT_FOUND/, /\.prepare\(/]) {
      expect(fn).not.toMatch(dup);
    }
  });
});
