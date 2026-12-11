/**
 * 存取權杖打通公開 MCP（#1768、ADR-0014）。
 *
 * 走 HTTP 邊界：第一方 session 建立存取權杖 → 第三方工具用官方 MCP client（照 MuseBot `mcp.json` 的
 * `headers: { Authorization: Bearer … }` 形式）連 `/mcp`，呼叫 `listMyTrips`。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';
import { hashPassword } from '../../src/lib/password';

const OWNER = 'pat-owner@test.com';
const OTHER = 'pat-other@test.com';
const TRIP_MINE = 'pat-trip-mine';
const TRIP_OTHER = 'pat-trip-other';
const ALLOWED_ORIGIN = 'https://tripline.example.com';

let db: D1Database;
let api: Api;
let session: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { ALLOWED_ORIGINS: ALLOWED_ORIGIN }) });
  await seedTrip(db, { id: TRIP_MINE, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_OTHER, owner: OTHER, published: 0 });
  session = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
});

// 每人上限 10 張：每個測試從空的存取權杖表開始
beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
});

afterAll(async () => {
  await disposeMiniflare();
});

/** 建立存取權杖；沒指定 expiresInDays 時帶 30（介面的預設值由 client 帶）。 */
async function createToken(body: Record<string, unknown> = { name: 'MuseBot' }, bearer = session): Promise<{ token: string; id: string }> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer, json: { expiresInDays: 30, ...body } });
  expect(res.status).toBe(201);
  const json = await res.json() as { token: string; accessToken: { id: string } };
  return { token: json.token, id: json.accessToken.id };
}

/** 照 MuseBot mcp.json 的 headers 連線（官方 TypeScript client）。 */
async function connect(token: string, mode: 'modern' | 'legacy' = 'modern'): Promise<Client> {
  const client = new Client(
    { name: 'test-musebot', version: '1.0.0' },
    mode === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : { versionNegotiation: { mode: 'legacy' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

describe('存取權杖 → 公開 MCP → listMyTrips', () => {
  it('用存取權杖連 /mcp，listMyTrips 拿到自己的行程（不含別人的）', async () => {
    const { token } = await createToken();
    const client = await connect(token);
    const result = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect(result.isError).toBeFalsy();
    const trips = (result.structuredContent as { trips: Array<{ tripId: string }> }).trips;
    expect(trips.map((t) => t.tripId)).toEqual([TRIP_MINE]);
    await client.close();
  });
});

describe('協定版本：2026-07-28 與 2025 年版都支援，不支援舊 HTTP+SSE', () => {
  it('2025 年版 client（initialize 握手）也能呼叫 listMyTrips', async () => {
    const { token } = await createToken();
    const client = await connect(token, 'legacy');
    const result = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect((result.structuredContent as { trips: Array<{ tripId: string }> }).trips.map((t) => t.tripId)).toEqual([TRIP_MINE]);
    await client.close();
  });

  it('GET /mcp（舊 HTTP+SSE 的串流）回 405，不是 text/event-stream', async () => {
    const { token } = await createToken();
    const res = await api.request('GET', '/mcp', { bearer: token, headers: { Accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('Content-Type') ?? '').not.toContain('text/event-stream');
  });
});


/** 一個合法的 2025 年版 initialize 請求（用來測 /mcp 的認證與 Origin 邊界）。 */
function initRequest(headers: Record<string, string> = {}): Request {
  return new Request('https://test.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
}

describe('token 只給發給它的服務用', () => {
  it('沒帶 token 打 /mcp → 401（WWW-Authenticate 指向 PRM，詳見 mcp-discovery.integration.test.ts）', async () => {
    const res = await api.fetch(initRequest());
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer resource_metadata="https://test.com/.well-known/oauth-protected-resource/mcp", scope="trips:read"');
  });

  it('web 的 token（第一方 session）打 /mcp → 401', async () => {
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${session}` }));
    expect(res.status).toBe(401);
  });

  it('App 的 token（tripline-mobile）打 /mcp → 401', async () => {
    const app = await sessionFor(db, OWNER, userIdFor(OWNER), { clientId: 'tripline-mobile' });
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${app.bearer}` }));
    expect(res.status).toBe(401);
  });

  it('前綴對但 checksum 錯的字串打 /mcp → 401', async () => {
    const { token } = await createToken();
    const tampered = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${tampered}` }));
    expect(res.status).toBe(401);
  });

  it('存取權杖打 /api/* → 401', async () => {
    const { token } = await createToken();
    const res = await api.get('/api/my-trips', { bearer: token });
    expect(res.status).toBe(401);
  });

  it('存取權杖不能管理存取權杖（列出、建立、撤銷都 401）', async () => {
    const { token, id } = await createToken();
    expect((await api.get('/api/account/access-tokens', { bearer: token })).status).toBe(401);
    expect((await api.request('POST', '/api/account/access-tokens', { bearer: token, json: { name: 'x' } })).status).toBe(401);
    expect((await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: token })).status).toBe(401);
  });

  it('非第一方的 token（行程受限 token）不能管理存取權杖 → 403', async () => {
    const restricted = await sessionFor(db, OWNER, userIdFor(OWNER), { restrictTrip: TRIP_MINE });
    expect((await api.get('/api/account/access-tokens', { bearer: restricted.bearer })).status).toBe(403);
  });
});

describe('Origin', () => {
  it('帶 Origin 且不在白名單 → 403', async () => {
    const { token } = await createToken();
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${token}`, Origin: 'https://evil.example.com' }));
    expect(res.status).toBe(403);
  });

  it('帶白名單內的 Origin → 通過', async () => {
    const { token } = await createToken();
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${token}`, Origin: ALLOWED_ORIGIN }));
    expect(res.status).toBe(200);
  });

  it('沒帶 Origin 的伺服器端請求 → 通過', async () => {
    const { token } = await createToken();
    const res = await api.fetch(initRequest({ Authorization: `Bearer ${token}` }));
    expect(res.status).toBe(200);
  });
});

describe('建立、列出、撤銷', () => {
  it('建立回傳一次明文（tripline_pat_ 前綴），預設存取範圍只有 trips:read、全部行程；到期日依 expiresInDays', async () => {
    const before = Date.now();
    const res = await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'MuseBot', expiresInDays: 30 } });
    expect(res.status).toBe(201);
    const body = await res.json() as { token: string; accessToken: Record<string, unknown> };
    expect(body.token).toMatch(/^tripline_pat_[0-9A-Za-z]{49}$/);
    expect(body.accessToken).toMatchObject({ name: 'MuseBot', scopes: ['trips:read'], tripRange: { kind: 'all' }, tokenHint: body.token.slice(-4), lastUsedAt: null });
    const days = (Date.parse(body.accessToken.expiresAt as string) - before) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });

  it('列表不含明文；明文與雜湊以外的值都不會出現在資料庫', async () => {
    const { token, id } = await createToken();
    const list = await (await api.get('/api/account/access-tokens', { bearer: session })).json() as { accessTokens: Array<{ id: string }> };
    expect(list.accessTokens.map((t) => t.id)).toEqual([id]);
    expect(JSON.stringify(list)).not.toContain(token);
    // 只存雜湊：明文不在 access_tokens，也不在 oauth_models
    const dump = JSON.stringify((await db.prepare('SELECT * FROM access_tokens').all()).results);
    expect(dump).not.toContain(token.slice('tripline_pat_'.length));
    const inOauth = await db.prepare('SELECT COUNT(*) AS n FROM oauth_models WHERE id = ? OR payload LIKE ?').bind(token, `%${token.slice(13, 40)}%`).first<{ n: number }>();
    expect(inOauth!.n).toBe(0);
  });

  it('每人最多 10 張有效的存取權杖；撤銷一張後可再建立', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await createToken({ name: `t${i}` })).id);
    const over = await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'over', expiresInDays: 30 } });
    expect(over.status).toBe(409);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe('ACCESS_TOKEN_LIMIT_REACHED');
    expect((await api.request('DELETE', `/api/account/access-tokens/${ids[0]}`, { bearer: session })).status).toBe(200);
    expect((await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'again', expiresInDays: 30 } })).status).toBe(201);
  });

  it('撤銷後立即失效：/mcp 回 401，也不再出現在列表', async () => {
    const { token, id } = await createToken();
    const res = await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: session });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revokedId: id });
    expect((await api.fetch(initRequest({ Authorization: `Bearer ${token}` }))).status).toBe(401);
    const list = await (await api.get('/api/account/access-tokens', { bearer: session })).json() as { accessTokens: unknown[] };
    expect(list.accessTokens).toEqual([]);
  });

  it('不能撤銷別人的存取權杖；重複撤銷 → 404', async () => {
    const { id } = await createToken();
    const other = (await sessionFor(db, OTHER, userIdFor(OTHER))).bearer;
    expect((await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: other })).status).toBe(404);
    expect((await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: session })).status).toBe(200);
    expect((await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: session })).status).toBe(404);
  });

  it('已過期的存取權杖打 /mcp → 401', async () => {
    const { token, id } = await createToken({ name: 'short', expiresInDays: 1 });
    await db.prepare('UPDATE access_tokens SET expires_at = ? WHERE id = ?').bind(Date.now() - 1, id).run();
    expect((await api.fetch(initRequest({ Authorization: `Bearer ${token}` }))).status).toBe(401);
  });

  it('不合法的 body → 400（名稱空白、未知存取範圍、到期超過 90 天、沒帶到期天數）', async () => {
    for (const json of [
      { name: '  ', expiresInDays: 30 }, { name: 'x', scopes: ['admin'], expiresInDays: 30 }, { name: 'x', expiresInDays: 91 },
      { name: 'x', expiresInDays: 0 }, { name: 'x', scopes: [], expiresInDays: 30 }, { name: 'x' },
    ]) {
      const res = await api.request('POST', '/api/account/access-tokens', { bearer: session, json });
      expect(res.status, JSON.stringify(json)).toBe(400);
    }
  });
});

describe('帳號停權或刪除：所有存取權杖立即失效', () => {
  const mcpStatus = async (token: string) => (await api.fetch(initRequest({ Authorization: `Bearer ${token}` }))).status;

  it('停權後，這個帳號的每一張存取權杖打 /mcp 都 401', async () => {
    const SUSPENDED = 'pat-suspended@test.com';
    const s = (await sessionFor(db, SUSPENDED, userIdFor(SUSPENDED))).bearer;
    const a = await createToken({ name: 'a' }, s);
    const b = await createToken({ name: 'b', scopes: ['trips:read', 'trips:write'] }, s);
    expect(await mcpStatus(a.token)).toBe(200);
    await db.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").bind(userIdFor(SUSPENDED)).run();
    expect(await mcpStatus(a.token)).toBe(401);
    expect(await mcpStatus(b.token)).toBe(401);
  });

  it('刪除帳號後，存取權杖打 /mcp 401，資料列也連動刪除', async () => {
    const DELETED = 'pat-deleted@test.com';
    const uid = userIdFor(DELETED);
    const password = 'correct-horse-battery';
    const s = (await sessionFor(db, DELETED, uid)).bearer;
    await db.prepare(`INSERT INTO auth_identities (user_id, provider, provider_user_id, password_hash, password_algo) VALUES (?, 'local', ?, ?, 'pbkdf2')`)
      .bind(uid, DELETED, await hashPassword(password)).run();
    const a = await createToken({ name: 'a' }, s);
    const b = await createToken({ name: 'b' }, s);
    expect(await mcpStatus(a.token)).toBe(200);

    expect((await api.request('DELETE', '/api/account', { bearer: s, json: { password } })).status).toBe(200);

    expect(await mcpStatus(a.token)).toBe(401);
    expect(await mcpStatus(b.token)).toBe(401);
    const left = await db.prepare('SELECT COUNT(*) AS n FROM access_tokens WHERE user_id = ?').bind(uid).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });
});

const DAY = 86_400_000;

describe('閒置 90 天自動失效', () => {
  /** 到期日還沒到（直接改 DB 把時間往前推，模擬長期沒用）。 */
  async function age(id: string, cols: { createdDaysAgo: number; lastUsedDaysAgo: number | null }) {
    const now = Date.now();
    await db.prepare('UPDATE access_tokens SET created_at = ?, last_used_at = ?, expires_at = ? WHERE id = ?')
      .bind(now - cols.createdDaysAgo * DAY, cols.lastUsedDaysAgo === null ? null : now - cols.lastUsedDaysAgo * DAY, now + 30 * DAY, id)
      .run();
  }
  const mcpStatus = async (token: string) => (await api.fetch(initRequest({ Authorization: `Bearer ${token}` }))).status;
  const listedIds = async () =>
    ((await (await api.get('/api/account/access-tokens', { bearer: session })).json()) as { accessTokens: Array<{ id: string }> }).accessTokens.map((t) => t.id);

  it('最後使用超過 90 天 → /mcp 401，也不再出現在列表', async () => {
    const { token, id } = await createToken();
    await age(id, { createdDaysAgo: 200, lastUsedDaysAgo: 91 });
    expect(await mcpStatus(token)).toBe(401);
    expect(await listedIds()).toEqual([]);
  });

  it('從未使用、建立超過 90 天 → /mcp 401', async () => {
    const { token, id } = await createToken();
    await age(id, { createdDaysAgo: 91, lastUsedDaysAgo: null });
    expect(await mcpStatus(token)).toBe(401);
    expect(await listedIds()).toEqual([]);
  });

  it('建立很久但 90 天內用過 → 仍有效', async () => {
    const { token, id } = await createToken();
    await age(id, { createdDaysAgo: 200, lastUsedDaysAgo: 89 });
    expect(await mcpStatus(token)).toBe(200);
    expect(await listedIds()).toEqual([id]);
  });

  it('閒置失效的權杖不佔每人 10 張的名額', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await createToken({ name: `t${i}` })).id);
    await age(ids[0]!, { createdDaysAgo: 91, lastUsedDaysAgo: null });
    expect((await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'again', expiresInDays: 30 } })).status).toBe(201);
  });
});

describe('行程範圍', () => {
  it('指定行程的存取權杖，listMyTrips 只回範圍內的行程', async () => {
    const SECOND = 'pat-trip-second';
    await seedTrip(db, { id: SECOND, owner: OWNER, published: 0 });
    const { token } = await createToken({ name: 'one', tripRange: { kind: 'selected', tripIds: [SECOND] } });
    const client = await connect(token);
    const result = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect((result.structuredContent as { trips: Array<{ tripId: string }> }).trips.map((t) => t.tripId)).toEqual([SECOND]);
    await client.close();
  });

  it('指定不屬於自己的行程 → 400', async () => {
    const res = await api.request('POST', '/api/account/access-tokens', { bearer: session, json: { name: 'x', expiresInDays: 30, tripRange: { kind: 'selected', tripIds: [TRIP_OTHER] } } });
    expect(res.status).toBe(400);
  });

  it('沒有 trips:read 的存取權杖呼叫 listMyTrips → 工具回錯誤', async () => {
    const { token } = await createToken({ name: 'fav', scopes: ['favorites:read'] });
    const client = await connect(token);
    const result = await client.callTool({ name: 'listMyTrips', arguments: {} });
    expect(result.isError).toBe(true);
    await client.close();
  });
});

describe('稽核', () => {
  it('建立與撤銷都記入 auth_audit_log（不含明文）', async () => {
    const { token, id } = await createToken();
    await api.request('DELETE', `/api/account/access-tokens/${id}`, { bearer: session });
    const { results } = await db.prepare(
      "SELECT event_type, outcome, user_id, client_id, metadata FROM auth_audit_log WHERE event_type LIKE 'access_token_%' AND client_id = ? ORDER BY id",
    ).bind(`pat:${id}`).all<{ event_type: string; outcome: string; user_id: string; metadata: string }>();
    expect(results.map((r) => r.event_type)).toEqual(['access_token_create', 'access_token_revoke']);
    for (const r of results) {
      expect(r.outcome).toBe('success');
      expect(r.user_id).toBe(userIdFor(OWNER));
      expect(r.metadata).not.toContain(token);
    }
  });
});
