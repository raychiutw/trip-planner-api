import { createExpense, deleteExpense, patchExpense } from '../../../../../lib/expense-ledger';
import { requireAuth, requireTripRoleWrite, requireTripWrite } from '../../../../../lib/permissions';
import { parseJsonBody } from '../../../../../lib/utils';
import type { Env } from '../../../../../env';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export const onRequestPut: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripWrite(db, auth, tripId);
  const result = await createExpense(db, auth, tripId, context.params.expenseId as string, await parseJsonBody(context.request));
  return json(result.body, result.status);
};

export const onRequestPatch: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripWrite(db, auth, tripId);
  return json(await patchExpense(db, auth, tripId, context.params.expenseId as string, await parseJsonBody(context.request)));
};

export const onRequestDelete: PagesFunction<Env> = async (context) => {
  const auth = requireAuth(context);
  const db = context.env.DB;
  const tripId = context.params.id as string;
  await requireTripRoleWrite(db, auth, tripId, 'trips:delete');
  const expected = new URL(context.request.url).searchParams.get('expectedVersion');
  return json(await deleteExpense(db, tripId, context.params.expenseId as string, expected ?? undefined));
};
