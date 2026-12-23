// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb, disposeMiniflare } from './setup';
import { mockEnv } from './helpers';
import { createApi, type Api } from './http';
import { cleanupTrips } from './cleanup-trips';

const EMAIL = 'trip-countries@example.com';

let db: D1Database;
let api: Api;

beforeAll(async () => {
  db = await createTestDb();
  api = createApi({ env: mockEnv(db) });
}, 30000);

afterAll(async () => {
  const owned = await db.prepare('SELECT t.id FROM trips t JOIN users u ON u.id = t.owner_user_id WHERE u.email = ?')
    .bind(EMAIL).all<{ id: string }>();
  await cleanupTrips(db, owned.results.map((r) => r.id));
  await disposeMiniflare();
});

const base = { name: '國家測試', startDate: '2027-04-01', endDate: '2027-04-02' };

async function createTrip(body: Record<string, unknown>) {
  return api.request('POST', '/api/trips', { as: EMAIL, json: { ...base, ...body } });
}

async function countriesOf(tripId: string) {
  const res = await api.request('GET', `/api/trips/${tripId}`, { as: EMAIL });
  expect(res.status).toBe(200);
  return ((await res.json()) as { countries: string | null }).countries;
}

describe('POST /api/trips 的國家', () => {
  it('沒給國家 → 國家為空，不補 JP', async () => {
    const res = await createTrip({});
    expect(res.status).toBe(201);
    const { tripId } = (await res.json()) as { tripId: string };
    expect(await countriesOf(tripId)).toBeNull();
  });

  it('國家代碼不在常去國家清單內 → 400，不建立行程', async () => {
    const res = await createTrip({ countries: 'JP,XX' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('XX');
  });

  it('多個國家：去空白、轉大寫、去重複後存成逗號分隔', async () => {
    const res = await createTrip({ countries: ' kr , JP,kr' });
    expect(res.status).toBe(201);
    const { tripId } = (await res.json()) as { tripId: string };
    expect(await countriesOf(tripId)).toBe('KR,JP');
  });
});

describe('PUT /api/trips/:id 的國家', () => {
  async function newTrip(countries?: string) {
    const res = await createTrip(countries === undefined ? {} : { countries });
    return ((await res.json()) as { tripId: string }).tripId;
  }
  const put = (tripId: string, body: unknown) => api.request('PUT', `/api/trips/${tripId}`, { as: EMAIL, json: body });

  it('改成清單內的國家', async () => {
    const tripId = await newTrip('JP');
    expect((await put(tripId, { countries: 'th,vn' })).status).toBe(200);
    expect(await countriesOf(tripId)).toBe('TH,VN');
  });

  it('國家代碼不在清單內 → 400，原值不變', async () => {
    const tripId = await newTrip('JP');
    expect((await put(tripId, { countries: 'ZZ' })).status).toBe(400);
    expect(await countriesOf(tripId)).toBe('JP');
  });

  it('移除所有國家 → 國家為空', async () => {
    const tripId = await newTrip('JP');
    expect((await put(tripId, { countries: '' })).status).toBe(200);
    expect(await countriesOf(tripId)).toBeNull();
  });

  it('沒帶國家的修改不動既有國家（即使不在清單內）', async () => {
    const tripId = await newTrip();
    await db.prepare("UPDATE trips SET countries = 'Japan' WHERE id = ?").bind(tripId).run();
    expect((await put(tripId, { title: '只改標題' })).status).toBe(200);
    expect(await countriesOf(tripId)).toBe('Japan');
  });
});

describe('POST /api/trips/import 的國家', () => {
  const importTrip = (meta: Record<string, unknown>) => api.request('POST', '/api/trips/import', {
    as: EMAIL,
    json: { schemaVersion: 1, meta: { name: '國家匯入', ...meta }, days: [{ dayNum: 1, date: '2027-04-01', timeline: [] }] },
  });

  it('匯入檔沒有國家 → 國家為空，不補 JP', async () => {
    const res = await importTrip({});
    expect(res.status).toBe(201);
    const { tripId } = (await res.json()) as { tripId: string };
    expect(await countriesOf(tripId)).toBeNull();
  });

  it('匯入檔的國家只保留清單內的代碼', async () => {
    const res = await importTrip({ countries: 'jp,Japan,KR' });
    expect(res.status).toBe(201);
    const { tripId } = (await res.json()) as { tripId: string };
    expect(await countriesOf(tripId)).toBe('JP,KR');
  });
});


describe('POST /api/share/:token/clone 的國家', () => {
  const CLONER = 'trip-countries-cloner@example.com';

  afterAll(async () => {
    const owned = await db.prepare('SELECT t.id FROM trips t JOIN users u ON u.id = t.owner_user_id WHERE u.email = ?')
      .bind(CLONER).all<{ id: string }>();
    await cleanupTrips(db, owned.results.map((r) => r.id));
  });

  it('來源行程沒有國家 → 複製出的行程也沒有國家，不補 JP', async () => {
    const created = await createTrip({});
    const { tripId } = (await created.json()) as { tripId: string };
    const share = await api.request('POST', `/api/trips/${tripId}/shares`, { as: EMAIL, json: {} });
    const { token } = (await share.json()) as { token: string };

    const res = await api.request('POST', `/api/share/${token}/clone`, { as: CLONER, headers: { 'CF-Connecting-IP': '198.51.100.218' } });
    expect(res.status).toBe(201);
    const cloneId = ((await res.json()) as { tripId: string }).tripId;
    const row = await db.prepare('SELECT countries FROM trips WHERE id = ?').bind(cloneId).first<{ countries: string | null }>();
    expect(row?.countries).toBeNull();
  });
});

describe('目的地的國家與由目的地帶入的國家（trip-planner#1891）', () => {
  type TripBody = { countries: string | null; destinationCountries: string | null; destinations: Array<{ name: string; country: string | null }> };
  const read = async (tripId: string, as = EMAIL) => {
    const res = await api.request('GET', `/api/trips/${tripId}`, { as });
    expect(res.status).toBe(200);
    return (await res.json()) as TripBody;
  };
  const put = (tripId: string, body: unknown) => api.request('PUT', `/api/trips/${tripId}`, { as: EMAIL, json: body });
  const newTrip = async (body: Record<string, unknown>) => {
    const res = await createTrip(body);
    expect(res.status).toBe(201);
    return ((await res.json()) as { tripId: string }).tripId;
  };
  const withSource = {
    countries: 'JP,KR',
    destination_countries: 'jp',
    destinations: [{ name: '大阪', country: 'jp' }, { name: '里約', country: 'BR' }, { name: '不明' }],
  };
  const expectSource = (trip: TripBody) => {
    expect(trip.countries).toBe('JP,KR');
    expect(trip.destinationCountries).toBe('JP');
    expect(trip.destinations.map((d) => d.country)).toEqual(['JP', 'BR', null]);
  };

  it('新增行程：存下並回傳目的地的國家與由目的地帶入的國家', async () => {
    expectSource(await read(await newTrip(withSource)));
  });

  it('更新行程：存下並回傳目的地的國家與由目的地帶入的國家', async () => {
    const tripId = await newTrip({});
    expect((await put(tripId, withSource)).status).toBe(200);
    expectSource(await read(tripId));
  });

  it('舊用戶端沒送新欄位：照常寫入，國家來源為 null', async () => {
    const tripId = await newTrip({ countries: 'JP', destinations: [{ name: '大阪' }] });
    expect(await read(tripId)).toMatchObject({ countries: 'JP', destinationCountries: null, destinations: [{ name: '大阪', country: null }] });
  });

  it('舊用戶端改了國家卻沒送來源：來源清成 null，不沿用過期的紀錄', async () => {
    const tripId = await newTrip(withSource);
    expect((await put(tripId, { countries: 'JP,TH' })).status).toBe(200);
    expect(await read(tripId)).toMatchObject({ countries: 'JP,TH', destinationCountries: null });
  });

  it('沒動國家的更新保留來源', async () => {
    const tripId = await newTrip(withSource);
    expect((await put(tripId, { title: '只改標題' })).status).toBe(200);
    expectSource(await read(tripId));
  });

  it('目的地的國家格式不對：存 null，不擋寫入', async () => {
    const tripId = await newTrip({ destinations: [{ name: '甲', country: 'Japan' }, { name: '乙', country: { a: 1 } }] });
    expect((await read(tripId)).destinations.map((d) => d.country)).toEqual([null, null]);
  });

  it('由目的地帶入的國家不在清單內 → 400', async () => {
    const res = await createTrip({ countries: 'JP', destination_countries: 'XX' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('destination_countries');
    const tripId = await newTrip({ countries: 'JP' });
    expect((await put(tripId, { countries: 'JP', destination_countries: 'XX' })).status).toBe(400);
  });

  it('從匯出檔匯入：保留目的地的國家與來源', async () => {
    const res = await api.request('POST', '/api/trips/import', {
      as: EMAIL,
      json: {
        schemaVersion: 1,
        meta: { name: '國家匯入', countries: 'JP,KR', destinationCountries: 'JP,XX', destinations: [{ name: '大阪', country: 'jp' }, { name: '里約', country: 'BR' }, { name: '不明', country: 'nope' }] },
        days: [{ dayNum: 1, date: '2027-04-01', timeline: [] }],
      },
    });
    expect(res.status).toBe(201);
    expectSource(await read(((await res.json()) as { tripId: string }).tripId));
  });

  it('從分享連結複製：保留目的地的國家與來源', async () => {
    const tripId = await newTrip(withSource);
    const share = await api.request('POST', `/api/trips/${tripId}/shares`, { as: EMAIL, json: {} });
    const { token } = (await share.json()) as { token: string };
    const res = await api.request('POST', `/api/share/${token}/clone`, { as: EMAIL, headers: { 'CF-Connecting-IP': '198.51.100.219' } });
    expect(res.status).toBe(201);
    expectSource(await read(((await res.json()) as { tripId: string }).tripId));
  });
});
