/**
 * 公開 MCP：Bot 寫健檢報告（saveHealthReport）與「健檢這個行程」prompt（api#125、ADR-0015）。
 *
 * 走 HTTP 邊界：存取權杖／MCP OAuth token → 官方 MCP client 連 `/mcp`。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-hr-owner@test.com';
const VIEWER = 'mcp-hr-viewer@test.com';
const STRANGER = 'mcp-hr-stranger@test.com';
const TRIP = 'mcp-hr-trip';
const TRIP_SHARED = 'mcp-hr-shared';
const TRIP_OTHER = 'mcp-hr-other';
const TRIP_VIEWER_ONLY = 'mcp-hr-viewer-trip';

let db: D1Database;
let api: Api;
let ownerSession: string;
let viewerSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_SHARED, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_OTHER, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_VIEWER_ONLY, owner: STRANGER, published: 0 });
  await db.prepare('INSERT OR IGNORE INTO users (id, email, display_name) VALUES (?, ?, ?)').bind(userIdFor(VIEWER), VIEWER, 'viewer').run();
  await db.prepare("INSERT OR IGNORE INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, 'viewer')").bind(userIdFor(VIEWER), TRIP_VIEWER_ONLY).run();
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
  viewerSession = (await sessionFor(db, VIEWER, userIdFor(VIEWER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'mcp-%'").run();
  await db.prepare("DELETE FROM trip_health_reports WHERE trip_id LIKE 'mcp-hr-%'").run();
});

afterAll(async () => {
  await disposeMiniflare();
});

async function createToken(body: Record<string, unknown>, bearer = ownerSession): Promise<{ token: string; id: string }> {
  const res = await api.request('POST', '/api/account/access-tokens', { bearer, json: { name: 'MuseBot', expiresInDays: 30, ...body } });
  expect(res.status).toBe(201);
  const json = await res.json() as { token: string; accessToken: { id: string } };
  return { token: json.token, id: json.accessToken.id };
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test-bot', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');

const WRITE = { scopes: ['trips:write'] };

const FINDINGS = [
  {
    severity: 'high', dimension: 'timing', title: 'Day 2 飯店入住衝突',
    description: 'Day 2 末站 17:10 結束，移動 45 分鐘後 17:30 入住不可行',
    suggestion: '把 Day 2 末站換成更近的景點', action_target: { day: 2, entry_id: 42 },
  },
  { severity: 'low', dimension: 'sights', title: '可加美麗海水族館', description: 'Day 5 北上順路', action_target: { day: 5 } },
];

const reportRow = (tripId: string) =>
  db.prepare('SELECT * FROM trip_health_reports WHERE trip_id = ?').bind(tripId).first<Record<string, unknown>>();

describe('saveHealthReport', () => {
  it('寫入最新健檢報告，讀取端點回 findings、來源 Bot 名稱與產生時間', async () => {
    const { token, id } = await createToken(WRITE);
    const client = await connect(token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings: FINDINGS } });
    expect(r.isError, text(r)).toBeFalsy();
    await client.close();

    const row = await reportRow(TRIP);
    expect(row).toMatchObject({ status: 'completed', request_id: null, source_bot_name: 'MuseBot', source_credential_id: id, user_id: userIdFor(OWNER) });

    const res = await api.get(`/api/trips/${TRIP}/health-check`, { as: OWNER });
    expect(res.status).toBe(200);
    const { report } = await res.json() as { report: Record<string, unknown> };
    expect(report).toMatchObject({ status: 'completed', sourceBotName: 'MuseBot' });
    expect(typeof report.generatedAt).toBe('string');
    expect(report.findings).toEqual([
      { severity: 'high', dimension: 'timing', title: 'Day 2 飯店入住衝突', description: FINDINGS[0]!.description, suggestion: FINDINGS[0]!.suggestion, actionTarget: { day: 2, entryId: 42 } },
      { severity: 'low', dimension: 'sights', title: '可加美麗海水族館', description: 'Day 5 北上順路', actionTarget: { day: 5 } },
    ]);
  });

  it('getHealthCheck 工具也回來源 Bot 名稱與產生時間', async () => {
    const client = await connect((await createToken(WRITE)).token);
    await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings: [] } });
    const r = await client.callTool({ name: 'getHealthCheck', arguments: { tripId: TRIP } });
    expect(r.isError, text(r)).toBeFalsy();
    expect((r.structuredContent as { report: Record<string, unknown> }).report).toMatchObject({ findings: [], sourceBotName: 'MuseBot' });
    await client.close();
  });

  it('覆蓋既有的報告（含 pending）', async () => {
    await db.prepare("INSERT INTO trip_health_reports (trip_id, user_id, status, findings_json) VALUES (?, ?, 'pending', '[]')").bind(TRIP, userIdFor(OWNER)).run();
    const client = await connect((await createToken(WRITE)).token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings: [FINDINGS[1]] } });
    expect(r.isError, text(r)).toBeFalsy();
    const row = await reportRow(TRIP);
    expect(row!.status).toBe('completed');
    expect(JSON.parse(row!.findings_json as string)).toHaveLength(1);
    await client.close();
  });

  it('沒有 trips:write → 拒絕，不寫入', async () => {
    const client = await connect((await createToken({ scopes: ['trips:read'] })).token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings: FINDINGS } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('trips:write');
    expect(await reportRow(TRIP)).toBeNull();
    await client.close();
  });

  it('成員角色 viewer 的 Bot → 拒絕，不寫入', async () => {
    const client = await connect((await createToken(WRITE, viewerSession)).token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP_VIEWER_ONLY, findings: FINDINGS } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('PERM_DENIED');
    expect(await reportRow(TRIP_VIEWER_ONLY)).toBeNull();
    await client.close();
  });

  it('行程範圍外的行程 → 拒絕，不寫入', async () => {
    const client = await connect((await createToken({ ...WRITE, tripRange: { kind: 'selected', tripIds: [TRIP_SHARED] } })).token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP_OTHER, findings: FINDINGS } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('PERM_DENIED');
    expect(await reportRow(TRIP_OTHER)).toBeNull();
    await client.close();
  });

  it.each([
    ['severity 不合法', [FINDINGS[1], { ...FINDINGS[0], severity: 'critical' }], 'severity'],
    ['缺 title', [FINDINGS[1], { severity: 'low', description: 'x' }], 'title'],
    ['未知欄位', [FINDINGS[1], { ...FINDINGS[1], extra: 1 }], 'extra'],
    ['findings 不是陣列', { a: 1 }, 'findings'],
  ])('findings 格式錯誤（%s）→ 清楚的錯誤，整份不寫入', async (_label, findings, mention) => {
    const client = await connect((await createToken(WRITE)).token);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(mention);
    expect(await reportRow(TRIP)).toBeNull();
    await client.close();
  });

  it('REST 端點的格式錯誤回 DATA_VALIDATION 並指出欄位', async () => {
    const res = await api.request('PUT', `/api/trips/${TRIP}/health-check`, { as: OWNER, json: { findings: [{ severity: 'low', title: '', description: 'x' }] } });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string; message: string; detail?: string } };
    expect(body.error.code).toBe('DATA_VALIDATION');
    expect(JSON.stringify(body.error)).toContain('findings[0].title');
    expect(await reportRow(TRIP)).toBeNull();
  });

  it('MCP OAuth token：來源 Bot 名稱是已連結應用的名稱', async () => {
    const clientId = 'https://bot.example/client.json';
    await db.prepare("INSERT OR REPLACE INTO oauth_cimd_clients (client_id, client_name, redirect_uris, fetched_at, expires_at) VALUES (?, 'Claude', '[]', 0, 9e15)").bind(clientId).run();
    const tok = 'mcp-hr-oauth-token';
    await db.prepare("INSERT OR REPLACE INTO oauth_models (name, id, payload, expires_at) VALUES ('AccessToken', ?, ?, ?)").bind(tok, JSON.stringify({
      client_id: clientId, user_id: userIdFor(OWNER), scopes: ['trips:write'], grantId: 'grant-hr', aud: 'https://test.com/mcp', trip_range: { kind: 'all' },
    }), Date.now() + 3600_000).run();
    const client = await connect(tok);
    const r = await client.callTool({ name: 'saveHealthReport', arguments: { tripId: TRIP, findings: [] } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(await reportRow(TRIP)).toMatchObject({ source_bot_name: 'Claude', source_credential_id: 'grant-hr' });
    await client.close();
  });
});

describe('prompt「健檢這個行程」', () => {
  it('可被列出與取得，內容含檢查準則與 findings 格式', async () => {
    const client = await connect((await createToken({ scopes: ['trips:read'] })).token);
    const { prompts } = await client.listPrompts();
    const p = prompts.find((x) => x.name === 'healthCheckTrip');
    expect(p).toMatchObject({ title: '健檢這個行程' });
    const got = await client.getPrompt({ name: 'healthCheckTrip', arguments: { tripId: TRIP } });
    const body = got.messages.map((m) => (m.content as { text?: string }).text ?? '').join('\n');
    for (const s of ['timing', 'distance', 'meals', 'sights', 'hotel', 'high', 'medium', 'low', 'saveHealthReport', 'action_target', TRIP]) {
      expect(body).toContain(s);
    }
    await client.close();
  });
});
