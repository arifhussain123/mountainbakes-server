import {
  STORE_PO_STATUS_LABELS,
  type StorePoInput,
  type StorePoStatus,
  type StorePoTransitionInput,
  type StorePurchaseOrder,
  type StorePurchaseOrderPage,
  type StoreReorder,
  type StoreReorderToPoInput,
} from '../../shared';
import { api, call, tell, type StoreActor } from './common';

/**
 * Purchase orders (migration 20261226000006). Admin approves an order the Store
 * writes; one made from an approved Reorder needs no second approval. An order
 * never moves stock: receiving against it does, and fills in what arrived.
 */

const who = (a: StoreActor) => ({ p_actor_id: a.uid, p_actor_name: a.name, p_actor_role: a.role });

export async function listPurchaseOrders(o: { statuses?: StorePoStatus[]; supplierId?: string; limit: number; offset: number }): Promise<StorePurchaseOrderPage> {
  const data = await call<{ counts: StorePurchaseOrderPage['counts'] }>('store_list_purchase_orders', {
    p_statuses: o.statuses?.length ? o.statuses : null, p_supplier_id: o.supplierId ?? null, p_limit: o.limit, p_offset: o.offset,
  });
  // `counts` is keyed by status, which must not be turned into camelCase.
  return { ...api<StorePurchaseOrderPage>(data), counts: data.counts };
}

export async function getPurchaseOrder(id: string): Promise<StorePurchaseOrder> {
  return api(await call('store_get_purchase_order', { p_id: id }));
}

export async function createPurchaseOrder(input: StorePoInput, actor: StoreActor): Promise<StorePurchaseOrder> {
  const o = api<StorePurchaseOrder & { replayed?: boolean }>(await call('store_create_purchase_order', { ...who(actor), p_input: input }));
  if (o.status === 'pending_approval' && !o.replayed) {
    await tell({
      type: 'store_purchase_order',
      title: `Purchase order ${o.poNo}`,
      message: `${actor.name} wants to order from ${o.supplierName}. Approve or cancel it.`,
      targetRole: 'super_admin',
      relatedId: o.id,
    });
  }
  return o;
}

export async function fromReorder(id: string, input: StoreReorderToPoInput, actor: StoreActor): Promise<StoreReorder> {
  return api(await call('store_reorder_to_purchase_orders', { ...who(actor), p_id: id, p_expected: input.expectedDate ?? null, p_suppliers: input.lines }));
}

export async function transitionPurchaseOrder(id: string, input: StorePoTransitionInput, actor: StoreActor): Promise<StorePurchaseOrder> {
  const o = api<StorePurchaseOrder>(await call('store_purchase_order_action', { ...who(actor), p_id: id, p_action: input.action, p_reason: input.reason ?? null }));
  if ((input.action === 'approve' || input.action === 'cancel') && o.createdBy && o.createdBy !== actor.uid) {
    await tell({
      type: 'store_purchase_order',
      title: `${o.poNo}: ${STORE_PO_STATUS_LABELS[o.status].toLowerCase()}`,
      message: o.cancelReason ?? `The order to ${o.supplierName} can go to the supplier.`,
      targetUserId: o.createdBy,
      relatedId: o.id,
    });
  }
  return o;
}
