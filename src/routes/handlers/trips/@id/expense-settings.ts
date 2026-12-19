import { AppError } from '../../../../errors';
import { auditActor, logAudit } from '../../../../lib/audit';
import { requireAuth, requireTripMemberRead, requireTripWrite } from '../../../../lib/permissions';
import { isSupportedCurrency, isValidRate } from '../../../../lib/currencies';
import { parseJsonBody } from '../../../../lib/utils';
import type { Env } from '../../../../env';

interface SettingsRow {
  trip_id: string;
  home_currency: string;
  travel_currencies: string;
  settlement_currency: string | null;
  rates: string;
  version: number;
  updated_at: string;
}

function present(tripId: string, row: SettingsRow | null) {
  if (!row) {
    return { tripId, homeCurrency: 'TWD', travelCurrencies: [], settlementCurrency: null, rates: {}, version: 0, updatedAt: null };
  }
  return {
    tripId,
    homeCurrency: row.home_currency,
    travelCurrencies: JSON.parse(row.travel_currencies) as string[],
    settlementCurrency: row.settlement_currency,
    rates: JSON.parse(row.rates) as Record<string, string>,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

function respond(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function loadRow(db: D1Database, tripId: string): Promise<SettingsRow | null> {
  return db.prepare('SELECT * FROM trip_expense_settings WHERE trip_id = ?').bind(tripId).first<SettingsRow>();
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const tripId = context.params.id as string;
  await requireTripMemberRead(context.env.DB, auth, tripId);
  return respond(present(tripId, await loadRow(context.env.DB, tripId)));
};

interface Settings {
  homeCurrency: string;
  travelCurrencies: string[];
  settlementCurrency: string | null;
  rates: Record<string, string>;
}

const FIELDS = ['homeCurrency', 'travelCurrencies', 'settlementCurrency', 'rates'] as const;

function invalid(message: string): never {
  throw new AppError('DATA_VALIDATION', message);
}

function currency(value: unknown, field: string): string {
  if (!isSupportedCurrency(value)) invalid(`${field} 不在幣別清單內`);
  return value;
}

function parsePatch(body: Record<string, unknown>, current: Settings): { expectedVersion: number; next: Settings } {
  const { expectedVersion } = body;
  if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
    invalid('expectedVersion 必須是非負整數');
  }
  if (!FIELDS.some((f) => f in body)) invalid('沒有可修改的欄位');

  const next: Settings = { ...current };
  if ('homeCurrency' in body) next.homeCurrency = currency(body.homeCurrency, 'homeCurrency');
  if ('travelCurrencies' in body) {
    if (!Array.isArray(body.travelCurrencies)) invalid('travelCurrencies 必須是陣列');
    next.travelCurrencies = body.travelCurrencies.map((c) => currency(c, 'travelCurrencies'));
  }
  if ('settlementCurrency' in body) {
    next.settlementCurrency = body.settlementCurrency === null ? null : currency(body.settlementCurrency, 'settlementCurrency');
  }
  if ('rates' in body) {
    const rates = body.rates;
    if (!rates || typeof rates !== 'object' || Array.isArray(rates)) invalid('rates 必須是物件');
    for (const [code, rate] of Object.entries(rates)) {
      currency(code, 'rates 的幣別');
      if (!isValidRate(rate)) invalid(`rates.${code} 必須是大於 0 的十進位字串，最多 8 位小數`);
    }
    next.rates = rates as Record<string, string>;
  }

  const tripCurrencies = [next.homeCurrency, ...next.travelCurrencies];
  if (new Set(tripCurrencies).size !== tripCurrencies.length) invalid('旅行幣別不可重複，也不可包含本國幣別');
  if (next.settlementCurrency !== null && !tripCurrencies.includes(next.settlementCurrency)) {
    invalid('結算幣別必須是本國幣別或旅行幣別之一');
  }
  for (const code of Object.keys(next.rates)) {
    if (next.settlementCurrency === null) invalid('沒有結算幣別時不能設定匯率');
    if (code === next.settlementCurrency) invalid('匯率不能包含結算幣別本身');
    if (!tripCurrencies.includes(code)) invalid(`匯率的幣別 ${code} 不是這趟行程的幣別`);
  }
  return { expectedVersion, next };
}

export const onRequestPatch: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripWrite(db, auth, tripId);

  const body = await parseJsonBody<Record<string, unknown>>(context.request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('DATA_VALIDATION', 'body 必須是物件');
  const oldRow = await loadRow(db, tripId);
  const current = present(tripId, oldRow);
  const { expectedVersion, next } = parsePatch(body, current);

  const values = [next.homeCurrency, JSON.stringify(next.travelCurrencies), next.settlementCurrency, JSON.stringify(next.rates)];
  const row = oldRow
    ? await db.prepare(
      `UPDATE trip_expense_settings
       SET home_currency = ?, travel_currencies = ?, settlement_currency = ?, rates = ?,
           version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE trip_id = ? AND version = ? RETURNING *`,
    ).bind(...values, tripId, expectedVersion).first<SettingsRow>()
    : expectedVersion === 0
      ? await db.prepare(
        `INSERT INTO trip_expense_settings (trip_id, home_currency, travel_currencies, settlement_currency, rates, version)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(trip_id) DO NOTHING RETURNING *`,
      ).bind(tripId, ...values).first<SettingsRow>()
      : null;
  if (!row) {
    const cur = await loadRow(db, tripId);
    throw new AppError('STALE_ENTRY', `expected version ${expectedVersion}, current ${cur?.version ?? 0}`);
  }

  const result = present(tripId, row);
  await logAudit(db, {
    tripId,
    tableName: 'trip_expense_settings',
    recordId: null,
    action: oldRow ? 'update' : 'insert',
    changedBy: auditActor(auth),
    diffJson: JSON.stringify(oldRow ? { old: current, new: result } : result),
  });
  return respond(result);
};
