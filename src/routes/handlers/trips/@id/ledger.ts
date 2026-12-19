import { readLedger } from '../../../../lib/expense-ledger';
import { requireAuth, requireTripMemberRead } from '../../../../lib/permissions';
import type { Env } from '../../../../env';

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const tripId = context.params.id as string;
  const { canWrite } = await requireTripMemberRead(context.env.DB, auth, tripId);
  const body = await readLedger(context.env.DB, auth, tripId, canWrite);
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
