import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv, seedTrip, seedUser, userIdFor } from './helpers';
import { sessionFor } from './account-session-helper';
import { createApi, type Api } from './http';

const OWNER = 'mcp-notes-owner@test.com';
const VIEWER = 'mcp-notes-viewer@test.com';
const TRIP = 'mcp-notes-trip';
const TRIP_OTHER = 'mcp-notes-other';

let db: D1Database;
let api: Api;
let ownerSession: string;
let viewerSession: string;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db, { SESSION_SECRET: 'test-secret-32-chars-long-enough' }) });
  await seedTrip(db, { id: TRIP, owner: OWNER, published: 0 });
  await seedTrip(db, { id: TRIP_OTHER, owner: OWNER, published: 0 });
  await seedUser(db, VIEWER);
  await db.prepare('INSERT INTO trip_permissions (user_id, trip_id, role) VALUES (?, ?, ?)').bind(userIdFor(VIEWER), TRIP, 'viewer').run();
  ownerSession = (await sessionFor(db, OWNER, userIdFor(OWNER))).bearer;
  viewerSession = (await sessionFor(db, VIEWER, userIdFor(VIEWER))).bearer;
});

beforeEach(async () => {
  await db.prepare('DELETE FROM access_tokens').run();
  await db.prepare('DELETE FROM rate_limit_buckets').run();
  for (const t of ['trip_flights', 'trip_lodgings', 'trip_reservations', 'trip_pretrip_notes', 'trip_emergency_contacts', 'trip_note_ai_exclusions']) {
    await db.prepare(`DELETE FROM ${t}`).run();
  }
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
  const client = new Client({ name: 'test-tool', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const transport = new StreamableHTTPClientTransport(new URL('https://test.com/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: (input, init) => api.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  return client;
}

async function bot(scopes: string[], extra: Record<string, unknown> = {}, bearer = ownerSession): Promise<Client> {
  return connect((await createToken({ scopes, ...extra }, bearer)).token);
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;
const text = (r: ToolResult) => (r.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('');
const data = <T = Record<string, unknown>>(r: ToolResult) => r.structuredContent as T;

describe('新增筆記', () => {
  it('addFlight：寫入立即生效，帶來源 Bot 名稱與時間，getTripNotes 讀得到', async () => {
    const client = await bot(['trips:write']);
    const r = await client.callTool({ name: 'addFlight', arguments: { tripId: TRIP, airline: '星宇', flight_no: 'JX800', depart_at: '2026-12-20T08:00' } });
    expect(r.isError, text(r)).toBeFalsy();
    expect(data(r)).toMatchObject({ flightNo: 'JX800', origin: 'ai', managedBy: 'ai', botName: 'MuseBot' });
    expect(typeof data(r).botWrittenAt).toBe('string');

    const notes = await client.callTool({ name: 'getTripNotes', arguments: { tripId: TRIP } });
    const flights = data<{ flights: Array<Record<string, unknown>> }>(notes).flights;
    expect(flights).toHaveLength(1);
    expect(flights[0]).toMatchObject({ flightNo: 'JX800', botName: 'MuseBot' });
    expect(typeof flights[0]!.botWrittenAt).toBe('string');
    await client.close();
  });
});

describe('權限', () => {
  it('新增、修改需要 trips:write，刪除需要 trips:delete；行程範圍外與 viewer 被拒', async () => {
    const readOnly = await bot(['trips:read']);
    const r1 = await readOnly.callTool({ name: 'addLodging', arguments: { tripId: TRIP, name: '那霸飯店' } });
    expect(r1.isError).toBe(true);
    expect(text(r1)).toContain('trips:write');
    await readOnly.close();

    const outOfRange = await bot(['trips:write'], { tripRange: { kind: 'selected', tripIds: [TRIP_OTHER] } });
    const r2 = await outOfRange.callTool({ name: 'addLodging', arguments: { tripId: TRIP, name: '那霸飯店' } });
    expect(r2.isError).toBe(true);
    expect(text(r2)).toContain('PERM_DENIED');
    await outOfRange.close();

    const viewer = await bot(['trips:write', 'trips:delete'], {}, viewerSession);
    const r3 = await viewer.callTool({ name: 'addLodging', arguments: { tripId: TRIP, name: '那霸飯店' } });
    expect(r3.isError).toBe(true);
    expect(text(r3)).toContain('PERM_DENIED');

    const writer = await bot(['trips:write']);
    const added = await writer.callTool({ name: 'addLodging', arguments: { tripId: TRIP, name: '那霸飯店', check_in_at: '2026-12-20T15:00' } });
    expect(added.isError, text(added)).toBeFalsy();
    const rowId = data<{ id: number }>(added).id;

    const updated = await writer.callTool({ name: 'updateLodging', arguments: { tripId: TRIP, rowId, booking_no: 'B-123' } });
    expect(updated.isError, text(updated)).toBeFalsy();
    expect(data(updated)).toMatchObject({ bookingNo: 'B-123', managedBy: 'ai', botName: 'MuseBot' });

    const viewerDelete = await viewer.callTool({ name: 'deleteLodging', arguments: { tripId: TRIP, rowId } });
    expect(viewerDelete.isError).toBe(true);
    await viewer.close();

    const writeDelete = await writer.callTool({ name: 'deleteLodging', arguments: { tripId: TRIP, rowId } });
    expect(writeDelete.isError).toBe(true);
    expect(text(writeDelete)).toContain('trips:delete');
    await writer.close();

    const deleter = await bot(['trips:delete']);
    const removed = await deleter.callTool({ name: 'deleteLodging', arguments: { tripId: TRIP, rowId } });
    expect(removed.isError, text(removed)).toBeFalsy();
    expect(await db.prepare('SELECT 1 FROM trip_lodgings WHERE id = ?').bind(rowId).first()).toBeNull();
    await deleter.close();
  });
});

describe('人工維護的項目', () => {
  it('Bot 修改或刪除使用者自己新增的項目被拒', async () => {
    const human = await api.request('POST', `/api/trips/${TRIP}/notes/reservations`, { as: OWNER, json: { title: '燒肉晚餐', reserved_at: '2026-12-21T19:00' } });
    expect(human.status).toBe(201);
    const rowId = (await human.json() as { id: number }).id;

    const client = await bot(['trips:write', 'trips:delete']);
    const update = await client.callTool({ name: 'updateReservation', arguments: { tripId: TRIP, rowId, party_size: 4 } });
    expect(update.isError).toBe(true);
    expect(text(update)).toContain('NOTES_HUMAN_MANAGED');
    const remove = await client.callTool({ name: 'deleteReservation', arguments: { tripId: TRIP, rowId } });
    expect(remove.isError).toBe(true);
    expect(text(remove)).toContain('NOTES_HUMAN_MANAGED');
    expect(await db.prepare('SELECT party_size FROM trip_reservations WHERE id = ?').bind(rowId).first()).toEqual({ party_size: 0 });
    await client.close();
  });

  it('使用者改過 Bot 寫入的項目後轉為人工維護，Bot 不能再改', async () => {
    const client = await bot(['trips:write']);
    const added = await client.callTool({ name: 'addPretripNote', arguments: { tripId: TRIP, section: '貨幣', title: '日圓現金', content: '準備 3 萬日圓' } });
    expect(added.isError, text(added)).toBeFalsy();
    const rowId = data<{ id: number }>(added).id;

    const edit = await api.request('PATCH', `/api/trips/${TRIP}/notes/pretrip/${rowId}`, { as: OWNER, json: { content: '準備 5 萬日圓' } });
    expect(edit.status).toBe(200);
    expect(await edit.json()).toMatchObject({ managedBy: 'human' });

    const update = await client.callTool({ name: 'updatePretripNote', arguments: { tripId: TRIP, rowId, content: '準備 1 萬日圓' } });
    expect(update.isError).toBe(true);
    expect(text(update)).toContain('NOTES_HUMAN_MANAGED');
    await client.close();
  });
});

describe('去重', () => {
  it('重複新增同一筆航班不產生第二筆，回傳既有的那筆', async () => {
    const client = await bot(['trips:write']);
    const args = { tripId: TRIP, flight_no: 'JX 800', depart_at: '2026-12-20T08:00' };
    const first = await client.callTool({ name: 'addFlight', arguments: args });
    const second = await client.callTool({ name: 'addFlight', arguments: { ...args, flight_no: 'jx800', airline: '星宇' } });
    expect(second.isError, text(second)).toBeFalsy();
    expect(data(second)).toMatchObject({ id: data(first).id, duplicate: true });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_flights WHERE trip_id = ?').bind(TRIP).first()).toEqual({ n: 1 });
    await client.close();
  });

  it('與人工項目同主題的行前須知、同類的緊急聯絡不重複新增', async () => {
    await api.request('POST', `/api/trips/${TRIP}/notes/pretrip`, { as: OWNER, json: { section: '插座', title: '電壓', content: '100V' } });
    await api.request('POST', `/api/trips/${TRIP}/notes/emergency`, { as: OWNER, json: { name: '沖繩警察', phone: '110', kind: 'police' } });

    const client = await bot(['trips:write']);
    const tip = await client.callTool({ name: 'addPretripNote', arguments: { tripId: TRIP, section: '電器', title: '插頭與變壓器', content: 'A 型插頭' } });
    expect(data(tip)).toMatchObject({ duplicate: true, origin: 'human' });
    const police = await client.callTool({ name: 'addEmergencyContact', arguments: { tripId: TRIP, name: '警察', kind: 'police', phone: '110' } });
    expect(data(police)).toMatchObject({ duplicate: true, origin: 'human' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_pretrip_notes WHERE trip_id = ?').bind(TRIP).first()).toEqual({ n: 1 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_emergency_contacts WHERE trip_id = ?').bind(TRIP).first()).toEqual({ n: 1 });
    await client.close();
  });

  it('已有排除紀錄的主題，Bot 仍可新增', async () => {
    await db.prepare(
      `INSERT INTO trip_note_ai_exclusions (trip_id, doc_type, semantic_key, label)
       VALUES (?, 'emergency', 'emergency:police', '警察'), (?, 'tips', 'tips:currency', '貨幣')`,
    ).bind(TRIP, TRIP).run();
    const client = await bot(['trips:write']);
    const police = await client.callTool({ name: 'addEmergencyContact', arguments: { tripId: TRIP, name: '警察', kind: 'police', phone: '110' } });
    expect(police.isError, text(police)).toBeFalsy();
    expect(data(police)).not.toHaveProperty('duplicate');
    const tip = await client.callTool({ name: 'addPretripNote', arguments: { tripId: TRIP, section: '貨幣', title: '匯率', content: '先換日圓' } });
    expect(tip.isError, text(tip)).toBeFalsy();
    expect(data(tip)).not.toHaveProperty('duplicate');
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_emergency_contacts WHERE trip_id = ?').bind(TRIP).first()).toEqual({ n: 1 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM trip_pretrip_notes WHERE trip_id = ?').bind(TRIP).first()).toEqual({ n: 1 });
    await client.close();
  });

  it('修改後與同區塊另一筆重複 → DATA_CONFLICT，不寫入', async () => {
    const client = await bot(['trips:write']);
    const first = await client.callTool({ name: 'addFlight', arguments: { tripId: TRIP, flight_no: 'JX800', depart_at: '2026-12-20T08:00' } });
    const second = await client.callTool({ name: 'addFlight', arguments: { tripId: TRIP, flight_no: 'JX802', depart_at: '2026-12-20T08:00' } });
    const rowId = data<{ id: number }>(second).id;
    expect(rowId).not.toBe(data<{ id: number }>(first).id);

    const update = await client.callTool({ name: 'updateFlight', arguments: { tripId: TRIP, rowId, flight_no: 'jx 800' } });
    expect(update.isError).toBe(true);
    expect(text(update)).toContain('DATA_CONFLICT');
    expect(await db.prepare('SELECT flight_no FROM trip_flights WHERE id = ?').bind(rowId).first()).toEqual({ flight_no: 'JX802' });

    const self = await client.callTool({ name: 'updateFlight', arguments: { tripId: TRIP, rowId, airline: '星宇' } });
    expect(self.isError, text(self)).toBeFalsy();
    await client.close();
  });

  it('修改後與同主題的人工行前須知重複 → DATA_CONFLICT', async () => {
    await api.request('POST', `/api/trips/${TRIP}/notes/pretrip`, { as: OWNER, json: { section: '插座', title: '電壓', content: '100V' } });
    const client = await bot(['trips:write']);
    const added = await client.callTool({ name: 'addPretripNote', arguments: { tripId: TRIP, section: '貨幣', title: '日圓現金', content: '準備 3 萬日圓' } });
    const rowId = data<{ id: number }>(added).id;
    const update = await client.callTool({ name: 'updatePretripNote', arguments: { tripId: TRIP, rowId, section: '電器', title: '插頭與變壓器' } });
    expect(update.isError).toBe(true);
    expect(text(update)).toContain('DATA_CONFLICT');
    await client.close();
  });
});

describe('遮罩', () => {
  it('緊急聯絡的新增、修改與讀取都不回傳電話與 email', async () => {
    const client = await bot(['trips:write']);
    const added = await client.callTool({ name: 'addEmergencyContact', arguments: { tripId: TRIP, name: '王小明', kind: 'personal', phone: '0912-345-678', email: 'dad@example.com' } });
    expect(added.isError, text(added)).toBeFalsy();
    expect(data(added)).not.toHaveProperty('phone');
    expect(data(added)).not.toHaveProperty('email');
    expect(text(added)).not.toContain('0912');

    const updated = await client.callTool({ name: 'updateEmergencyContact', arguments: { tripId: TRIP, rowId: data<{ id: number }>(added).id, relationship: '父親' } });
    expect(updated.isError, text(updated)).toBeFalsy();
    expect(text(updated)).not.toContain('0912');
    expect(text(updated)).not.toContain('dad@example.com');

    const notes = await client.callTool({ name: 'getTripNotes', arguments: { tripId: TRIP } });
    expect(text(notes)).not.toContain('0912');
    expect(data<{ emergencyContacts: Array<Record<string, unknown>> }>(notes).emergencyContacts[0]).toMatchObject({ name: '王小明', botName: 'MuseBot' });
    await client.close();
  });
});

describe('筆記 prompt', () => {
  it('可以列出與取得', async () => {
    const client = await bot(['trips:read']);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toContain('trip-notes');
    const prompt = await client.getPrompt({ name: 'trip-notes' });
    const body = prompt.messages.map((m) => (m.content.type === 'text' ? m.content.text : '')).join('');
    expect(body).toContain('addFlight');
    expect(body).toContain('NOTES_HUMAN_MANAGED');
    await client.close();
  });
});
