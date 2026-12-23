import type { OpenAPIHono } from '@hono/zod-openapi';
import type { AppEnv } from '../../env';
import { legacyRoute } from '../../legacy';
import { ApiError } from '../../schemas/common';
import { Og_Preview } from '../../schemas/og';
import { onRequestGet as ogShareGet } from '../handlers/og/share/@token';
import { onRequestGet as ogTripGet } from '../handlers/og/trips/@id';

export function registerOgRoutes(app: OpenAPIHono<AppEnv>): void {
  const docs = (notFound: string) => ({
    responses: {
      200: { description: '連結預覽欄位；不計瀏覽次數、不限流，可快取 300 秒', schema: Og_Preview },
      404: { description: notFound, schema: ApiError },
    },
  });
  legacyRoute(app, {
    method: 'get', path: '/api/og/share/:token', auth: 'none', handler: ogShareGet, summary: '分享連結的 OG 預覽',
    docs: docs('DATA_NOT_FOUND：token 不存在／已撤銷／已過期（回應一致）'),
  });
  legacyRoute(app, {
    method: 'get', path: '/api/og/trips/:id', auth: 'none', handler: ogTripGet, summary: '公開行程的 OG 預覽',
    docs: docs('DATA_NOT_FOUND：行程不存在或未公開（回應一致）'),
  });
}
