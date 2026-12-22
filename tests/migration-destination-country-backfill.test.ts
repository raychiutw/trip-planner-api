import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

type Trip = { id: string; countries: string | null; source?: string | null; dests: { name: string; country?: string }[] };

function migrate(trips: Trip[]) {
  d1 = createD1({ through: 120 });
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
  for (const t of trips) {
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries, destination_countries) VALUES (?, ?, 'u1', ?, ?, ?)").run(t.id, t.id, t.id, t.countries, t.source ?? null);
    t.dests.forEach((d, i) => raw.prepare('INSERT INTO trip_destinations (trip_id, dest_order, name, country) VALUES (?, ?, ?, ?)').run(t.id, i + 1, d.name, d.country ?? null));
  }
  d1.applyMigrationsAfter(120);
  return Object.fromEntries(trips.map((t) => {
    const row = raw.prepare('SELECT countries, destination_countries FROM trips WHERE id = ?').get(t.id) as { countries: string | null; destination_countries: string | null };
    const dests = raw.prepare('SELECT country FROM trip_destinations WHERE trip_id = ? ORDER BY dest_order').all(t.id) as { country: string | null }[];
    return [t.id, [row.countries, row.destination_countries, dests.map((d) => d.country)]];
  }));
}

describe('0121 回填既有目的地的國家', () => {
  it('依名稱補目的地國家，並記下行程國家的來源', () => {
    expect(migrate([
      { id: 'jp', countries: 'JP', dests: [{ name: '那霸' }, { name: '本部・恩納' }, { name: '中部' }] },
      { id: 'tw', countries: 'TW', dests: [{ name: '臺東' }, { name: '台北' }] },
      { id: 'cn', countries: 'CN', dests: [{ name: '上海' }] },
    ])).toEqual({
      jp: ['JP', 'JP', ['JP', 'JP', 'JP']],
      tw: ['TW', 'TW', ['TW', 'TW']],
      cn: ['CN', 'CN', ['CN']],
    });
  });

  it('行程沒有國家時用目的地補上', () => {
    expect(migrate([
      { id: 'null', countries: null, dests: [{ name: '東京都' }] },
      { id: 'blank', countries: '', dests: [{ name: '東京' }, { name: '台北' }] },
    ])).toEqual({ null: ['JP', 'JP', ['JP']], blank: ['JP,TW', 'JP,TW', ['JP', 'TW']] });
  });

  it('不是由目的地帶入的國家不記為來源，行程國家不變', () => {
    expect(migrate([{ id: 't', countries: 'KR, jp', dests: [{ name: '東京' }] }]))
      .toEqual({ t: ['KR, jp', 'JP', ['JP']] });
  });

  it('與行程國家衝突或認不得的名稱保持 NULL', () => {
    expect(migrate([
      { id: 'conflict', countries: 'TW', dests: [{ name: '中部' }] },
      { id: 'unknown', countries: 'JP', dests: [{ name: '某地' }] },
    ])).toEqual({ conflict: ['TW', null, [null]], unknown: ['JP', null, [null]] });
  });

  it('已經有的國家與來源不覆寫', () => {
    expect(migrate([{ id: 't', countries: 'JP,KR', source: 'KR', dests: [{ name: '東京', country: 'KR' }, { name: '沖繩' }] }]))
      .toEqual({ t: ['JP,KR', 'KR', ['KR', 'JP']] });
  });
});
