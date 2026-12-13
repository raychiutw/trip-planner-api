import { describe, it, expect, afterEach } from 'vitest';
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
  it('設了 mailer 網址與 Bearer secret → true', async () => {
    expect(await emailVerification({ TRIPLINE_API_URL: 'https://mac.tail.ts.net', TRIPLINE_API_SECRET: 's' })).toBe(true);
  });
  it('設了 mailer 網址與簽章 key（不需 secret）→ true', async () => {
    expect(await emailVerification({ TRIPLINE_API_URL: 'https://mac.tail.ts.net', AGENT_SIGNING_KEY_MAIL: 'k' })).toBe(true);
  });
  it('只有網址、沒有任何憑證 → false', async () => {
    expect(await emailVerification({ TRIPLINE_API_URL: 'https://mac.tail.ts.net' })).toBe(false);
  });
  it('只設 Resend（已停用）→ false', async () => {
    expect(await emailVerification({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'a@b.c' } as Record<string, string>)).toBe(false);
  });
});
