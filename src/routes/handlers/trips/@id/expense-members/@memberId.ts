import { createMember, deleteMember, patchMember } from '../../../../../lib/expense-ledger';
import { requireAuth, requireTripRoleWrite, requireTripWrite } from '../../../../../lib/permissions';
import { parseJsonBody, rawJson } from '../../../../../lib/utils';
import type { Env } from '../../../../../env';

export const onRequestPut: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripWrite(db, auth, tripId);
  const result = await createMember(db, auth, tripId, context.params.memberId as string, await parseJsonBody(context.request));
  return rawJson(result.body, result.status);
};

export const onRequestPatch: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripWrite(db, auth, tripId);
  return rawJson(await patchMember(db, auth, tripId, context.params.memberId as string, await parseJsonBody(context.request)));
};

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripRoleWrite(db, auth, tripId, 'trips:delete');
  const expected = new URL(context.request.url).searchParams.get('expectedVersion');
  return rawJson(await deleteMember(db, auth, tripId, context.params.memberId as string, expected ?? undefined));
};
