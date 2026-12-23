import { loadOgPreview, ogPreviewResponse } from '../../../../lib/og';
import { resolveActiveShare } from '../../../../lib/share';
import type { Env } from '../../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { token } = context.params as { token: string };
  const share = await resolveActiveShare(context.env.DB, token);
  const preview = share ? await loadOgPreview(context.env.DB, share.trip_id) : null;
  return ogPreviewResponse(preview);
};
