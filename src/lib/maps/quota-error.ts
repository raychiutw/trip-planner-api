import { AppError } from '../../errors';

export type MapsQuotaReason = 'upstream_rate_limit' | 'monthly_limit';

const MESSAGES: Record<MapsQuotaReason, string> = {
  upstream_rate_limit: '查詢額度暫時用完，請稍後再試',
  monthly_limit: '本月查詢額度已用完',
};

export function mapsQuotaExhausted(reason: MapsQuotaReason, resumeAt: Date, detail?: string): AppError {
  const resumeDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(resumeAt);
  return new AppError(
    'MAPS_QUOTA_EXHAUSTED',
    detail,
    { reason, resumeAt: resumeAt.toISOString(), resumeDate },
    MESSAGES[reason],
  );
}
