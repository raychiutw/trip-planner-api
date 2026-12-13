import { assertGoogleAvailable } from './maps-lock';
import { mapsQuotaExhausted } from './maps/quota-error';

export const MAPS_MONTHLY_LIMITS = {
  SearchText: 5_000,
  GetPlace: 1_000,
  GetPlaceName: 5_000,
  Autocomplete: 10_000,
  ComputeRoutes: 10_000,
  MapLoad: 10_000,
} as const;

export type MapsMethod = keyof typeof MAPS_MONTHLY_LIMITS;

const BILLING_TZ = 'America/Los_Angeles';

function pacificParts(at: Date): { year: number; month: number; hour: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: BILLING_TZ,
    year: 'numeric',
    month: 'numeric',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), hour: get('hour') };
}

export function billingMonth(now: Date = new Date()): string {
  const { year, month } = pacificParts(now);
  return `${year}-${String(month).padStart(2, '0')}`;
}

export function nextBillingMonthStart(now: Date = new Date()): Date {
  const { year, month } = pacificParts(now);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonthIndex = month === 12 ? 0 : month;
  for (const offsetHours of [8, 7]) {
    const candidate = new Date(Date.UTC(nextYear, nextMonthIndex, 1, offsetHours));
    if (pacificParts(candidate).hour === 0) return candidate;
  }
  return new Date(Date.UTC(nextYear, nextMonthIndex, 1, 8));
}

function quotaExhausted(now: Date) {
  return mapsQuotaExhausted('monthly_limit', nextBillingMonthStart(now));
}

export async function consumeMapsQuota(db: D1Database, method: MapsMethod, units = 1): Promise<string> {
  const now = new Date();
  const month = billingMonth(now);
  if (units <= 0) return month;
  const limit = MAPS_MONTHLY_LIMITS[method];
  if (units > limit) throw quotaExhausted(now);
  const row = await db
    .prepare(
      `INSERT INTO maps_monthly_usage (month, method, count, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(month, method) DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at
       WHERE count + excluded.count <= ?
       RETURNING count`,
    )
    .bind(month, method, units, now.toISOString(), limit)
    .first<{ count: number }>();
  if (!row) throw quotaExhausted(now);
  return month;
}

export async function reserveMapsQuota(
  db: D1Database,
  method: MapsMethod,
  wanted: number,
): Promise<{ month: string; granted: number }> {
  let units = Math.min(wanted, MAPS_MONTHLY_LIMITS[method]);
  for (let attempt = 0; ; attempt++) {
    try {
      return { month: await consumeMapsQuota(db, method, units), granted: Math.max(units, 0) };
    } catch (err) {
      if (attempt >= 3) throw err;
      const now = new Date();
      const row = await db
        .prepare('SELECT count FROM maps_monthly_usage WHERE month = ? AND method = ?')
        .bind(billingMonth(now), method)
        .first<{ count: number }>();
      const remaining = MAPS_MONTHLY_LIMITS[method] - (row?.count ?? 0);
      if (remaining <= 0) throw err;
      units = Math.min(units, remaining);
    }
  }
}

export async function refundMapsQuota(db: D1Database, method: MapsMethod, month: string, units: number): Promise<void> {
  if (units <= 0) return;
  await db
    .prepare('UPDATE maps_monthly_usage SET count = MAX(count - ?, 0), updated_at = ? WHERE month = ? AND method = ?')
    .bind(units, new Date().toISOString(), month, method)
    .run();
}

export async function withMapsQuota<T>(db: D1Database, method: MapsMethod, call: () => Promise<T>): Promise<T> {
  await assertGoogleAvailable(db);
  const month = await consumeMapsQuota(db, method);
  try {
    return await call();
  } catch (err) {
    await refundMapsQuota(db, method, month, 1);
    throw err;
  }
}

export interface MapsUsage {
  month: string;
  resumeAt: string;
  methods: Array<{ method: MapsMethod; used: number; limit: number }>;
}

export async function readMapsUsage(db: D1Database): Promise<MapsUsage> {
  const now = new Date();
  const month = billingMonth(now);
  const { results } = await db
    .prepare('SELECT method, count FROM maps_monthly_usage WHERE month = ?')
    .bind(month)
    .all<{ method: string; count: number }>();
  const used = new Map(results.map((r) => [r.method, r.count]));
  return {
    month,
    resumeAt: nextBillingMonthStart(now).toISOString(),
    methods: (Object.keys(MAPS_MONTHLY_LIMITS) as MapsMethod[]).map((method) => ({
      method,
      used: used.get(method) ?? 0,
      limit: MAPS_MONTHLY_LIMITS[method],
    })),
  };
}
