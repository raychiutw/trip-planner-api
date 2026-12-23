import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApp } from '../src/app';
import type { Env } from '../src/env';
import { createD1 } from './support/d1';

const app = createApp();
let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const emailVerification = async (extra: Record<string, string>) => {
  d1 = createD1();
  const env = { DB: d1.db, ALLOWED_ORIGINS: '', ...extra } as Env;
  const res = await app.request('/api/public-config', {}, env);
  return ((await res.json()) as { features: { emailVerification: boolean } }).features.emailVerification;
};

describe('emailVerification 開關', () => {
  it('Apps Script 網址與密鑰都設 → true', async () => {
    expect(await emailVerification({ MAIL_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/X/exec', MAIL_APPS_SCRIPT_SECRET: 's' })).toBe(true);
  });
  it('只設其中一個 → false', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await emailVerification({ MAIL_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/X/exec' })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
  it('只剩舊 agent 設定（已移除）→ false', async () => {
    expect(await emailVerification({ TRIPLINE_API_URL: 'https://mac.tail.ts.net', TRIPLINE_API_SECRET: 's' })).toBe(false);
  });
  it('只設 Resend（已停用）→ false', async () => {
    expect(await emailVerification({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@b.c' } as Record<string, string>)).toBe(false);
  });
});
