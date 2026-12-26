import type {
  StoreAdjustInput,
  StoreAdjustment,
  StoreBatch,
  StoreLedger,
  StorePage,
  StoreReceipt,
  StoreReceiptInput,
  StoreStockRow,
  StoreSupplier,
  StoreSupplierHistory,
} from '../../shared';
import { assertStagedAttachments, bindAttachments, listAttachments, listAttachmentsFor } from '../attachments.service';
import { audit } from './catalog.service';
import { api, businessDate, call, clientError, db, httpError, searchTerm, type StoreActor } from './common';

/**
 * Stock in and out of the Store, other than issuing to Production: receiving
 * (one batch per line, at the Price Control price), adjustments, and the read
 * models over the movement ledger.
 */

const page = (limit?: number, offset?: number) => {
  const l = Math.min(Math.max(limit ?? 50, 1), 200);
  const o = Math.max(offset ?? 0, 0);
  return { l, o };
};

// ── Receiving ───────────────────────────────────────────────────────────────

export async function receive(input: StoreReceiptInput, actor: StoreActor): Promise<StoreReceipt> {
  const { attachmentIds = [], poId, ...receipt } = input;
  // Checked before any stock moves. A retry of a saved receipt skips it: its
  // pictures may already be bound.
  if (attachmentIds.length && !(await savedReceiptId(input.clientRequestId))) {
    await assertStagedAttachments({ entity: 'store_receipt', attachmentIds, actor });
  }
  const { data, error } = await db.rpc(poId ? 'store_receive_for_order' : 'store_receive_stock', {
    p_actor_id: actor.uid, p_actor_name: actor.name, p_actor_role: actor.role, ...(poId ? { p_po_id: poId } : {}), p_input: receipt,
  });
  if (error) {
    // The same supplier, date and items are already on a receipt: the client
    // shows it and may resend with confirmDuplicate.
    const m = /^DUPLICATE_RECEIPT:(\S+)/.exec(error.message ?? '');
    if (m) {
      throw httpError(409, `This looks like ${m[1]}, already saved for the same supplier, date and items.`, { code: 'duplicate_receipt', duplicateOf: m[1] });
    }
    throw clientError(error);
  }
  const saved = api<StoreReceipt>(data);
  if (attachmentIds.length) {
    const already = new Set((await listAttachments('store_receipt', saved.id)).map((a) => a.id));
    const fresh = attachmentIds.filter((id) => !already.has(id));
    if (fresh.length) await bindAttachments({ entity: 'store_receipt', entityId: saved.id, attachmentIds: fresh, actor });
  }
  return { ...saved, attachments: await listAttachments('store_receipt', saved.id) };
}

async function savedReceiptId(clientRequestId?: string): Promise<string | null> {
  if (!clientRequestId) return null;
  const { data, error } = await db.from('store_receipts').select('id').eq('client_request_id', clientRequestId).maybeSingle();
  if (error) throw clientError(error);
  return data ? String(data['id']) : null;
}

export async function listReceipts(opts: { from?: string; to?: string; search?: string; limit?: number; offset?: number }): Promise<StorePage<StoreReceipt>> {
  const { l, o } = page(opts.limit, opts.offset);
  let q = db.from('store_receipts').select('*, lines:store_batches(*, item:store_items(item_no, item_code, name, base_unit))', { count: 'exact' });
  if (opts.from) q = q.gte('receipt_date', opts.from);
  if (opts.to) q = q.lte('receipt_date', opts.to);
  const term = searchTerm(opts.search);
  if (term) q = q.or(`receipt_no.ilike.%${term}%,supplier_name.ilike.%${term}%,invoice_no.ilike.%${term}%`);
  const { data, error, count } = await q.order('receipt_date', { ascending: false }).order('created_at', { ascending: false }).range(o, o + l - 1);
  if (error) throw clientError(error);
  const rows = api<Array<Record<string, unknown>>>(data ?? []).map(flattenReceipt);
  const photos = await listAttachmentsFor('store_receipt', rows.map((r) => r.id));
  return { rows: rows.map((r) => ({ ...r, attachments: photos.get(r.id) ?? [] })), total: count ?? 0 };
}

export async function getReceipt(id: string): Promise<StoreReceipt> {
  const { data, error } = await db.from('store_receipts')
    .select('*, lines:store_batches(*, item:store_items(item_no, item_code, name, base_unit))').eq('id', id).maybeSingle();
  if (error) throw clientError(error);
  if (!data) throw httpError(404, 'Receipt not found');
  return { ...flattenReceipt(api<Record<string, unknown>>(data)), attachments: await listAttachments('store_receipt', id) };
}

function flattenReceipt(r: Record<string, unknown>): StoreReceipt {
  const lines = ((r['lines'] as Array<Record<string, unknown>>) ?? [])
    .map((b) => {
      const item = b['item'] as { itemNo: string; itemCode: string; name: string; baseUnit: string } | null;
      const { item: _i, ...rest } = b;
      void _i;
      return { ...(rest as unknown as StoreBatch), itemNo: item?.itemNo, itemCode: item?.itemCode, itemName: item?.name, baseUnit: item?.baseUnit };
    })
    .sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0));
  return { ...(r as unknown as StoreReceipt), lines };
}

/** Suppliers for the receiving form (the same list WhatsApp Purchasing keeps). */
const SUPPLIER_COLS =
  'id, supplier_code, name, contact_person, phone, whatsapp_number, email, category, address, ntn, strn, payment_terms, lead_time_days, notes, is_active';

/** The supplier master (shared with WhatsApp Purchasing). Active only unless asked. */
export async function listSuppliers(includeInactive = false): Promise<StoreSupplier[]> {
  // Read until a page comes back empty: one read returns DB_MAX_ROWS at most.
  const data: unknown[] = [];
  for (;;) {
    let q = db.from('suppliers').select(SUPPLIER_COLS).is('deleted_at', null);
    if (!includeInactive) q = q.eq('is_active', true);
    const { data: rows, error } = await q.order('name').order('id').range(data.length, data.length + 499);
    if (error) throw clientError(error);
    if (!rows?.length) break;
    data.push(...rows);
  }
  const totals = api<Array<Partial<StoreSupplier> & { id: string }>>(await call('store_supplier_totals', {}));
  const byId = new Map(totals.map((t) => [t.id, t]));
  return api<StoreSupplier[]>(data).map((s) => ({ ...s, ...byId.get(s.id) }));
}

/** Prices, deliveries and months of one supplier. */
export async function supplierHistory(id: string): Promise<StoreSupplierHistory> {
  return api(await call('store_supplier_history', { p_id: id, p_day: await businessDate() }));
}

/**
 * Save a supplier by name from the receiving form. A name already on the list
 * (any case) is returned rather than saved twice.
 */
export async function addSupplier(rawName: string, actor: StoreActor): Promise<{ id: string; name: string; supplierCode: string }> {
  const name = rawName.trim().replace(/\s+/g, ' ');
  const pattern = name.replace(/[\\%_]/g, '\\$&');
  const { data: found, error: findErr } = await db.from('suppliers').select('id, name, supplier_code, is_active')
    .ilike('name', pattern).is('deleted_at', null).order('is_active', { ascending: false }).limit(1);
  if (findErr) throw clientError(findErr);
  const hit = found?.[0];
  if (hit) {
    if (!hit['is_active']) throw httpError(409, `${String(hit['name'])} is on the supplier list but inactive. Ask Admin to activate it.`);
    return { id: String(hit['id']), name: String(hit['name']), supplierCode: String(hit['supplier_code']) };
  }
  const { data, error } = await db.from('suppliers')
    .insert({ name, created_by: actor.uid, created_by_name: actor.name }).select('id, name, supplier_code').single();
  if (error) throw clientError(error);
  const saved = api<{ id: string; name: string; supplierCode: string }>(data);
  await audit('settings', saved.id, saved.supplierCode, 'supplier added', saved.name, actor);
  return saved;
}

// ── Adjustments ─────────────────────────────────────────────────────────────

export async function adjust(input: StoreAdjustInput, actor: StoreActor): Promise<StoreAdjustment> {
  return api<StoreAdjustment>(await call('store_adjust_stock', {
    p_actor_id: actor.uid, p_actor_name: actor.name, p_actor_role: actor.role, p_input: input,
  }));
}

export async function listAdjustments(opts: { from?: string; to?: string; itemId?: string; limit?: number; offset?: number }): Promise<StorePage<StoreAdjustment>> {
  const { l, o } = page(opts.limit, opts.offset);
  let q = db.from('store_adjustments').select('*, item:store_items(item_no, name, base_unit)', { count: 'exact' });
  if (opts.from) q = q.gte('business_date', opts.from);
  if (opts.to) q = q.lte('business_date', opts.to);
  if (opts.itemId) q = q.eq('item_id', opts.itemId);
  const { data, error, count } = await q.order('business_date', { ascending: false }).order('created_at', { ascending: false }).range(o, o + l - 1);
  if (error) throw clientError(error);
  return {
    rows: api<Array<Record<string, unknown>>>(data ?? []).map((a) => {
      const item = a['item'] as { itemNo: string; name: string; baseUnit: string } | null;
      const { item: _i, ...rest } = a;
      void _i;
      return { ...(rest as unknown as StoreAdjustment), itemNo: item?.itemNo, itemName: item?.name, baseUnit: item?.baseUnit };
    }),
    total: count ?? 0,
  };
}

// ── Read models ─────────────────────────────────────────────────────────────

export async function stockSummary(from: string, to: string): Promise<StoreStockRow[]> {
  return api<StoreStockRow[]>(await call('store_stock_summary', { p_from: from, p_to: to }));
}

export async function itemLedger(itemId: string, from: string, to: string): Promise<StoreLedger> {
  return api<StoreLedger>(await call('store_item_ledger', { p_item: itemId, p_from: from, p_to: to }));
}

/** An item's batches, newest first; `open` keeps only those with stock left. */
export async function listBatches(itemId: string, open = false): Promise<StoreBatch[]> {
  let q = db.from('store_batches').select('*, receipt:store_receipts(receipt_no)').eq('item_id', itemId);
  if (open) q = q.gt('remaining_qty', 0);
  const { data, error } = await q.order('received_at', { ascending: false }).order('created_at', { ascending: false }).range(0, 999);
  if (error) throw clientError(error);
  return api<Array<Record<string, unknown>>>(data ?? []).map((b) => {
    const r = b['receipt'] as { receiptNo: string } | null;
    const { receipt: _r, ...rest } = b;
    void _r;
    return { ...(rest as unknown as StoreBatch), receiptNo: r?.receiptNo ?? null };
  });
}
