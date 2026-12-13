import { AppError } from '../../errors';

export type MapsQuotaReason = 'upstream_rate_limit';

const MESSAGES: Record<MapsQuotaReason, string> = {
  upstream_rate_limit: '查詢額度暫時用完，請稍後再試',
};

export function mapsQuotaExhausted(reason: MapsQuotaReason, resetAt: Date, detail?: string): AppError {
  return new AppError('MAPS_QUOTA_EXHAUSTED', detail, { reason, resetAt: resetAt.toISOString() }, MESSAGES[reason]);
}
