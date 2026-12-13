import { requireScope } from '../../../lib/permissions';
import { readMapsUsage } from '../../../lib/maps-quota';
import { json } from '../../../lib/utils';
import type { Env } from '../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  requireScope(context, 'ops:maps');
  return json(await readMapsUsage(context.env.DB));
};
