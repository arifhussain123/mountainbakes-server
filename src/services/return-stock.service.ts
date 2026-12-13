import { dbFor, maxRows } from '../db';
import type { QueryBuilder } from '../db';
import { genericExcelMultiSheet, type ExcelColumn, type ExcelSheet } from './production-export.service';
import {
  businessDateStr,
  type ProductionReturnDisposition,
  type ReturnStockBranchRow,
  type ReturnStockByBranch,
  type ReturnStockMovementRow,
  type ReturnStockMovementType,
  type ReturnStockRow,
} from '../shared';

const db = dbFor('return-stock');

/**
 * Branch Return Stock — the inventory of goods branches have sent back.
 *
 * SEPARATE from the production pool (production-stock.service.ts), with its own
 * tables and ledger (`return_stock`, `return_stock_history`, migration 139). An
 * accepted return lands here and nowhere else. Nothing in this module adds a
 * return to production stock except `transferReturnStockToProduction`, which is
 * an explicit, authorised transaction and never a side effect of a return.
 */

export interface AcceptedReturn {
  branchId: string;
  productId: string;
  productName: string;
  qty: number;
  reason: string | null;
  source: string | null;
}

/**
 * Accept a pending return and credit Branch Return Stock, in ONE transaction
 * (`accept_production_return`).
 *
 * Returns null when the return is no longer pending — somebody else reviewed it
 * first — in which case nothing was written.
 */
export async function acceptReturnIntoReturnStock(params: {
  returnId: string;
  disposition: ProductionReturnDisposition;
  dispositionNote?: string | null;
  actorId: string;
  actorName: string;
}): Promise<AcceptedReturn | null> {
  const { data, error } = await db.rpc('accept_production_return', {
    p_return_id: params.returnId,
    p_disposition: params.disposition,
    p_disposition_note: params.dispositionNote ?? null,
    p_reviewed_by: params.actorId,
    p_reviewed_by_name: params.actorName,
    p_business_date: businessDateStr(),
  });
  if (error) throw error;

  const result = (data ?? {}) as {
    status?: string; branchId?: string; productId?: string; productName?: string;
    qty?: number | string; reason?: string | null; source?: string | null;
  };
  if (result.status !== 'ok') return null;
  return {
    branchId: result.branchId!,
    productId: result.productId!,
    productName: result.productName!,
    qty: Number(result.qty ?? 0),
    reason: result.reason ?? null,
    source: result.source ?? null,
  };
}

/** Return Stock does not hold what the transfer asked for. Nothing was moved. */
export class InsufficientReturnStockError extends Error {
  constructor(
    public readonly requested: number,
    public readonly available: number,
  ) {
    super(`Return stock holds ${available}; cannot transfer ${requested}.`);
    this.name = 'InsufficientReturnStockError';
  }
}

/**
 * Move units from Branch Return Stock into Production Stock — the only bridge
 * between the two inventories.
 *
 * One SQL transaction debits the one and credits the other (as `return_transfer`)
 * under the same `refId`. A repeat with the same `refId` moves nothing and comes
 * back `duplicate`.
 */
export async function transferReturnStockToProduction(params: {
  productId: string;
  productName: string;
  qty: number;
  reason: string;
  refId: string;
  actorId?: string | null;
  actorName?: string | null;
}): Promise<{ returnStock: number; productionStock: number; duplicate: boolean }> {
  const { data, error } = await db.rpc('transfer_return_stock_to_production', {
    p_product_id: params.productId,
    p_product_name: params.productName,
    p_qty: params.qty,
    p_ref_id: params.refId,
    p_business_date: businessDateStr(),
    p_reason: params.reason,
    p_created_by: params.actorId ?? null,
    p_created_by_name: params.actorName ?? null,
  });
  if (error) throw error;

  const result = (data ?? {}) as {
    status?: string; error?: string; requested?: number | string; available?: number | string;
    returnStock?: number | string; productionStock?: number | string;
  };
  if (result.status === 'invalid') {
    throw Object.assign(new Error(result.error ?? 'Invalid transfer'), { status: 400 });
  }
  if (result.status === 'insufficient') {
    throw new InsufficientReturnStockError(Number(result.requested ?? params.qty), Number(result.available ?? 0));
  }
  return {
    returnStock: Number(result.returnStock ?? 0),
    productionStock: Number(result.productionStock ?? 0),
    duplicate: result.status === 'duplicate',
  };
}

/**
 * The Branch Return Stock table for a Karachi business day, folded out of
 * `return_stock_history` the same way the production table is folded out of its
 * own ledger: opening is everything before the day, the rest is the day itself.
 *
 * Products with nothing on hand and nothing happening are absent.
 */
export async function getReturnStockRows(date: string = businessDateStr()): Promise<ReturnStockRow[]> {
  // Both ledger reads are paged: every read is capped at DB_MAX_ROWS, and the
  // opening is a sum over the WHOLE ledger before the date, so one plain read
  // would quietly total only its first thousand rows.
  const [products, prior, history] = await Promise.all([
    db.from('products').select('id, name, stock_code, category_id, category_name'),
    readAllHistory<{ product_id: string; delta: number | string }>(
      'id, product_id, delta',
      (q) => q.lt('business_date', date),
    ),
    readAllHistory<{ product_id: string; product_name: string; type: ReturnStockMovementType; delta: number | string }>(
      'id, product_id, product_name, type, delta',
      (q) => q.eq('business_date', date),
    ),
  ]);
  if (products.error) throw products.error;

  const metaById = new Map(
    ((products.data ?? []) as {
      id: string; name: string; stock_code: string | null;
      category_id: string | null; category_name: string | null;
    }[]).map((p) => [p.id, p]),
  );

  const rows = new Map<string, ReturnStockRow>();
  const rowFor = (productId: string, fallbackName = 'Unknown product'): ReturnStockRow => {
    let r = rows.get(productId);
    if (!r) {
      const meta = metaById.get(productId);
      r = {
        productId,
        stockCode: meta?.stock_code ?? '—',
        productName: meta?.name ?? fallbackName,
        categoryId: meta?.category_id ?? null,
        categoryName: meta?.category_name ?? null,
        opening: 0,
        returnedToday: 0,
        transferredToday: 0,
        balance: 0,
      };
      rows.set(productId, r);
    }
    return r;
  };

  for (const h of prior) {
    rowFor(h.product_id).opening += Number(h.delta ?? 0);
  }
  for (const h of history) {
    const row = rowFor(h.product_id, h.product_name);
    const delta = Number(h.delta ?? 0);
    if (h.type === 'return_in') row.returnedToday += delta;
    else if (h.type === 'transfer_out') row.transferredToday -= delta;
  }
  for (const row of rows.values()) {
    row.balance = row.opening + row.returnedToday - row.transferredToday;
  }

  return [...rows.values()]
    .filter((r) => r.opening !== 0 || r.returnedToday !== 0 || r.transferredToday !== 0)
    .sort((a, b) => b.balance - a.balance || a.productName.localeCompare(b.productName));
}

/**
 * Every `return_stock_history` row matching `filter`, read in pages ordered by
 * id so no row is skipped or read twice between pages.
 */
async function readAllHistory<T>(
  columns: string,
  filter: (q: QueryBuilder) => QueryBuilder,
): Promise<T[]> {
  const size = Math.min(maxRows(), 1000);
  const out: T[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await filter(db.from('return_stock_history').select(columns))
      .order('id', { ascending: true })
      .range(from, from + size - 1);
    if (error) throw error;
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < size) return out;
  }
}

/**
 * Branch Return Stock broken down by the branch each return came from, over an
 * optional business-date range (inclusive).
 *
 * A breakdown of the same ledger the Return Stock total is folded from, so the
 * two can never disagree: Σ units here = `returnedIn`, and `returnedIn −
 * transferredOut` over all time = Return Stock on hand. Transfers carry no
 * branch and are reported once, beside the rows, never charged to a branch.
 */
export async function getReturnStockByBranch(query: { from?: string; to?: string } = {}): Promise<ReturnStockByBranch> {
  const [history, branches] = await Promise.all([
    readAllHistory<{
      product_id: string; product_name: string; type: ReturnStockMovementType;
      delta: number | string; branch_id: string | null; business_date: string; created_by_name: string | null;
    }>(
      'id, product_id, product_name, type, delta, branch_id, business_date, created_by_name',
      (q) => {
        let f = q;
        if (query.from) f = f.gte('business_date', query.from);
        if (query.to) f = f.lte('business_date', query.to);
        return f;
      },
    ),
    db.from('branches').select('id, name'),
  ]);
  if (branches.error) throw branches.error;
  const nameById = new Map(((branches.data ?? []) as { id: string; name: string }[]).map((b) => [b.id, b.name]));

  const rows = new Map<string, ReturnStockBranchRow & { byProduct: Map<string, ReturnStockBranchRow['products'][number]> }>();
  let returnedIn = 0;
  let transferredOut = 0;

  for (const h of history) {
    const delta = Number(h.delta ?? 0);
    if (h.type === 'transfer_out') { transferredOut -= delta; continue; }
    if (h.type !== 'return_in') continue;
    returnedIn += delta;

    const key = h.branch_id ?? '';
    let r = rows.get(key);
    if (!r) {
      r = {
        branchId: h.branch_id,
        branchName: h.branch_id ? (nameById.get(h.branch_id) ?? 'Unknown branch') : 'No branch recorded',
        returns: 0, units: 0, movedUnits: 0, lastReturnDate: null, products: [], byProduct: new Map(),
      };
      rows.set(key, r);
    }
    r.returns += 1;
    r.units += delta;
    if (h.created_by_name === 'migration 139') r.movedUnits += delta;
    if (!r.lastReturnDate || h.business_date > r.lastReturnDate) r.lastReturnDate = h.business_date;

    let p = r.byProduct.get(h.product_id);
    if (!p) {
      p = { productId: h.product_id, productName: h.product_name, returns: 0, units: 0 };
      r.byProduct.set(h.product_id, p);
    }
    p.returns += 1;
    p.units += delta;
  }

  return {
    rows: [...rows.values()]
      .map(({ byProduct, ...r }) => ({
        ...r,
        products: [...byProduct.values()].sort((a, b) => b.units - a.units || a.productName.localeCompare(b.productName)),
      }))
      .sort((a, b) => b.units - a.units || a.branchName.localeCompare(b.branchName)),
    returnedIn,
    transferredOut,
  };
}

/**
 * The By Branch summary as an Excel workbook, built from the same
 * `getReturnStockByBranch` the page shows so the two can never disagree.
 *
 *   Sheet 1 "By Branch"          — one row per branch, an All branches total,
 *                                  and the returned − transferred = on hand line.
 *   Sheet 2 "Branch × Product"   — each branch's products, a subtotal per branch
 *                                  and a grand total equal to sheet 1's.
 */
export async function returnStockByBranchWorkbook(query: { from?: string; to?: string } = {}): Promise<Buffer> {
  const data = await getReturnStockByBranch(query);
  const period = query.from || query.to
    ? `Period: ${query.from ?? 'start'} to ${query.to ?? businessDateStr()}`
    : `All time, up to ${businessDateStr()}`;
  const preamble: NonNullable<ExcelSheet['preamble']> = [
    { cells: ['Branch Return Stock by Branch'], bold: true, size: 14 },
    { cells: [period] },
    { cells: ['A breakdown of the Return Stock total by the branch each return came from. It is not added to Production Stock or branch stock.'] },
  ];
  const qty: ExcelColumn = { numFmt: '#,##0' };

  const summaryRows: (string | number)[][] = data.rows.map((r) => [
    r.branchName,
    r.returns,
    r.units,
    data.returnedIn > 0 ? r.units / data.returnedIn : 0,
    r.products.length,
    r.movedUnits,
    r.lastReturnDate ?? '',
  ]);
  summaryRows.push([
    'All branches',
    data.rows.reduce((t, r) => t + r.returns, 0),
    data.returnedIn,
    data.returnedIn > 0 ? 1 : 0,
    '',
    data.rows.reduce((t, r) => t + r.movedUnits, 0),
    '',
  ]);

  const filtered = !!(query.from || query.to);
  const reconcile = filtered
    ? `In this period: ${data.returnedIn} returned from branches, ${data.transferredOut} transferred to Production.`
    : `${data.returnedIn} returned from branches − ${data.transferredOut} transferred to Production = ${data.returnedIn - data.transferredOut} in Return Stock on hand.`;

  const detailRows: (string | number)[][] = [];
  const detailTotals: number[] = [];
  for (const r of data.rows) {
    for (const p of r.products) detailRows.push([r.branchName, p.productName, p.returns, p.units]);
    detailTotals.push(detailRows.length);
    detailRows.push([`${r.branchName} total`, '', r.returns, r.units]);
  }
  detailTotals.push(detailRows.length);
  detailRows.push(['All branches', '', data.rows.reduce((t, r) => t + r.returns, 0), data.returnedIn]);

  return genericExcelMultiSheet([
    {
      title: 'By Branch',
      headers: ['Branch', 'Returns', 'Units', 'Share', 'Products', 'Moved from Production (3 Oct 2026)', 'Last Return'],
      rows: summaryRows,
      columns: [{}, qty, qty, { numFmt: '0%' }, qty, qty, { date: true, numFmt: 'dd mmm yyyy' }],
      totalRows: [summaryRows.length - 1],
      preamble,
      borders: true,
      notes: [[{ text: reconcile, bold: true }]],
    },
    {
      title: 'Branch × Product',
      headers: ['Branch', 'Product', 'Returns', 'Units'],
      rows: detailRows,
      columns: [{}, {}, qty, qty],
      totalRows: detailTotals,
      preamble,
      borders: true,
    },
  ]);
}

/** Total Branch Return Stock on hand right now, across all products. */
export async function getReturnStockTotal(): Promise<number> {
  const { data, error } = await db.from('return_stock').select('balance');
  if (error) throw error;
  return ((data ?? []) as { balance: number | string }[]).reduce((s, r) => s + Number(r.balance ?? 0), 0);
}

const MOVEMENT_PAGE_MAX = 200;

/** The Branch Return Stock ledger, newest first. Every filter is server-side. */
export async function getReturnStockMovements(query: {
  from?: string;
  to?: string;
  productId?: string;
  branchId?: string;
  type?: ReturnStockMovementType;
  limit?: number;
  offset?: number;
}): Promise<{ rows: ReturnStockMovementRow[]; total: number }> {
  const limit = Math.min(Math.max(query.limit ?? 50, 1), MOVEMENT_PAGE_MAX);
  const offset = Math.max(query.offset ?? 0, 0);

  let q = db
    .from('return_stock_history')
    .select(
      'id, created_at, business_date, product_id, product_name, type, delta, balance_after, branch_id, production_return_id, ref_id, created_by_name, reason, branch:branches(name)',
      { count: 'exact' },
    )
    .order('business_date', { ascending: false })
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + limit - 1);
  if (query.from) q = q.gte('business_date', query.from);
  if (query.to) q = q.lte('business_date', query.to);
  if (query.productId) q = q.eq('product_id', query.productId);
  if (query.branchId) q = q.eq('branch_id', query.branchId);
  if (query.type) q = q.eq('type', query.type);

  const { data, error, count } = await q;
  if (error) throw error;

  const rows = ((data ?? []) as unknown as {
    id: string; created_at: string; business_date: string; product_id: string; product_name: string;
    type: ReturnStockMovementType; delta: number | string; balance_after: number | string;
    branch_id: string | null; production_return_id: string | null; ref_id: string;
    created_by_name: string | null; reason: string | null; branch: { name: string } | null;
  }[]).map((h) => ({
    id: h.id,
    createdAt: h.created_at,
    businessDate: h.business_date,
    productId: h.product_id,
    productName: h.product_name,
    type: h.type,
    qty: Number(h.delta ?? 0),
    balanceAfter: Number(h.balance_after ?? 0),
    branchId: h.branch_id,
    branchName: h.branch?.name ?? null,
    productionReturnId: h.production_return_id,
    referenceId: h.ref_id,
    createdByName: h.created_by_name,
    reason: h.reason,
  }));
  return { rows, total: count ?? rows.length };
}

/** Ceiling on rows in one All Return Items export (the sheet says so if it bites). */
const MOVEMENT_EXPORT_CAP = 50_000;

/**
 * The All Return Items list as an Excel workbook, with the same filters the
 * page applies, every matching row (read page by page), newest first, and a
 * total of the Qty column.
 */
export async function returnStockMovementsWorkbook(query: {
  from?: string; to?: string; productId?: string; branchId?: string; type?: ReturnStockMovementType;
}): Promise<Buffer> {
  const rows: ReturnStockMovementRow[] = [];
  let total = 0;
  // Advance by what each page actually returned: a read cap below the page
  // size would otherwise end the loop after the first short page.
  while (rows.length < MOVEMENT_EXPORT_CAP) {
    const page = await getReturnStockMovements({ ...query, limit: MOVEMENT_PAGE_MAX, offset: rows.length });
    total = page.total;
    rows.push(...page.rows);
    if (page.rows.length === 0 || rows.length >= total) break;
  }

  const [product, branch] = await Promise.all([
    query.productId ? db.from('products').select('name').eq('id', query.productId).maybeSingle() : null,
    query.branchId ? db.from('branches').select('name').eq('id', query.branchId).maybeSingle() : null,
  ]);
  const nameOf = (r: { data: unknown } | null) => (r?.data as { name?: string } | null)?.name;

  const scope = [
    query.from || query.to ? `Period: ${query.from ?? 'start'} to ${query.to ?? businessDateStr()}` : `All time, up to ${businessDateStr()}`,
    query.productId ? `Product: ${nameOf(product) ?? 'Unknown product'}` : 'All products',
    query.branchId ? `Branch: ${nameOf(branch) ?? 'Unknown branch'}` : 'All branches',
  ].join('   ·   ');

  const body: (string | number)[][] = rows.map((m) => [
    m.businessDate,
    m.productName,
    m.branchName ?? '—',
    m.type === 'transfer_out' ? 'Transferred to Production' : 'Returned',
    m.qty,
    m.reason ?? '',
    m.createdByName === 'migration 139' ? 'Moved from Production Stock (3 Oct 2026)' : (m.createdByName ?? ''),
    m.balanceAfter,
  ]);
  body.push(['Total', `${rows.length} items`, '', '', rows.reduce((t, m) => t + m.qty, 0), '', '', '']);

  const notes: NonNullable<ExcelSheet['notes']> = [];
  if (rows.length < total) {
    notes.push([{ text: `Only the newest ${rows.length} of ${total} items are in this file. Narrow the dates to export the rest.`, bold: true }]);
  }
  notes.push([{ text: 'Return Stock after = that product\'s Return Stock once this item was booked. Return Stock is not part of Production Stock or branch stock.' }]);

  const qty: ExcelColumn = { numFmt: '#,##0' };
  return genericExcelMultiSheet([{
    title: 'All Return Items',
    headers: ['Date', 'Product', 'Branch', 'Type', 'Qty', 'Reason', 'Accepted by', 'Return Stock after'],
    rows: body,
    columns: [{ date: true, numFmt: 'dd mmm yyyy' }, {}, {}, {}, qty, { width: 40 }, {}, qty],
    totalRows: [body.length - 1],
    preamble: [
      { cells: ['Return Stock — All Return Items'], bold: true, size: 14 },
      { cells: [scope] },
    ],
    borders: true,
    notes,
  }]);
}
