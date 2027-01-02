/**
 * tests/support/fast-pbkdf2.ts 只在測試裡把「正式的 10 萬次」換成 1 次；其他次數與雜湊格式都不變。
 * 正式值由 password-module.test.ts 守（該檔不載入這個 helper）。
 */
import { describe, expect, it } from 'vitest';
import { pbkdf2Sync } from 'node:crypto';
import '../support/fast-pbkdf2';
import { hashPassword, verifyPassword } from '../../src/lib/password';

const PASSWORD = 'correct-horse-battery';
const stored = (iterations: number, actual = iterations) => {
  const salt = Buffer.alloc(16, 7);
  return `pbkdf2$${iterations}$${salt.toString('base64url')}$${pbkdf2Sync(PASSWORD, salt, actual, 32, 'sha256').toString('base64url')}`;
};

describe('fast-pbkdf2', () => {
  it('正式的 10 萬次只算 1 次，格式仍標示 100000', async () => {
    const [algo, iterations, salt, hash] = (await hashPassword(PASSWORD)).split('$');
    expect([algo, iterations]).toEqual(['pbkdf2', '100000']);
    expect(hash).toBe(pbkdf2Sync(PASSWORD, Buffer.from(salt!, 'base64url'), 1, 32, 'sha256').toString('base64url'));
  });

  it('密碼對錯照樣分得出來', async () => {
    const hash = await hashPassword(PASSWORD);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}x`, hash)).toBe(false);
  });

  it('不是 10 萬次的雜湊照原本的次數算', async () => {
    expect(await verifyPassword(PASSWORD, stored(50_000))).toBe(true);
    expect(await verifyPassword(PASSWORD, stored(50_000, 1))).toBe(false);
  });
});
