import { buildRateLimitResponse } from '../../../errors';
import { bumpRateLimit, clientIp, RATE_LIMITS } from '../../../lib/rate-limit';
import { consumeMapsQuota } from '../../../lib/maps-quota';
import { assertGoogleAvailable } from '../../../lib/maps-lock';
import type { Env } from '../../../env';

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const ip = clientIp(context.request);
  const rl = await bumpRateLimit(context.env.DB, `maps-load:ip:${ip}`, RATE_LIMITS.MAPS_LOAD_PER_IP);
  if (!rl.ok) {
    return buildRateLimitResponse(rl.retryAfter ?? 60, { error: { code: 'RATE_LIMITED', message: '地圖載入過於頻繁，請稍後再試' } });
  }

  await assertGoogleAvailable(context.env.DB);
  await consumeMapsQuota(context.env.DB, 'MapLoad');

  return new Response(JSON.stringify({ allowed: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
};
