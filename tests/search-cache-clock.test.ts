/**
 * 搜尋快取的到期判斷與寫入用同一個時鐘（#149）。
 * 寫入時到期時間以 JS 的 Date.now() 算；讀取與清理以前改用 SQLite 的 datetime('now')（真實時間）比，
 * 假時鐘固定在過去的測試會在真實時間超過「假時間 + 24 小時」後永遠判定過期（maps-monthly-quota「命中快取不計入」自 2026-12-17 起失敗）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createD1 } from './support/d1';
import { cleanupExpiredCache, getCachedSearch, setCachedSearch } from '../src/lib/maps/cache';
import type { PlacesSearchTextResult } from '../src/lib/maps/google-client';

let d1: ReturnType<typeof createD1>;
afterEach(() => {
  d1?.close();
  vi.useRealTimers();
});

const RESULTS = [{ placeId: 'p1', name: '首里城' }] as unknown as PlacesSearchTextResult[];
const HOUR = 3600_000;

describe.each([
  ['過去（真實時間已超過到期）', '2020-01-01T00:00:00Z'],
  ['未來（真實時間遠早於到期）', '2100-01-01T00:00:00Z'],
])('時鐘在%s', (_label, start) => {
  it('寫入後 24 小時內命中、超過 24 小時不命中', async () => {
    d1 = createD1();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(start));
    await setCachedSearch(d1.db, '首里城', 'JP', RESULTS);

    vi.setSystemTime(new Date(Date.parse(start) + 23 * HOUR));
    expect(await getCachedSearch(d1.db, '首里城', 'JP')).toEqual(RESULTS);

    vi.setSystemTime(new Date(Date.parse(start) + 25 * HOUR));
    expect(await getCachedSearch(d1.db, '首里城', 'JP')).toBeNull();
  });

  it('清理只刪已過期的列', async () => {
    d1 = createD1();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(start));
    await setCachedSearch(d1.db, '首里城', 'JP', RESULTS);

    vi.setSystemTime(new Date(Date.parse(start) + 23 * HOUR));
    expect(await cleanupExpiredCache(d1.db)).toBe(0);

    vi.setSystemTime(new Date(Date.parse(start) + 25 * HOUR));
    expect(await cleanupExpiredCache(d1.db)).toBe(1);
  });
});
