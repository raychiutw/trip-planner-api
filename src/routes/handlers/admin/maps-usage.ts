import { requireScope } from '../../../lib/permissions';
import { readMapsUsage } from '../../../lib/maps-quota';
import type { Env } from '../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  requireScope(context, 'ops:maps');
  return new Response(JSON.stringify(await readMapsUsage(context.env.DB)), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
};
