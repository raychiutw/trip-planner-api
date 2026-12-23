import { CURRENCIES } from './currencies';
import { AppError } from '../errors';

export const TRIP_COUNTRIES: ReadonlySet<string> = new Set(CURRENCIES.flatMap((c) => c.countries));

function splitCodes(value: string): string[] {
  return [...new Set(value.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean))];
}

export function parseTripCountries(value: unknown, field = 'countries'): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') throw new AppError('DATA_VALIDATION', `${field} 必須是以逗號分隔的國家代碼字串`);
  const codes = splitCodes(value);
  const unknown = codes.filter((c) => !TRIP_COUNTRIES.has(c));
  if (unknown.length > 0) {
    throw new AppError('DATA_VALIDATION', `${field} 含不在清單內的國家代碼：${unknown.join(', ')}`);
  }
  return codes.length > 0 ? codes.join(',') : null;
}

export function destinationCountry(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z]{2}$/i.test(value) ? value.toUpperCase() : null;
}

export function keepKnownTripCountries(value: string | null | undefined): string | null {
  if (!value) return null;
  const codes = splitCodes(value).filter((c) => TRIP_COUNTRIES.has(c));
  return codes.length > 0 ? codes.join(',') : null;
}
