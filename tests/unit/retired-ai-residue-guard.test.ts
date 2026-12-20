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

const FORBIDDEN: Array<[string, RegExp]> = [
  ['trip_requests 表', /\btrip_requests\b/],
  ['requests 表（SQL 內）', /\b(FROM|INTO|UPDATE|TABLE)\s+requests\b|'requests'/i],
  ['companion_request_actions 表', /companion_request_actions/],
  ['tripline-tp-request', /tripline-tp-request/],
  ['TP_REQUEST_CLIENT_ID', /TP_REQUEST_CLIENT_ID/],
  ['downscope', /downscope/i],
  ['restrict_trip／restrictTrip', /restrict_trip|restrictTrip/],
  ['X-Request-Scope', /X-Request-Scope/i],
];

describe('src 不留 AI 聊天殘留', () => {
  it.each(FORBIDDEN)('%s', (_label, re) => {
    const hits = FILES.filter((f) => re.test(readFileSync(f, 'utf8'))).map((f) => f.slice(SRC.length + 1));
    expect(hits).toEqual([]);
  });
});
