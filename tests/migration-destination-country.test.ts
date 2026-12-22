import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

describe('0120 目的地的國家', () => {
  it('既有的行程與目的地保留，新欄位都是 NULL', () => {
    d1 = createD1({ through: 119 });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'a@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('t1', 't1', 'u1', 'T', 'JP')").run();
    raw.prepare("INSERT INTO trip_destinations (trip_id, dest_order, name, lat, lng) VALUES ('t1', 1, '大阪', 34.7, 135.5)").run();
    d1.applyMigrationsAfter(119);
    expect(raw.prepare('SELECT countries, destination_countries FROM trips').all()).toEqual([{ countries: 'JP', destination_countries: null }]);
    expect(raw.prepare('SELECT name, lat, lng, country FROM trip_destinations').all()).toEqual([{ name: '大阪', lat: 34.7, lng: 135.5, country: null }]);
  });
});
