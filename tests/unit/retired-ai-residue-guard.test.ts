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

/**
 * 例外：帳號刪除在 DROP 之前仍要清掉這兩張舊表內該使用者的資料（submitted_by 是明文 email、無 trips 外鍵），
 * 否則 DROP 前刪帳號的人資料會殘留。
 * DROP 時（trip-planner#1866）連同此例外一起移除。
 */
const ERASURE_EXCEPTION_FILES = new Set(['lib/erasure.ts']);
const ERASURE_EXCEPTION_LABELS = new Set(['trip_requests 表', 'requests 表（SQL 內）']);

const FORBIDDEN: Array<[string, RegExp]> = [
  ['trip_requests 表', /\btrip_requests\b/],
  ['requests 表（SQL 內）', REQUESTS_TABLE_RE],
  ['companion_request_actions 表', /companion_request_actions/],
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
      .map((f) => f.slice(SRC.length + 1))
      .filter((f) => !(ERASURE_EXCEPTION_LABELS.has(label) && ERASURE_EXCEPTION_FILES.has(f)));
    expect(hits).toEqual([]);
  });

  it('例外只限 erasure，且 erasure 確實還在清這兩張表（DROP 時連例外一起移除）', () => {
    const erasure = readFileSync(join(SRC, 'lib', 'erasure.ts'), 'utf8');
    expect(erasure).toMatch(/trip_requests/);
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
