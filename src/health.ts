import { createRoute, z } from '@hono/zod-openapi';
import type { Env } from './env';
import { importPrivateKey } from './lib/jwt';
import { probeApiKey } from './lib/maps/google-client';
import { API_VERSION } from './version';

const HealthSchema = z.object({
  status: z.enum(['healthy', 'degraded', 'unhealthy']),
  checks: z.object({
    d1: z.enum(['ok', 'fail']),
    googleMapsKey: z.enum(['ok', 'missing', 'rejected']),
    // OAuth 簽章金鑰：missing＝沒設、invalid＝有設但匯入失敗（格式不對）。token endpoint 簽不出 id_token 不會失敗，
    // 所以壞掉是靜默的（JWKS 空、不簽發），這裡讓它在健康檢查看得到。
    oauthSigningKey: z.enum(['ok', 'missing', 'invalid']),
  }),
  ts: z.string().datetime(),
  version: z.string(),
  sha: z.string().optional(),
});

export const healthRoute = createRoute({
  method: 'get',
  path: '/api/health',
  summary: '伺服器健康檢查（公開、免認證）',
  responses: {
    200: { description: 'healthy 或 degraded（非關鍵項目缺失）', content: { 'application/json': { schema: HealthSchema } } },
    503: { description: 'unhealthy（D1 不可用）', content: { 'application/json': { schema: HealthSchema } } },
  },
});

async function checkD1(env: Env): Promise<'ok' | 'fail'> {
  try {
    const row = await env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    return row?.ok === 1 ? 'ok' : 'fail';
  } catch {
    return 'fail';
  }
}

async function checkSigningKey(env: Env): Promise<'ok' | 'missing' | 'invalid'> {
  if (!env.OAUTH_SIGNING_PRIVATE_KEY) return 'missing';
  try {
    await importPrivateKey(env.OAUTH_SIGNING_PRIVATE_KEY);
    return 'ok';
  } catch {
    return 'invalid';
  }
}

const MAPS_PROBE_TTL_MS = 5 * 60_000;
let mapsProbe: { apiKey: string; result: 'ok' | 'rejected'; expiresAt: number } | null = null;

async function checkMapsKey(env: Env): Promise<'ok' | 'missing' | 'rejected'> {
  const apiKey = env.GOOGLE_MAPS_API_KEY ?? '';
  if (apiKey.length <= 10) return 'missing';
  const last = mapsProbe?.apiKey === apiKey ? mapsProbe : null;
  if (last && Date.now() < last.expiresAt) return last.result;
  const verdict = await probeApiKey(apiKey);
  const result = verdict === 'unknown' ? (last?.result ?? 'ok') : verdict;
  mapsProbe = { apiKey, result, expiresAt: Date.now() + MAPS_PROBE_TTL_MS };
  return result;
}

export async function checkHealth(env: Env) {
  const checks = {
    d1: await checkD1(env),
    googleMapsKey: await checkMapsKey(env),
    oauthSigningKey: await checkSigningKey(env),
  };
  const meta = { ts: new Date().toISOString(), version: env.APP_VERSION || API_VERSION, ...(env.GIT_SHA ? { sha: env.GIT_SHA } : {}) };
  // D1 掛掉是關鍵故障 → 503；缺 key、key 被拒或簽章金鑰無效只算 degraded。D1 先判：兩者都壞時必須是 unhealthy。
  if (checks.d1 === 'fail') return { code: 503 as const, body: { status: 'unhealthy' as const, checks, ...meta } };
  const status = checks.googleMapsKey !== 'ok' || checks.oauthSigningKey !== 'ok' ? ('degraded' as const) : ('healthy' as const);
  return { code: 200 as const, body: { status, checks, ...meta } };
}
