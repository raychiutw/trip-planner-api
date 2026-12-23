import { z } from '@hono/zod-openapi';

export const Og_Preview = z.object({
  name: z.string().openapi({ description: '行程顯示名稱（title，沒有時用 name）' }),
  countries: z.string().nullable(),
  destinations: z.array(z.string()).max(3),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
}).openapi('Og_Preview');
