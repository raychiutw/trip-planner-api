/**
 * 行程筆記 AI 項目的維護、排除與恢復：走 HTTP 邊界。
 * 認證一律經 middleware 的真實 bearer token（行程 owner）。
 * 共用 D1：行程、email 都用 `s14-ai` 專屬前綴，afterAll 清掉自己的資料。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../../src/env';
import { createApi, type Api } from './http';
import { mockEnv, seedTrip, seedUser } from './helpers';
import { cleanupNotes } from './cleanup-notes';
import { createTestDb, disposeMiniflare } from './setup';

const PREFIX = 's14-ai';
let db: D1Database;
let env: Env;
let api: Api;
const ownerEmail = `${PREFIX}-owner@note-ai.test`;
let sequence = 0;

beforeAll(async () => {
  db = await createTestDb();
  env = mockEnv(db);
  api = createApi({ env });
  await seedUser(db, ownerEmail);
}, 90000);

afterAll(async () => {
  await cleanupNotes(db, PREFIX);
  await disposeMiniflare();
});

async function freshTrip() {
  const tripId = `${PREFIX}-trip-${++sequence}`;
  await seedTrip(db, { id: tripId, owner: ownerEmail });
  return tripId;
}

/** 注入競態：第一次 `batch` 之前先執行 `race`，模擬套用前同時發生的人工維護。 */
function apiWithBatchRace(race: () => Promise<void>): Api {
  let injected = false;
  const raceDb = new Proxy(db, {
    get(target, property) {
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (!injected) {
            injected = true;
            await race();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
  return createApi({ env: { ...env, DB: raceDb } });
}

/** 以行程 owner 的身分呼叫。`target` 換成注入競態的 api 時，token 必須先由正常的 api 簽出。 */
async function owner(method: string, path: string, json?: unknown, target: Api = api) {
  return target.request(method, path, { bearer: await api.tokenFor(ownerEmail), json });
}

describe('人工維護、排除與恢復', () => {
  it('人工新增與編輯會維護主題鍵，供生成中的 DB guard 去重', async () => {
    const tripId = await freshTrip();
    const created = await owner('POST', `/api/trips/${tripId}/notes/pretrip`, {
      title: '貨幣與付款',
      content: '人工內容',
    });
    expect(await created.json()).toMatchObject({
      origin: 'human',
      semanticKey: 'currency',
      version: 0,
    });

    const row = await db.prepare(
      `SELECT id FROM trip_pretrip_notes WHERE trip_id = ?`,
    ).bind(tripId).first<{ id: number }>();
    const edited = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${row!.id}`, {
      title: '插座規格',
      expectedVersion: 0,
    });
    expect(await edited.json()).toMatchObject({
      origin: 'human',
      semanticKey: 'electricity',
      version: 1,
    });
  });

  it('編輯 AI 項目轉成人工維護；可交還 AI，純人工項目不可交還', async () => {
    const tripId = await freshTrip();
    const aiRow = await db.prepare(
      `INSERT INTO trip_pretrip_notes
         (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
       VALUES (?, 'AI 提醒', '原內容', 1, 'general-tips', 'ai', 'ai', NULL)
       RETURNING id, version`,
    ).bind(tripId).first<{ id: number; version: number }>();
    const humanRow = await db.prepare(
      `INSERT INTO trip_pretrip_notes (trip_id, title, content)
       VALUES (?, '人工提醒', '內容') RETURNING id, version`,
    ).bind(tripId).first<{ id: number; version: number }>();

    const markedHuman = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${aiRow!.id}/maintenance`, {
      managedBy: 'human',
      expectedVersion: aiRow!.version,
    });
    expect(await markedHuman.json()).toMatchObject({
      origin: 'ai',
      managedBy: 'human',
      semanticKey: 'tips:ai提醒',
    });

    const edited = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${aiRow!.id}`, {
      title: '插座規格',
      expectedVersion: 1,
    });
    expect(await edited.json()).toMatchObject({
      origin: 'ai',
      managedBy: 'human',
      semanticKey: 'tips:electricity',
    });

    const returned = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${aiRow!.id}/maintenance`, {
      managedBy: 'ai',
      expectedVersion: 2,
    });
    expect(returned.status).toBe(200);
    expect(await returned.json()).toMatchObject({ origin: 'ai', managedBy: 'ai' });

    const rejected = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${humanRow!.id}/maintenance`, {
      managedBy: 'ai',
      expectedVersion: humanRow!.version,
    });
    expect(rejected.status).toBe(409);
    expect((await rejected.json() as any).error.code).toBe('NOTES_AI_NOT_REASSIGNABLE');
  });

  it('刪除 AI 維護項目建立 tombstone；可列出並單筆恢復', async () => {
    const tripId = await freshTrip();
    const row = await db.prepare(
      `INSERT INTO trip_emergency_contacts
         (trip_id, name, phone, kind, ai_generated, origin, managed_by, semantic_key)
       VALUES (?, '日本警察', '110', 'police', 1, 'ai', 'ai', 'emergency:police')
       RETURNING id`,
    ).bind(tripId).first<{ id: number }>();
    const deleted = await owner('DELETE', `/api/trips/${tripId}/notes/emergency/${row!.id}`);
    expect(await deleted.json()).toMatchObject({ ok: true, excluded: true });

    const listed = await owner('GET', `/api/trips/${tripId}/notes/emergency/exclusions`);
    const listBody = await listed.json() as any;
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]).toMatchObject({
      semanticKey: 'emergency:police',
      label: '日本警察',
    });

    const restored = await owner('DELETE', `/api/trips/${tripId}/notes/emergency/exclusions/${listBody.items[0].id}`);
    expect(restored.status).toBe(200);
    const remaining = await db.prepare(
      'SELECT COUNT(*) AS n FROM trip_note_ai_exclusions WHERE trip_id = ?',
    ).bind(tripId).first<{ n: number }>();
    expect(remaining?.n).toBe(0);
  });

  it('生成剛替換完成時刪除舊 ID，仍會刪掉同主題的新 AI row', async () => {
    const tripId = await freshTrip();
    const old = await db.prepare(
      `INSERT INTO trip_pretrip_notes
         (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
       VALUES (?, '貨幣與付款', '舊內容', 1, 'general-tips', 'ai', 'ai', 'tips:currency')
       RETURNING id`,
    ).bind(tripId).first<{ id: number }>();
    await db.prepare(
      `INSERT INTO trip_pretrip_notes
         (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
       VALUES (?, '人工維護貨幣', '不可刪除', 1, 'general-tips', 'ai', 'human', 'tips:currency')`,
    ).bind(tripId).run();
    const raced = apiWithBatchRace(async () => {
      await db.prepare('DELETE FROM trip_pretrip_notes WHERE id = ?').bind(old!.id).run();
      await db.prepare(
        `INSERT INTO trip_pretrip_notes
           (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
         VALUES (?, '當地貨幣', '新內容', 1, 'general-tips', 'ai', 'ai', 'tips:currency')`,
      ).bind(tripId).run();
    });

    const deleted = await owner('DELETE', `/api/trips/${tripId}/notes/pretrip/${old!.id}`, undefined, raced);

    expect(await deleted.json()).toMatchObject({ ok: true, excluded: true });
    expect(await db.prepare(
      `SELECT title, managed_by FROM trip_pretrip_notes WHERE trip_id = ?`,
    ).bind(tripId).all()).toMatchObject({
      results: [{ title: '人工維護貨幣', managed_by: 'human' }],
    });
  });
});

describe('權限與版本檢查（補強既有行為的守門）', () => {
  const strangerEmail = `${PREFIX}-stranger@note-ai.test`;

  it('非行程成員不能讀排除清單，也不能維護、新增或刪除筆記', async () => {
    const tripId = await freshTrip();
    await seedUser(db, strangerEmail);
    const aiRow = await db.prepare(
      `INSERT INTO trip_pretrip_notes
         (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
       VALUES (?, 'AI 提醒', '原內容', 1, 'general-tips', 'ai', 'ai', 'tips:x') RETURNING id, version`,
    ).bind(tripId).first<{ id: number; version: number }>();
    const contact = await db.prepare(
      `INSERT INTO trip_emergency_contacts
         (trip_id, name, phone, kind, ai_generated, origin, managed_by, semantic_key)
       VALUES (?, '日本警察', '110', 'police', 1, 'ai', 'ai', 'emergency:police') RETURNING id`,
    ).bind(tripId).first<{ id: number }>();
    const stranger = (method: string, path: string, json?: unknown) =>
      api.request(method, path, { as: strangerEmail, json });

    expect((await stranger('GET', `/api/trips/${tripId}/notes/emergency/exclusions`)).status).toBe(403);
    expect((await stranger('PATCH', `/api/trips/${tripId}/notes/pretrip/${aiRow!.id}/maintenance`, {
      managedBy: 'human', expectedVersion: aiRow!.version,
    })).status).toBe(403);
    expect((await stranger('POST', `/api/trips/${tripId}/notes/pretrip`, { title: '入侵', content: 'x' })).status).toBe(403);
    expect((await stranger('DELETE', `/api/trips/${tripId}/notes/emergency/${contact!.id}`)).status).toBe(403);
    const exclusion = await db.prepare(
      `INSERT INTO trip_note_ai_exclusions (trip_id, doc_type, semantic_key, label)
       VALUES (?, 'emergency', 'emergency:police', '日本警察') RETURNING id`,
    ).bind(tripId).first<{ id: number }>();
    expect((await stranger('DELETE', `/api/trips/${tripId}/notes/emergency/exclusions/${exclusion!.id}`)).status).toBe(403);

    // 被擋下的請求不得改動資料
    expect(await db.prepare('SELECT managed_by, version FROM trip_pretrip_notes WHERE id = ?').bind(aiRow!.id).first())
      .toEqual({ managed_by: 'ai', version: aiRow!.version });
    expect((await db.prepare('SELECT COUNT(*) AS n FROM trip_pretrip_notes WHERE trip_id = ?').bind(tripId).first<{ n: number }>())!.n).toBe(1);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM trip_emergency_contacts WHERE trip_id = ?').bind(tripId).first<{ n: number }>())!.n).toBe(1);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM trip_note_ai_exclusions WHERE trip_id = ?').bind(tripId).first<{ n: number }>())!.n).toBe(1);
  });

  it('維護歸屬帶過期的 expectedVersion 回 409 STALE_ENTRY，且不改動資料', async () => {
    const tripId = await freshTrip();
    const aiRow = await db.prepare(
      `INSERT INTO trip_pretrip_notes
         (trip_id, title, content, ai_generated, ai_source, origin, managed_by, semantic_key)
       VALUES (?, 'AI 提醒', '原內容', 1, 'general-tips', 'ai', 'ai', 'tips:x') RETURNING id, version`,
    ).bind(tripId).first<{ id: number; version: number }>();

    const stale = await owner('PATCH', `/api/trips/${tripId}/notes/pretrip/${aiRow!.id}/maintenance`, {
      managedBy: 'human', expectedVersion: aiRow!.version + 5,
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as any).error.code).toBe('STALE_ENTRY');
    expect(await db.prepare('SELECT managed_by, version FROM trip_pretrip_notes WHERE id = ?').bind(aiRow!.id).first())
      .toEqual({ managed_by: 'ai', version: aiRow!.version });
  });
});
