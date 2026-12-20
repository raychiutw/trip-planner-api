import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

describe('0113 清除已刪除行程留下的 trip_permissions', () => {
  it('行程已不存在的成員權限列被刪除；現存行程的成員權限保留', () => {
    d1 = createD1({ through: 112 });
    const raw = d1.raw;
    raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com'), ('u2', 'member@example.com')").run();
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title, countries) VALUES ('alive', 'alive', 'u1', 'Alive', 'JP')").run();
    raw.prepare(
      `INSERT INTO trip_permissions (user_id, trip_id, role) VALUES
         ('u1', 'alive', 'owner'), ('u2', 'alive', 'member'),
         ('u1', 'gone', 'owner'), ('u2', 'gone', 'member')`,
    ).run();

    d1.applyMigrationsAfter(112);

    const rows = raw.prepare('SELECT user_id, trip_id, role FROM trip_permissions ORDER BY trip_id, user_id').all();
    expect(rows).toEqual([
      { user_id: 'u1', trip_id: 'alive', role: 'owner' },
      { user_id: 'u2', trip_id: 'alive', role: 'member' },
    ]);
  });
});
