import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import '../support/fast-pbkdf2';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi, type Api } from './http';
import { sessionFor, type TestSession } from './account-session-helper';
import { D1Adapter } from '../../src/lib/oauth-d1-adapter';
import { hashPassword } from '../../src/lib/password';

const PASSWORD = 'correct-horse-battery';
const WRONG = 'wrong-horse-battery';

let db: D1Database;
let api: Api;
let seq = 0;
const userIds: string[] = [];

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
}, 30_000);

afterAll(async () => {
  for (const id of userIds) {
    await db.prepare(`DELETE FROM oauth_models WHERE json_extract(payload, '$.user_id') = ?`).bind(id).run();
    await db.prepare('DELETE FROM auth_identities WHERE user_id = ?').bind(id).run();
    await db.prepare('DELETE FROM rate_limit_buckets WHERE bucket_key LIKE ?').bind(`%${id}%`).run();
    await db.prepare('DELETE FROM auth_audit_log WHERE user_id = ?').bind(id).run();
    await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
  }
  await disposeMiniflare();
});

interface Seeded { me: TestSession; other: TestSession }

async function seed(password: string | null = PASSWORD): Promise<Seeded> {
  const id = `sessreauth-u${++seq}`;
  const email = `${id}@example.com`;
  userIds.push(id);
  const me = await sessionFor(db, email, id);
  const other = await sessionFor(db, email, id);
  if (password === null) {
    await db.prepare(`INSERT INTO auth_identities (user_id, provider, provider_user_id) VALUES (?, 'google', ?)`).bind(id, `g-${id}`).run();
  } else {
    await db.prepare(
      `INSERT INTO auth_identities (user_id, provider, provider_user_id, password_hash, password_algo) VALUES (?, 'local', ?, ?, 'pbkdf2')`,
    ).bind(id, email, await hashPassword(password)).run();
  }
  return { me, other };
}

const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
const alive = async (s: TestSession) => (await api.get('/api/account/sessions', { bearer: s.bearer })).status === 200;
const audits = async (userId: string) => (await db.prepare(
  `SELECT outcome, failure_reason, metadata FROM auth_audit_log WHERE user_id = ? AND event_type = 'session_revoke' ORDER BY id`,
).bind(userId).all<{ outcome: string; failure_reason: string | null; metadata: string | null }>()).results
  .map((r) => ({ outcome: r.outcome, reason: r.failure_reason, metadata: r.metadata ? JSON.parse(r.metadata) as unknown : null }));

const ROUTES = [
  {
    name: 'DELETE /api/account/sessions',
    scope: 'others',
    path: () => '/api/account/sessions',
    success: () => ({ ok: true, revoked: 1 }),
    result: () => ({ revoked: 1 }),
  },
  {
    name: 'DELETE /api/account/sessions/:sid',
    scope: 'single',
    path: (s: Seeded) => `/api/account/sessions/${s.other.grantId}`,
    success: (s: Seeded) => ({ ok: true, revoked_sid: s.other.grantId }),
    result: (s: Seeded) => ({ sid: s.other.grantId }),
  },
] as const;

describe.each(ROUTES)('$name：在同一請求核對密碼', (route) => {
  const revoke = (s: Seeded, json?: unknown) =>
    api.request('DELETE', route.path(s), { bearer: s.me.bearer, ...(json === undefined ? {} : { json }) });

  it('密碼正確：撤銷連線，回應形狀不變', async () => {
    const s = await seed();
    const res = await revoke(s, { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(route.success(s));
    expect(await alive(s.other)).toBe(false);
    expect(await alive(s.me)).toBe(true);
  });

  it.each([['錯誤', WRONG], ['空字串', '']])('密碼%s：403 SESSION_REVOKE_PASSWORD_INVALID，不撤銷', async (_label, password) => {
    const s = await seed();
    const res = await revoke(s, { password });
    expect(res.status).toBe(403);
    expect(await code(res)).toBe('SESSION_REVOKE_PASSWORD_INVALID');
    expect(await alive(s.other)).toBe(true);
    expect(await alive(s.me)).toBe(true);
  });

  it('帳號沒有密碼：403 SESSION_REVOKE_NO_PASSWORD，不撤銷', async () => {
    const s = await seed(null);
    const res = await revoke(s, { password: PASSWORD });
    expect(res.status).toBe(403);
    expect(await code(res)).toBe('SESSION_REVOKE_NO_PASSWORD');
    expect(await alive(s.other)).toBe(true);
  });

  it.each([
    ['password 是數字', '{"password":123}'],
    ['password 是 null', '{"password":null}'],
    ['body 不是物件', '["password"]'],
    ['body 不是合法 JSON', '{"password":'],
  ])('%s：400 DATA_VALIDATION，不撤銷', async (_label, body) => {
    const s = await seed();
    const res = await api.fetch(new Request(`https://test.com${route.path(s)}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${s.me.bearer}`, 'content-type': 'application/json' }, body,
    }));
    expect(res.status).toBe(400);
    expect(await code(res)).toBe('DATA_VALIDATION');
    expect(await alive(s.other)).toBe(true);
  });

  it.each([
    ['沒帶 body', undefined, PASSWORD],
    ['沒帶 password', {}, PASSWORD],
    ['沒帶 body 且帳號沒有密碼', undefined, null],
  ])('%s：照常撤銷', async (_label, json, password) => {
    const s = await seed(password);
    const res = await revoke(s, json);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(route.success(s));
    expect(await alive(s.other)).toBe(false);
  });

  it('第 6 次錯誤起 429 SESSION_REVOKE_RATE_LIMITED；鎖定中正確密碼也不放行，不影響別人、變更密碼與沒帶密碼的請求', async () => {
    const s = await seed();
    const stranger = await seed();
    for (let i = 0; i < 5; i++) expect((await revoke(s, { password: WRONG })).status).toBe(403);
    expect((await revoke(s, { password: WRONG })).status).toBe(429);

    const locked = await revoke(s, { password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(await code(locked)).toBe('SESSION_REVOKE_RATE_LIMITED');
    expect(Number(locked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await alive(s.other)).toBe(true);

    expect((await revoke(stranger, { password: PASSWORD })).status).toBe(200);
    const change = await api.request('POST', '/api/account/password', {
      bearer: s.me.bearer, json: { current_password: WRONG, new_password: 'brand-new-pass-678' },
    });
    expect(await code(change)).toBe('CHANGE_PASSWORD_CURRENT_INVALID');
    expect((await revoke(s)).status).toBe(200);
  });

  it('成功後失敗計次清零', async () => {
    const s = await seed();
    const fail4 = async () => {
      for (let i = 0; i < 4; i++) expect((await revoke(s, { password: WRONG })).status).toBe(403);
    };
    await fail4();
    expect((await api.request('DELETE', '/api/account/sessions', { bearer: s.me.bearer, json: { password: PASSWORD } })).status).toBe(200);
    await fail4();
  });

  it('稽核：撤銷成功留下結果與是否核對過密碼', async () => {
    const withPassword = await seed();
    await revoke(withPassword, { password: PASSWORD });
    expect(await audits(withPassword.me.userId)).toEqual([
      { outcome: 'success', reason: null, metadata: { scope: route.scope, password_verified: true, ...route.result(withPassword) } },
    ]);

    const without = await seed();
    await revoke(without);
    expect(await audits(without.me.userId)).toEqual([
      { outcome: 'success', reason: null, metadata: { scope: route.scope, password_verified: false, ...route.result(without) } },
    ]);
  });

  it('稽核：每種驗證失敗各留一筆，紀錄不含密碼', async () => {
    const s = await seed();
    await revoke(s, { password: 123 });
    for (let i = 0; i < 7; i++) await revoke(s, { password: WRONG });
    const rows = await audits(s.me.userId);
    expect(rows.map((r) => r.reason)).toEqual(['invalid_body', ...Array(6).fill('password_invalid'), 'rate_limited']);
    expect(rows.every((r) => r.outcome === 'failure')).toBe(true);

    const google = await seed(null);
    await revoke(google, { password: WRONG });
    expect((await audits(google.me.userId)).map((r) => r.reason)).toEqual(['no_password']);

    const { results } = await db.prepare('SELECT * FROM auth_audit_log WHERE user_id IN (?, ?)').bind(s.me.userId, google.me.userId).all();
    expect(JSON.stringify(results)).not.toContain(WRONG);
  });

  it('撤銷中途失敗：回 500，稽核留 revoke_failed', async () => {
    const s = await seed();
    const spy = vi.spyOn(D1Adapter.prototype, 'revokeByGrantId').mockRejectedValue(new Error('d1 down'));
    try {
      expect((await revoke(s, { password: PASSWORD })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect((await audits(s.me.userId)).map((r) => [r.outcome, r.reason])).toEqual([['failure', 'revoke_failed']]);
  });
});

describe('DELETE /api/account/sessions/:sid：不洩漏 sid 是否存在', () => {
  it('他人的與不存在的 sid：密碼正確同為 404、密碼錯誤同為 403，回應完全相同', async () => {
    const s = await seed();
    const stranger = await seed();
    const attempt = async (sid: string, password: string) => {
      const res = await api.request('DELETE', `/api/account/sessions/${sid}`, { bearer: s.me.bearer, json: { password } });
      return { status: res.status, body: await res.json() as { error: { code: string } } };
    };
    const theirs = await attempt(stranger.me.grantId, PASSWORD);
    expect(theirs).toMatchObject({ status: 404, body: { error: { code: 'SESSION_NOT_FOUND' } } });
    expect(await attempt('no-such-sid', PASSWORD)).toEqual(theirs);

    const wrong = await attempt(stranger.me.grantId, WRONG);
    expect(wrong).toMatchObject({ status: 403, body: { error: { code: 'SESSION_REVOKE_PASSWORD_INVALID' } } });
    expect(await attempt('no-such-sid', WRONG)).toEqual(wrong);
    expect(await attempt(s.other.grantId, WRONG)).toEqual(wrong);

    expect(await alive(stranger.me)).toBe(true);
    expect((await audits(s.me.userId)).map((r) => r.reason)).toEqual([
      'not_found', 'not_found', 'password_invalid', 'password_invalid', 'password_invalid',
    ]);
  });
});
