/**
 * 存取權杖字串格式（純函式）：隨機段固定 32 bytes，base62 補成 43 字元。
 */
import { describe, it, expect } from 'vitest';
import { generateRandomBase62 } from '../../src/lib/access-token-format';

describe('generateRandomBase62', () => {
  it('不帶參數：產生 32 bytes 的隨機值，固定 43 個 base62 字元，每次不同', () => {
    const a = generateRandomBase62();
    const b = generateRandomBase62();
    expect(a).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(a).not.toBe(b);
    expect(a).not.toBe('0'.repeat(43));
  });
});
