/**
 * ADR-0018：AI 聊天殘留清除後，src 不得再出現舊表名與 first-party tp-request 識別。
 * 讀原始碼；註解不豁免，避免之後有人從註解裡「復活」引用。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const SRC = join(__dirname, '..', '..', 'src');
const FILES = walk(SRC).filter((f) => /\.(ts|tsx|json)$/.test(f));

/** SQL 內的 requests 表：FROM／INTO／UPDATE／TABLE／JOIN 後接（可帶雙引號、單引號、反引號、方括號）的表名，或整段被引號包住的字串。 */
export const REQUESTS_TABLE_RE = /\b(?:FROM|INTO|UPDATE|TABLE|JOIN)\s+["'`[]?requests(?![\w])|['"`]requests['"`]/i;

const FORBIDDEN: Array<[string, RegExp]> = [
  ['trip_requests 表', /\btrip_requests\b/],
  ['requests 表（SQL 內）', REQUESTS_TABLE_RE],
  ['companion_request_actions 表', /companion_request_actions/],
  ['trip_note_ai_jobs 表', /trip_note_ai_jobs/],
  ['trip_note_ai_exclusions 表', /trip_note_ai_exclusions/],
  ['tripline-tp-request', /tripline-tp-request/],
  ['TP_REQUEST_CLIENT_ID', /TP_REQUEST_CLIENT_ID/],
  ['downscope', /downscope/i],
  ['restrict_trip／restrictTrip', /restrict_trip|restrictTrip/],
  ['X-Request-Scope', /X-Request-Scope/i],
  ['/api/requests 舊端點（含註解）', /\/api\/requests/],
];

describe('src 不留 AI 聊天殘留', () => {
  it.each(FORBIDDEN)('%s', (label, re) => {
    const hits = FILES
      .filter((f) => re.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(SRC.length + 1));
    expect(hits).toEqual([]);
  });

  it('erasure 已無任何例外：不再清這些表（表已於 #1866 DROP，留著 DELETE 會讓帳號刪除整批 500）', () => {
    const erasure = readFileSync(join(SRC, 'lib', 'erasure.ts'), 'utf8');
    expect(erasure).not.toMatch(/trip_requests|REQUESTS_TABLE|\brequests\b/);
  });
});

/**
 * audit_log、trip_health_reports 的 request_id 欄位已於 #1866 DROP。
 * 只擋 SQL 內的欄位引用（INSERT 欄位清單、SELECT／WHERE／SET、RETURNING 等），不擋 OAuth 的 `request_id` 參數（authorize 請求另一回事），
 * 所以只掃這兩張表會出現的檔案，並以「同檔含 audit_log 或 trip_health_reports」為條件。
 */
describe('audit／health 的 request_id 欄位已移除', () => {
  const touching = FILES.filter((f) => /audit_log|trip_health_reports/.test(readFileSync(f, 'utf8')));
  it('掃得到 audit_log／trip_health_reports 的原始碼（避免守門空轉）', () => {
    expect(touching.length).toBeGreaterThan(3);
  });
  it.each([
    ['snake_case request_id', /\brequest_id\b/],
    ['camelCase requestId（audit／health 參數與回應欄位）', /\brequestId\b/],
  ])('%s', (label, re) => {
    // `requestId` 另有 middleware 的 correlation id（c.set('requestId')）；這裡只掃碰 audit_log／trip_health_reports 的檔案，
    // 並排除 correlation id 的 `c.get('requestId')`／`c.set('requestId'`／AppEnv 的 `Variables: { requestId: string`。
    const hits = touching
      .filter((f) => re.test(readFileSync(f, 'utf8').replace(/c\.(?:get|set)\('requestId'|Variables: \{ requestId: string/g, '')))
      .map((f) => f.slice(SRC.length + 1))
      // 稽核查詢的 handler 與它的 OpenAPI 說明刻意保留 request_id 一詞：帶了回 400。
      .filter((f) => !(label.startsWith('snake') && ['routes/handlers/trips/@id/audit.ts', 'schemas/trips-core.ts'].includes(f)));
    expect(hits).toEqual([]);
  });
  it('稽核查詢仍明確拒絕 request_id（400），不默默忽略', () => {
    const audit = readFileSync(join(SRC, 'routes', 'handlers', 'trips', '@id', 'audit.ts'), 'utf8');
    expect(audit).toMatch(/searchParams\.has\('request_id'\)/);
    expect(audit).toMatch(/DATA_VALIDATION/);
  });
});

describe('requests 表比對涵蓋 JOIN 與帶引號寫法', () => {
  it.each([
    'SELECT 1 FROM requests',
    'SELECT * FROM trips t JOIN requests r ON r.trip_id = t.id',
    'SELECT * FROM "requests"',
    'SELECT * FROM `requests`',
    'DELETE FROM [requests] WHERE 1',
    "const T = 'requests';",
    'UPDATE "requests" SET a = 1',
    'INSERT INTO `requests` (a) VALUES (1)',
  ])('命中：%s', (sql) => {
    expect(REQUESTS_TABLE_RE.test(sql)).toBe(true);
  });

  it.each([
    'many requests per second',
    'SELECT * FROM requests_log',
    'JOIN trip_requests_x',
    'Too many token requests from this IP',
  ])('不誤報：%s', (text) => {
    expect(REQUESTS_TABLE_RE.test(text)).toBe(false);
  });
});
