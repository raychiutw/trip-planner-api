export interface SettingsRow {
  trip_id: string;
  home_currency: string;
  travel_currencies: string;
  settlement_currency: string | null;
  rates: string;
  version: number;
  updated_at: string;
}

export function presentSettings(tripId: string, row: SettingsRow | null) {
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

export async function loadSettingsRow(db: D1Database, tripId: string): Promise<SettingsRow | null> {
  return db.prepare('SELECT * FROM trip_expense_settings WHERE trip_id = ?').bind(tripId).first<SettingsRow>();
}
