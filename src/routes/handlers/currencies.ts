import type { Env } from '../../env';
import { CURRENCIES } from '../../lib/currencies';

export const onRequestGet: PagesFunction<Env> = () =>
  new Response(JSON.stringify({ items: CURRENCIES }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=3600',
    },
  });
