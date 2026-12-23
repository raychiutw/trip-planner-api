import { loadOgPreview, ogPreviewResponse } from '../../../../lib/og';
import type { Env } from '../../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { id } = context.params as { id: string };
  const published = await context.env.DB.prepare('SELECT 1 FROM trips WHERE id = ? AND published = 1').bind(id).first();
  const preview = published ? await loadOgPreview(context.env.DB, id) : null;
  return ogPreviewResponse(preview);
};
