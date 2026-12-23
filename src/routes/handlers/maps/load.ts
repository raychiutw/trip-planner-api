import { buildRateLimitResponse } from '../../../errors';
import { bumpRateLimit, clientIp, RATE_LIMITS } from '../../../lib/rate-limit';
import { withMapsQuota } from '../../../lib/maps-quota';
import { json } from '../../../lib/utils';
import type { Env } from '../../../env';

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const ip = clientIp(context.request);
  const rl = await bumpRateLimit(context.env.DB, `maps-load:ip:${ip}`, RATE_LIMITS.MAPS_LOAD_PER_IP);
  if (!rl.ok) {
    return buildRateLimitResponse(rl.retryAfter ?? 60, { error: { code: 'RATE_LIMITED', message: '地圖載入過於頻繁，請稍後再試' } });
  }

  await withMapsQuota(context.env.DB, 'MapLoad', async () => {});

  return json({ allowed: true });
};
