import { describe, it, expect, afterEach } from 'vitest';
import { createD1 } from './support/d1';

/** trip-planner#1866（ADR-0018）：DROP AI 聊天殘留表與兩個 request_id 欄位。 */
let d1: ReturnType<typeof createD1>;
afterEach(() => d1?.close());

const PREV = 118;
const names = (type: string) =>
  (d1.raw.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all(type) as Array<{ name: string }>).map((r) => r.name);
const cols = (table: string) =>
  (d1.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name);

function seed() {
  d1 = createD1({ through: PREV });
  const raw = d1.raw;
  raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'owner@example.com')").run();
  for (const t of ['t1', 't2']) {
    raw.prepare("INSERT INTO trips (id, name, owner_user_id, title) VALUES (?, ?, 'u1', ?)").run(t, t, t);
  }
  raw.prepare("INSERT INTO trip_requests (id, trip_id, message, submitted_by) VALUES (1, 't1', 'hi', 'owner@example.com')").run();
  raw.prepare("INSERT INTO trip_note_ai_jobs (request_id, trip_id, doc_type) VALUES (1, 't1', 'tips')").run();
  raw.prepare(
    `INSERT INTO trip_health_reports (trip_id, user_id, status, request_id, findings_json, error_message, completed_at, source_bot_name, source_credential_id)
     VALUES ('t1', 'u1', 'completed', 1, '[{"a":1}]', 'e', '2026-01-01', 'bot', 'cred'),
            ('t2', 'u1', 'pending', NULL, NULL, NULL, NULL, NULL, NULL)`,
  ).run();
  raw.prepare(
    `INSERT INTO audit_log (trip_id, table_name, record_id, action, changed_by, request_id, diff_json, snapshot)
     VALUES ('t1', 'trip_requests', 1, 'update', 'x', NULL, '{"k":1}', 's'),
            ('t2', 'trip_entries', 9, 'insert', 'y', NULL, NULL, NULL)`,
  ).run();
}

describe('0119 DROP AI 聊天殘留', () => {
  it('舊表與兩個 request_id 欄位都不存在；requests 不存在也不報錯', () => {
    seed();
    expect(names('table')).toEqual(expect.arrayContaining(['trip_requests', 'trip_note_ai_jobs']));
    d1.applyMigrationsAfter(PREV);
    const tables = names('table');
    for (const t of ['trip_requests', 'requests', 'companion_request_actions', 'trip_note_ai_jobs', 'trip_note_ai_exclusions']) {
      expect(tables).not.toContain(t);
    }
    expect(cols('trip_health_reports')).not.toContain('request_id');
    expect(cols('audit_log')).not.toContain('request_id');
    expect(names('index').filter((i) => /request|trip_note_ai/.test(i))).toEqual([]);
  });

  it('trip_health_reports 其餘欄位、資料、索引、外鍵與 CHECK 不變', () => {
    seed();
    d1.applyMigrationsAfter(PREV);
    expect(cols('trip_health_reports')).toEqual([
      'trip_id', 'user_id', 'status', 'findings_json', 'error_message', 'created_at', 'completed_at', 'source_bot_name', 'source_credential_id',
    ]);
    const rows = d1.raw.prepare('SELECT trip_id, user_id, status, findings_json, error_message, completed_at, source_bot_name, source_credential_id FROM trip_health_reports ORDER BY trip_id').all();
    expect(rows).toEqual([
      { trip_id: 't1', user_id: 'u1', status: 'completed', findings_json: '[{"a":1}]', error_message: 'e', completed_at: '2026-01-01', source_bot_name: 'bot', source_credential_id: 'cred' },
      { trip_id: 't2', user_id: 'u1', status: 'pending', findings_json: null, error_message: null, completed_at: null, source_bot_name: null, source_credential_id: null },
    ]);
    expect(names('index')).toContain('idx_trip_health_reports_status');
    // 用還沒有報告的行程，避免被主鍵衝突蓋過 CHECK
    d1.raw.prepare("INSERT INTO trips (id, name, owner_user_id, title) VALUES ('t3', 't3', 'u1', 't3')").run();
    expect(() => d1.raw.prepare("INSERT INTO trip_health_reports (trip_id, user_id, status) VALUES ('t3', 'u1', 'bogus')").run()).toThrow(/CHECK/);
    d1.raw.prepare("INSERT INTO trip_health_reports (trip_id, user_id, status) VALUES ('t3', 'u1', 'failed')").run();
    const fks = d1.raw.prepare('PRAGMA foreign_key_list(trip_health_reports)').all() as Array<{ table: string; on_delete: string }>;
    expect(fks.map((f) => `${f.table}:${f.on_delete}`).sort()).toEqual(['trips:CASCADE', 'users:CASCADE']);
  });

  it('重建不會連帶刪掉 trips／users；刪行程仍會 CASCADE 健檢報告', () => {
    seed();
    d1.applyMigrationsAfter(PREV);
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM trips').get()).toEqual({ n: 2 });
    expect(d1.raw.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
    d1.raw.prepare("DELETE FROM trips WHERE id = 't2'").run();
    expect(d1.raw.prepare('SELECT trip_id FROM trip_health_reports').all()).toEqual([{ trip_id: 't1' }]);
  });

  it('audit_log 其他資料不變（含 table_name 為 trip_requests 的舊紀錄）', () => {
    seed();
    d1.applyMigrationsAfter(PREV);
    expect(cols('audit_log')).toEqual([
      'id', 'trip_id', 'table_name', 'record_id', 'action', 'changed_by', 'changed_by_user_id', 'diff_json', 'snapshot', 'created_at', 'companion_failure_reason',
    ]);
    expect(d1.raw.prepare('SELECT trip_id, table_name, record_id, action, changed_by, diff_json, snapshot FROM audit_log ORDER BY id').all()).toEqual([
      { trip_id: 't1', table_name: 'trip_requests', record_id: 1, action: 'update', changed_by: 'x', diff_json: '{"k":1}', snapshot: 's' },
      { trip_id: 't2', table_name: 'trip_entries', record_id: 9, action: 'insert', changed_by: 'y', diff_json: null, snapshot: null },
    ]);
  });

  it('其他表不受影響（表清單只少了被 DROP 的那幾張）', () => {
    d1 = createD1({ through: PREV });
    const before = names('table');
    d1.applyMigrationsAfter(PREV);
    const dropped = ['trip_requests', 'companion_request_actions', 'trip_note_ai_jobs', 'trip_note_ai_exclusions'];
    expect(names('table')).toEqual(before.filter((t) => !dropped.includes(t)));
  });
});
