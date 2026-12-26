import {
  STORE_REQUEST_STATUS_LABELS,
  type StoreCount,
  type StoreCountInput,
  type StorePage,
  type StorePlan,
  type StoreReorder,
  type StoreReorderInput,
  type StoreRequestDecisionInput,
} from '../../shared';
import { api, businessDate, call, tell, type StoreActor } from './common';

/**
 * How long stock will last, what to order, and stock counts (migration
 * 20261226000004). The Store sends an order or a count; Admin decides. Only an
 * approved count moves stock, and it does so as ordinary adjustments.
 */

const who = (a: StoreActor) => ({ p_actor_id: a.uid, p_actor_name: a.name, p_actor_role: a.role });

export async function getPlan(): Promise<StorePlan> {
  const day = await businessDate();
  return { day, ...api<Omit<StorePlan, 'day'>>(await call('store_plan', { p_day: day })) };
}

export async function listReorders(p: { limit: number; offset: number }): Promise<StorePage<StoreReorder>> {
  return api(await call('store_list_reorders', { p_limit: p.limit, p_offset: p.offset }));
}

export async function sendReorder(input: StoreReorderInput, actor: StoreActor): Promise<StoreReorder> {
  const o = api<StoreReorder & { replayed?: boolean }>(await call('store_send_reorder', { ...who(actor), p_input: input }));
  if (actor.role !== 'super_admin' && !o.replayed) {
    await tell({
      type: 'store_reorder',
      title: `Store order ${o.orderNo}`,
      message: `${actor.name} wants to order ${o.lines.length} item${o.lines.length === 1 ? '' : 's'}. Approve or reject it.`,
      targetRole: 'super_admin',
      relatedId: o.id,
    });
  }
  return o;
}

export async function decideReorder(id: string, input: StoreRequestDecisionInput, actor: StoreActor): Promise<StoreReorder> {
  const o = api<StoreReorder>(await call('store_decide_reorder', { ...who(actor), p_id: id, p_decision: input.decision, p_note: input.note ?? null }));
  await tellSender('store_reorder', o.orderNo, o, actor);
  return o;
}

export async function listCounts(p: { limit: number; offset: number }): Promise<StorePage<StoreCount>> {
  return api(await call('store_list_counts', { p_limit: p.limit, p_offset: p.offset }));
}

export async function sendCount(input: StoreCountInput, actor: StoreActor): Promise<StoreCount> {
  const c = api<StoreCount & { replayed?: boolean }>(await call('store_send_count', { ...who(actor), p_input: input }));
  if (actor.role !== 'super_admin' && !c.replayed) {
    const different = c.lines.filter((l) => l.countedQty !== l.systemQty).length;
    await tell({
      type: 'store_count',
      title: `Stock count ${c.countNo}`,
      message: `${actor.name} counted ${c.lines.length} item${c.lines.length === 1 ? '' : 's'}, ${different} different. Approve or reject it.`,
      targetRole: 'super_admin',
      relatedId: c.id,
    });
  }
  return c;
}

export async function decideCount(id: string, input: StoreRequestDecisionInput, actor: StoreActor): Promise<StoreCount> {
  const c = api<StoreCount>(await call('store_decide_count', { ...who(actor), p_id: id, p_decision: input.decision, p_note: input.note ?? null }));
  await tellSender('store_count', c.countNo, c, actor);
  return c;
}

async function tellSender(type: 'store_reorder' | 'store_count', ref: string, r: StoreReorder | StoreCount, actor: StoreActor): Promise<void> {
  if (!r.createdBy || r.createdBy === actor.uid) return;
  await tell({
    type,
    title: `${ref}: ${STORE_REQUEST_STATUS_LABELS[r.status].toLowerCase()}`,
    message: r.decisionNote ?? `Admin ${r.status} it.`,
    targetUserId: r.createdBy,
    relatedId: r.id,
  });
}
