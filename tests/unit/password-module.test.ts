/**
 * src/server/password.ts unit test — V2-P2
 *
 * PBKDF2-SHA256 password hashing — sign+verify roundtrip + edge cases。
 */
import { describe, it, expect } from 'vitest';
import { pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hashPassword, verifyPassword, needsRehash } from '../../src/lib/password';

describe('hashPassword', () => {
  it('returns format pbkdf2$iter$salt$hash', async () => {
    const stored = await hashPassword('correct-horse-battery-staple');
    expect(stored).toMatch(/^pbkdf2\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  });

  // 正式值是剛好 100,000：再低不安全，再高 CF Workers 會拒絕（所有登入 500）。
  // 用 node:crypto 獨立重算，所以「標示 10 萬、實際少算」也會轉紅；鎖定測試的 fast-pbkdf2 不可影響這裡。
  it('正式環境真的算 100,000 次，不只是標示', async () => {
    const [, iterations, salt, hash] = (await hashPassword('password123')).split('$');
    expect(iterations).toBe('100000');
    expect(hash).toBe(pbkdf2Sync('password123', Buffer.from(salt!, 'base64url'), 100_000, 32, 'sha256').toString('base64url'));
  });

  // 重算只驗得出預設值，這裡再看原始碼，擋下改成可設定的常見寫法（刻意繞過的寫法要靠 code review）。
  // 改變數名或新增 import 也會轉紅：確認次數仍是寫死的，再更新這裡。
  it('次數是寫死的常數，直接拿去算，沒有讀環境變數', () => {
    const source = readFileSync(resolve(__dirname, '../../src/lib/password.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(source).toMatch(/^const ITERATIONS = 100_000;$/m);
    expect(source.match(/await pbkdf2\(.*\);/g)).toEqual(['await pbkdf2(plain, salt, ITERATIONS);', 'await pbkdf2(plain, salt, iterations);']);
    expect(source).toMatch(/^ {6}iterations,$/m);
    expect(source).not.toMatch(/\bimport\b(?!Key)|\bprocess\b|\benv\b|\bglobalThis\b/);
  });

  it('different calls produce different output (random salt)', async () => {
    const h1 = await hashPassword('same-password');
    const h2 = await hashPassword('same-password');
    expect(h1).not.toBe(h2);
    // 但 verify 兩個都通
    expect(await verifyPassword('same-password', h1)).toBe(true);
    expect(await verifyPassword('same-password', h2)).toBe(true);
  });

  it('rejects password < 8 chars (sanity)', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/8 chars/);
    await expect(hashPassword('')).rejects.toThrow();
  });
}, 30_000); // 600k iterations 慢，給 30s timeout

describe('verifyPassword', () => {
  it('照雜湊標示的次數重算：少算的雜湊不會通過', async () => {
    const salt = Buffer.alloc(16, 7);
    const stored = (actual: number) =>
      `pbkdf2$100000$${salt.toString('base64url')}$${pbkdf2Sync('password123', salt, actual, 32, 'sha256').toString('base64url')}`;
    expect(await verifyPassword('password123', stored(100_000))).toBe(true);
    expect(await verifyPassword('password123', stored(1))).toBe(false);
  });

  it('correct password → true', async () => {
    const stored = await hashPassword('p@ssw0rd-test');
    expect(await verifyPassword('p@ssw0rd-test', stored)).toBe(true);
  });

  it('wrong password → false', async () => {
    const stored = await hashPassword('correct1');
    expect(await verifyPassword('wrong-password', stored)).toBe(false);
  });

  it('empty plaintext → false', async () => {
    const stored = await hashPassword('p@ssw0rd');
    expect(await verifyPassword('', stored)).toBe(false);
  });

  it('malformed stored hash → false (no throw)', async () => {
    expect(await verifyPassword('any', 'not-pbkdf2-format')).toBe(false);
    expect(await verifyPassword('any', 'pbkdf2$$$')).toBe(false);
    expect(await verifyPassword('any', 'pbkdf2$abc$salt$hash')).toBe(false); // iter not number
  });

  it('different algorithm prefix → false (future-proof)', async () => {
    expect(await verifyPassword('any', 'argon2id$1$salt$hash')).toBe(false);
  });

  it('case-sensitive password compare', async () => {
    const stored = await hashPassword('CaseSensitive');
    expect(await verifyPassword('CaseSensitive', stored)).toBe(true);
    expect(await verifyPassword('casesensitive', stored)).toBe(false);
  });
}, 60_000);

describe('needsRehash', () => {
  it('returns false for current-iteration hash', async () => {
    const stored = await hashPassword('test1234');
    expect(needsRehash(stored)).toBe(false);
  });

  it('returns true for hash with lower iter count (legacy)', () => {
    // Current ITERATIONS = 100_000 (CF Workers CPU budget). 50_000 is below.
    expect(needsRehash('pbkdf2$50000$salt$hash')).toBe(true);
  });

  it('returns true for non-pbkdf2 algorithm (legacy md5/sha1)', () => {
    expect(needsRehash('md5$salt$hash')).toBe(true);
    expect(needsRehash('plaintext-not-formatted')).toBe(true);
  });
}, 30_000);
