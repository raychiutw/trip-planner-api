import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

type Poi = { id: number; address?: string | null; lat?: number | null; lng?: number | null; country?: string; name?: string; type?: string; category?: string | null };

function setup() {
  d1 = createD1({ through: 117 });
  d1.raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
  return d1.raw;
}

function addPois(pois: Poi[]) {
  const stmt = d1.raw.prepare('INSERT INTO pois (id, type, name, category, address, lat, lng, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const p of pois) stmt.run(p.id, p.type ?? 'attraction', p.name ?? `p${p.id}`, p.category ?? null, p.address ?? null, p.lat ?? null, p.lng ?? null, p.country ?? 'JP');
}

let nextDay = 1;
function addTrip(id: string, countries: string | null, days: { hotel?: number; pois?: number[] }[]) {
  const raw = d1.raw;
  raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES (?, ?, 'u1', ?, ?)").run(id, id, id, countries);
  days.forEach((day, i) => {
    const dayId = nextDay++;
    raw.prepare('INSERT INTO trip_days (id, trip_id, day_num, hotel_poi_id) VALUES (?, ?, ?, ?)').run(dayId, id, i + 1, day.hotel ?? null);
    (day.pois ?? []).forEach((poiId, j) => {
      const entry = raw.prepare('INSERT INTO trip_entries (day_id, sort_order) VALUES (?, ?)').run(dayId, j + 1);
      raw.prepare('INSERT INTO trip_entry_pois (entry_id, poi_id, sort_order) VALUES (?, ?, 1)').run(Number(entry.lastInsertRowid), poiId);
    });
  });
}

const countryOf = () =>
  Object.fromEntries((d1.raw.prepare('SELECT id, country FROM pois ORDER BY id').all() as { id: number; country: string }[]).map((r) => [r.id, r.country]));

const countriesOf = () =>
  Object.fromEntries((d1.raw.prepare('SELECT id, countries FROM trips ORDER BY id').all() as { id: string; countries: string | null }[]).map((r) => [r.id, r.countries]));

describe('0118 依地點的地址與經緯度回填國家', () => {
  it('地點國家依地址判斷：台灣、日本（日文、羅馬拼音）、中國', () => {
    setup();
    addPois([
      { id: 1, address: '33758台灣桃園市大園區三石里航站南路9號' },
      { id: 2, address: '110台灣臺北市信義區西村里信義路五段No. 7號' },
      { id: 3, address: '929台灣屏東縣琉球鄉中福村三民路210號' },
      { id: 4, address: '中國上海市浦东新区花木路409号 邮政编码: 201204' },
      { id: 5, address: '150 Kagamizu, Naha, Okinawa 901-0142', country: 'TW' },
      { id: 6, address: '4-chōme-2-8 Shibakōen, Minato City', country: 'TW' },
      { id: 7, address: '日本東京都中央区銀座6-9-5', country: 'TW' },
      { id: 8, address: '〒279-0031 千葉県浦安市舞浜1-1', country: 'TW' },
      { id: 9, address: '8131 SE Powell Blvd, Portland, OR 97206美國' },
      { id: 10, address: '서울특별시 중구 명동길 14 대한민국' },
    ]);
    d1.applyMigrationsAfter(117);
    expect(countryOf()).toEqual({ 1: 'TW', 2: 'TW', 3: 'TW', 4: 'CN', 5: 'JP', 6: 'JP', 7: 'JP', 8: 'JP', 9: 'US', 10: 'KR' });
  });

  it('沒有地址時依經緯度判斷；範圍重疊或兩者都沒有就保留原值', () => {
    setup();
    addPois([
      { id: 1, lat: 22.3526, lng: 120.3844 },
      { id: 2, lat: 26.4425, lng: 127.7734, country: 'TW' },
      { id: 3, lat: 31.2433, lng: 121.5048 },
      { id: 4, lat: 35.1, lng: 129.05 },
      { id: 8, lat: 34.4, lng: 129.3, country: 'TW' },
      { id: 9, lat: 22.3, lng: 114.17, country: 'TW' },
      { id: 5 },
      { id: 6, country: 'TW' },
      { id: 7, address: 'TEST_PROBE' },
    ]);
    d1.applyMigrationsAfter(117);
    expect(countryOf()).toEqual({ 1: 'TW', 2: 'JP', 3: 'CN', 4: 'KR', 5: 'JP', 6: 'TW', 7: 'JP', 8: 'TW', 9: 'TW' });
  });

  it('地址與經緯度矛盾時保留原值；地址國家在重疊範圍內時以地址為準', () => {
    setup();
    addPois([
      { id: 1, address: '白塔心火葬墓地, XF28, Lishan, Tonghai County, Yuxi, Yunnan, China', lat: 26.5921, lng: 127.977 },
      { id: 2, address: '中國上海市浦东新区陆家嘴滨江大道', lat: 31.24336, lng: 121.50484 },
      { id: 3, address: '대한민국 부산광역시 해운대구', lat: 35.1631, lng: 129.1636 },
      { id: 4, address: '950台灣臺東縣臺東市自強里正氣北路240號', lat: 22.7554, lng: 121.138 },
    ]);
    d1.applyMigrationsAfter(117);
    expect(countryOf()).toEqual({ 1: 'JP', 2: 'CN', 3: 'KR', 4: 'TW' });
  });

  it('行程國家空白就補上、與地點完全不符就更正，依出現次數多到少；沒有地點或判斷不出的行程不動', () => {
    setup();
    addPois([
      { id: 1, address: '929台灣屏東縣琉球鄉中福村三民路210號' },
      { id: 2, lat: 22.3526, lng: 120.3844 },
      { id: 3, address: '中國上海市浦东新区花木路409号' },
      { id: 4, address: '150 Kagamizu, Naha, Okinawa 901-0142' },
      { id: 5 },
      { id: 6, address: '日本東京都中央区銀座6-9-5', country: 'TW' },
    ]);
    addTrip('t-tw', 'JP', [{ hotel: 1, pois: [2, 5] }]);
    addTrip('t-cn', 'CN', [{ pois: [3, 5] }]);
    addTrip('t-mix', 'JP', [{ hotel: 4, pois: [1, 4] }, { hotel: 4, pois: [1, 6] }]);
    addTrip('t-empty', 'KR', [{}]);
    addTrip('t-unknown', 'TW', [{ pois: [5] }]);
    addTrip('t-null', null, [{ pois: [4] }]);
    d1.applyMigrationsAfter(117);
    expect(countriesOf()).toEqual({ 't-tw': 'TW', 't-cn': 'CN', 't-mix': 'JP', 't-empty': 'KR', 't-unknown': 'TW', 't-null': 'JP' });
  });

  it('重跑結果相同，且不動分帳設定', () => {
    setup();
    addPois([{ id: 1, address: '110台灣臺北市信義區西村里信義路五段No. 7號' }, { id: 2, lat: 26.4425, lng: 127.7734 }]);
    addTrip('t1', 'KR', [{ pois: [1, 1, 2] }]);
    d1.raw.prepare("INSERT INTO trip_expense_settings (trip_id, travel_currencies, version) VALUES ('t1', '[\"JPY\"]', 0)").run();
    d1.applyMigrationsAfter(117);
    const first = { pois: countryOf(), trips: countriesOf() };
    // 只重跑 0118 本身（0119 起的 migration 含 DROP，本來就不可重跑）
    d1.raw.exec(readFileSync(join(__dirname, '../migrations/0118_backfill_poi_and_trip_countries.sql'), 'utf8'));
    expect({ pois: countryOf(), trips: countriesOf() }).toEqual(first);
    expect(first.trips).toEqual({ t1: 'TW,JP' });
    expect(d1.raw.prepare('SELECT travel_currencies, version FROM trip_expense_settings').all()).toEqual([{ travel_currencies: '["JPY"]', version: 0 }]);
  });

  it('行程國家不算機場；機場地點本身的國家照樣修正；只有機場的行程不動', () => {
    setup();
    addPois([
      { id: 1, name: '臺灣桃園國際機場', lat: 25.0804884, lng: 121.2311579 },
      { id: 2, name: '那覇空港', type: 'transport', category: 'airport', lat: 26.2058, lng: 127.6461 },
      { id: 3, name: 'Kansai International Airport', type: 'transport', lat: 34.4320, lng: 135.2304, country: 'TW' },
      { id: 4, address: '150 Kagamizu, Naha, Okinawa 901-0142' },
      { id: 5, name: '那霸機場', category: 'airport', lat: 26.2058, lng: 127.6461 },
    ]);
    addTrip('t-okinawa', 'JP', [{ pois: [1, 2, 4] }, { pois: [5, 1] }]);
    addTrip('t-airports', 'KR', [{ pois: [1, 3] }]);
    d1.applyMigrationsAfter(117);
    expect(countryOf()).toEqual({ 1: 'TW', 2: 'JP', 3: 'JP', 4: 'JP', 5: 'JP' });
    expect(countriesOf()).toEqual({ 't-okinawa': 'JP', 't-airports': 'KR' });
  });

  it('行程原本有國家時只更正完全不符的：原國家仍出現在地點裡就不動，部分出現也不動', () => {
    setup();
    addPois([
      { id: 1, name: '臺北市', address: '台灣臺北市', lat: 25.0329636, lng: 121.5654268 },
      { id: 2, address: '150 Kagamizu, Naha, Okinawa 901-0142' },
      { id: 3, address: '日本東京都中央区銀座6-9-5', country: 'TW' },
      { id: 4, address: '中國上海市浦东新区花木路409号' },
    ]);
    addTrip('t-okinawa', 'JP', [{ pois: [1, 2] }, { pois: [2, 3] }]);
    addTrip('t-minor', 'TW', [{ pois: [1, 2, 3] }]);
    addTrip('t-partial', 'JP,KR', [{ pois: [2, 3] }]);
    addTrip('t-format', ' jp , tw ', [{ pois: [2, 1] }]);
    addTrip('t-wrong', 'JP,KR', [{ pois: [4] }]);
    addTrip('t-blank', '', [{ pois: [1, 4, 4] }]);
    d1.applyMigrationsAfter(117);
    expect(countriesOf()).toEqual({
      't-blank': 'CN,TW',
      't-format': ' jp , tw ',
      't-minor': 'TW',
      't-okinawa': 'JP',
      't-partial': 'JP,KR',
      't-wrong': 'CN',
    });
  });
});
