import { randomUUID } from 'crypto';
import { dbFor, maxRows } from '../db';
import {
  businessDateStr,
  productionStockStatus,
  type AdminProductionStockRow,
  type ProductionStockFigures,
  type ProductionStockMovementType,
  type ProductionStockRow,
} from '../shared';
import {
  InsufficientStockError,
  NegativeBalanceError,
  type SaleBalance,
  type SaleItem,
  type StockShortfall,
} from './stock.service';

const db = dbFor('production-stock');

/**
 * Central Production Stock pool (no cron). Mirrors the derived-stock approach in
 * `stock.service.ts` but for a single, branch-agnostic pool: every movement is
 * appended to `production_stock_history`, and the day is rebuilt from it.
 *
 * ── THE POOL IS DAY-SCOPED. THERE IS NO CARRY-FORWARD. ──────────────────────
 * `production_stock.balance` is still written — it is the ledger's own running
 * total and the source of each history row's `balance_after` — but NOTHING in
 * this module reads it any more, and no figure this module returns is derived
 * from it. `balance` is Σ delta over the whole ledger up to the date, which is
 * why it is simultaneously the day's closing figure and the next day's opening.
 *
 * That is deliberate, not an oversight. The bakery bakes fresh every morning, so
 * a running total that never resets only ever misreported today: a product whose
 * pool sat at −40 showed the 50 units made this morning as −40-and-rising, the
 * counter refused to sell stock that was physically on the shelf, and the Demand
 * Summary showed a shortfall nobody could bake away. Reading the day on its own
 * puts newly prepared stock on the positive figure it actually is.
 *
 * Stock therefore enters the pool ONE way: by being prepared (or returned into
 * it) on the day it is sold from.
 *
 * The read-modify-write lives in apply_production_stock_movement (migration 15)
 * for the same reason as branch stock: PostgREST gives each call its own
 * transaction, so a ledger read and its write cannot be made atomic from here.
 *
 * Idempotency is the UNIQUE (ref_id, product_id, type) — a retry that reuses the
 * same refId is a no-op. A negative day is allowed (flagged in the UI, never
 * blocked) for everything except a counter sale, which is a decision at the till
 * rather than a record of something that already happened — see
 * commitProductionSaleTransaction.
 */

interface ProductionMovementInput {
  productId: string;
  productName: string;
  delta: number; // signed
  type: ProductionStockMovementType;
  refId: string;
  /** Defaults to the day the request arrived; see commitBranchReturn. */
  businessDate?: string;
  /**
   * Audit fields (migration 89). All optional: the RPC defaults them to NULL, so
   * a call site that has no branch or no acting user simply omits them rather
   * than inventing one.
   */
  branchId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  reason?: string | null;
}

/**
 * Apply one signed movement to the pool.
 *
 * Returns the ledger's post-movement running total. That figure is bookkeeping —
 * `balance_after` on the history row — and no caller should report it or decide
 * on it; read the day back through `getProductionStockRows` instead.
 */
export async function applyProductionStockMovement(input: ProductionMovementInput): Promise<number> {
  const { data, error } = await db.rpc('apply_production_stock_movement', {
    p_product_id: input.productId,
    p_product_name: input.productName,
    p_delta: input.delta,
    p_type: input.type,
    p_ref_id: input.refId,
    p_business_date: input.businessDate ?? businessDateStr(),
    p_branch_id: input.branchId ?? null,
    p_created_by: input.createdBy ?? null,
    p_created_by_name: input.createdByName ?? null,
    p_reason: input.reason ?? null,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

/**
 * Record "Today's Prepared Products" — each qty is positive; ADDS to the pool.
 *
 * Additive, never a replacement: a second batch on the same day appends a second
 * movement rather than overwriting the first, which is why the form shows its
 * entries as "+5 → 30". Opening stock is untouched by construction — it is a
 * different day's arithmetic.
 */
export function prepareProducts(
  refId: string,
  items: { productId: string; productName: string; qty: number }[],
  actor?: { id?: string | null; name?: string | null },
  opts: { businessDate?: string; reason?: string | null } = {},
): Promise<number[]> {
  return Promise.all(
    items.map((i) =>
      applyProductionStockMovement({
        productId: i.productId,
        productName: i.productName,
        delta: Math.abs(i.qty),
        type: 'prepare',
        refId,
        ...(opts.businessDate ? { businessDate: opts.businessDate } : {}),
        reason: opts.reason ?? null,
        createdBy: actor?.id ?? null,
        createdByName: actor?.name ?? null,
      }),
    ),
  );
}

/**
 * Move verified units OUT of the pool (recorded as a negative delta).
 *
 * Despite the name this fires at BRANCH VERIFICATION, not at approval
 * (migration 58): stock leaves when the branch counts it in. Until then the units
 * are reserved against the demand queue but still physically on the shelf, which
 * is the outstanding `branchDemand` figure — displayed beside the balance, never
 * subtracted from it.
 *
 * `branch` is carried so the ledger can say who the goods went to — a
 * DEMAND_RELEASED row with no branch is unauditable.
 */
export function transferOutOnApproval(
  orderId: string,
  items: { productId: string; productName: string; qty: number }[],
  branch?: { id?: string | null },
  actor?: { id?: string | null; name?: string | null },
): Promise<number[]> {
  return Promise.all(
    items
      .filter((i) => i.qty > 0)
      .map((i) =>
        applyProductionStockMovement({
          productId: i.productId,
          productName: i.productName,
          delta: -Math.abs(i.qty),
          type: 'transfer_out',
          refId: orderId,
          branchId: branch?.id ?? null,
          createdBy: actor?.id ?? null,
          createdByName: actor?.name ?? null,
        }),
      ),
  );
}

// There is deliberately NO "return into pool" here. An accepted branch return is
// Branch Return Stock (return-stock.service.ts) and moves nothing in this pool;
// the only bridge is the explicit transfer in that module (migration 139).

/**
 * Atomically validate the pool, write the order + its line items, decrement
 * `production_stock` and append `production_stock_history` — all inside ONE
 * transaction (migration 35's commit_production_sale).
 *
 * The production-counter sibling of `commitSaleTransaction`
 * (stock.service.ts): identical parameters and return shape, but the units come
 * out of the central pool instead of a branch's `stock`. `branchId` is
 * attribution only — it lands on the order row (orders.branch_id is NOT NULL, and
 * it is what puts the sale in that branch's revenue reports) and moves no branch
 * balance.
 *
 * Unlike `applyProductionStockMovement`, this one BLOCKS rather than letting the
 * pool go negative — see the migration header for why a sale is different from a
 * prepare/transfer/return. Throws `InsufficientStockError` with nothing
 * persisted, so the route can reuse the same 409 path as the branch POS sale.
 *
 * WHAT IT BLOCKS AGAINST is the DAY's balance, not the running pool total
 * (migration 88). The `available` figure in a shortfall is therefore what today's
 * movements leave on the shelf — the same number the Production Stock page and
 * the sale form show — so a 409 can no longer disagree with either.
 */
export async function commitProductionSaleTransaction(params: {
  order: Record<string, unknown>;
  items: SaleItem[];
  branchId: string;
}): Promise<{ orderId: string; balances: Map<string, SaleBalance> }> {
  const { data, error } = await db.rpc('commit_production_sale', {
    p_order: params.order,
    p_items: params.items,
    p_branch_id: params.branchId,
    p_business_date: businessDateStr(),
  });
  if (error) throw error;

  const result = data as
    | { status: 'ok'; orderId: string; balances: Record<string, { productName: string; before: number; after: number }> }
    | { status: 'insufficient'; shortfalls: StockShortfall[] };

  if (result.status === 'insufficient') {
    throw new InsufficientStockError(
      result.shortfalls.map((s) => ({
        productId: s.productId,
        productName: s.productName,
        requested: Number(s.requested),
        available: Number(s.available),
      })),
    );
  }

  const balances = new Map<string, SaleBalance>();
  for (const [productId, b] of Object.entries(result.balances ?? {})) {
    balances.set(productId, {
      productName: b.productName,
      before: Number(b.before),
      after: Number(b.after),
    });
  }
  return { orderId: result.orderId, balances };
}

/**
 * The outstanding branch claim on the pool, per product.
 *
 * "Outstanding" means claimed but NOT yet off the shelf.
 *
 * ── WHICH STATUSES COUNT, AND WHY ────────────────────────────────────────────
 * The lifecycle is pending → awaiting_verification → verified → approved, and
 * stock leaves at VERIFY, not at review (migration 58):
 *
 *   · `pending`                — submitted, unreviewed. Claimed, still on the shelf.
 *   · `awaiting_verification`  — Production committed to sending it; the branch has
 *                                not counted it in. STILL on the shelf.
 *   · `verified`               — counted in, `transfer_out` written. Gone.
 *   · `approved`               — Production's closing sign-off AFTER verification.
 *                                Stock moved at the previous step; claims nothing.
 *   · `rejected` / `cancelled` — never will.
 *
 * So the outstanding pair is pending + awaiting_verification. Counting `approved`
 * would double-count every completed order: its units are already out of the
 * ledger via transfer_out, and adding them back as a claim would make a finished
 * demand permanently suppress the pool.
 *
 * Quantity per line: `qty` while pending (nobody has decided how much to send),
 * `approved_qty` once Production has decided. `?? qty` covers a row whose
 * approved_qty was never written.
 */
export async function getOutstandingDemand(): Promise<Map<string, number>> {
  const { current, earlier } = await getOutstandingDemandByMonth(null);
  const out = new Map(current);
  for (const [id, qty] of earlier) out.set(id, (out.get(id) ?? 0) + qty);
  return out;
}

/**
 * The same outstanding claim, split by the month the demand was RAISED in
 * (`business_date`): `current` is demands raised on or after `monthStart`,
 * `earlier` is the ones still open from a previous month. The Production Stock
 * page counts Branch Demand month by month and shows what an earlier month left
 * open in its own column, so a demand is never in both.
 *
 * `monthStart` null puts everything in `current`.
 */
export async function getOutstandingDemandByMonth(
  monthStart: string | null,
): Promise<{ current: Map<string, number>; earlier: Map<string, number> }> {
  const { data, error } = await db
    .from('production_orders')
    .select('status, business_date, items:production_order_items(product_id, qty, approved_qty)')
    .in('status', ['pending', 'awaiting_verification']);
  if (error) throw error;

  const current = new Map<string, number>();
  const earlier = new Map<string, number>();
  for (const o of (data ?? []) as unknown as {
    status: string;
    business_date: string | null;
    items: { product_id: string | null; qty: number | string; approved_qty: number | string | null }[];
  }[]) {
    const raised = o.business_date ? String(o.business_date).slice(0, 10) : null;
    const target = monthStart && raised && raised < monthStart ? earlier : current;
    for (const it of o.items ?? []) {
      if (!it.product_id) continue;
      // A reviewed order claims what Production agreed to send; a pending one
      // claims what the branch asked for, because nothing has been decided yet.
      const qty =
        o.status === 'pending' ? Number(it.qty ?? 0) : Number(it.approved_qty ?? it.qty ?? 0);
      if (!qty) continue;
      target.set(it.product_id, (target.get(it.product_id) ?? 0) + qty);
    }
  }
  return { current, earlier };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'Nov 2026' for any date in December 2026: the month previousMonthBalance closes. */
export function previousMonthLabel(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)); // 1-12
  return m === 1 ? `Dec ${y - 1}` : `${MONTHS[m - 2]} ${y}`;
}

/** 'YYYY-MM-01' for a 'YYYY-MM-DD' business date. */
export function monthStartOf(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

// ── Summing the ledger in the database ───────────────────────────────────────
//
// Every read through the db layer is capped at DB_MAX_ROWS (1000) rows. The
// opening is a sum over the WHOLE ledger before a date — thousands of rows once
// a few months have gone by — so fetching the rows and adding them up in Node
// quietly summed only the first thousand. The sums are done by
// `data_engine_aggregate` instead, which returns one row per product (per
// movement type), well under the cap.

type LedgerCond =
  | { column: string; op: 'eq' | 'lt' | 'lte' | 'gte'; value: string }
  | { and: LedgerCond[] };

interface LedgerSum { productId: string; type: ProductionStockMovementType | null; delta: number }

const MOVEMENT_TYPES: ProductionStockMovementType[] = [
  'prepare', 'transfer_out', 'return_transfer', 'return_in', 'sale', 'adjustment',
];

async function aggregateLedger(where: LedgerCond, groupBy: string[]): Promise<LedgerSum[]> {
  const { data, error } = await db.rpc('data_engine_aggregate', {
    p_table: 'production_stock_history',
    p_where: where,
    p_metrics: [{ metric: 'sum', column: 'delta' }],
    p_group_by: groupBy,
  });
  if (error) throw error;
  const rows = (data ?? []) as Record<string, unknown>[];
  if (rows.length >= maxRows()) {
    // More groups than one read returns: refuse rather than report a short sum.
    throw new Error('Production stock: too many products to total in one read');
  }
  return rows.map((r) => ({
    productId: String(r['product_id']),
    type: (r['type'] as ProductionStockMovementType | undefined) ?? null,
    delta: Number(r['sum:delta'] ?? 0),
  }));
}

/** Σ delta per product over the slice. */
function ledgerSums(where: LedgerCond): Promise<LedgerSum[]> {
  return aggregateLedger(where, ['product_id']);
}

/** Σ delta per product AND movement type over the slice — one read per type. */
async function ledgerSumsByType(where: LedgerCond): Promise<LedgerSum[]> {
  const parts = await Promise.all(
    MOVEMENT_TYPES.map((t) =>
      aggregateLedger({ and: [where, { column: 'type', op: 'eq', value: t }] }, ['product_id']).then((rows) =>
        rows.map((r) => ({ ...r, type: t })),
      ),
    ),
  );
  return parts.flat();
}

/**
 * The one arithmetic every Production Stock figure set uses (month-wise):
 *
 *   totalStock = opening + prepared − approved demand        (this month only)
 *   balance    = previousMonthBalance + opening + prepared + fromReturns
 *                + adjustment − approved demand − sold       (the real shelf)
 *   available  = balance − branchDemand − previousMonthDemand
 */
function foldFigures(f: ProductionStockFigures): void {
  f.totalStock = f.opening + f.preparedToday - f.demandFulfilled;
  f.balance =
    f.previousMonthBalance + f.opening + f.preparedToday + f.returnTransferIn + f.returned +
    f.adjustment - f.demandFulfilled - f.soldToday;
  f.available = f.balance - f.branchDemand - f.previousMonthDemand;
}

/**
 * Build the Production Stock table for a Karachi business day.
 *
 * Returns the nine figures the page shows, per product, all folded out of
 * `production_stock_history` except the reserved half of `branchDemand` (see
 * `getOutstandingDemand`). `ProductionStockFigures` in @mb/shared carries the
 * arithmetic and the reasoning for why `branchDemand` has two halves.
 *
 * ── TWO LEDGER READS, NOT ONE ────────────────────────────────────────────────
 * `opening` is Σ delta strictly BEFORE the date; the day's figures are the
 * movements ON it. Those are different predicates over the same table, so this
 * cannot be one query — and `production_stock.balance` is no help for a past date,
 * because that column holds only the running total as of now and has no history.
 *
 * The opening read is an aggregate over potentially the whole ledger, so it asks
 * for a narrow (product_id, delta) projection rather than a row fetch: it is
 * summed and thrown away.
 *
 * ── WHICH PRODUCTS COME BACK ─────────────────────────────────────────────────
 * Anything that CARRIES a figure: a movement on the day, an outstanding demand, or
 * a non-zero opening. A product sitting at zero with nothing happening is absent
 * rather than a row of noughts — and every caller that keys a map off this reads a
 * missing product as 0, which is exactly what an omitted row means.
 */
export async function getProductionStockRows(date: string = businessDateStr()): Promise<ProductionStockRow[]> {
  return getProductionStockWindowRows(date, date);
}

/**
 * The same table over a From–To window, for the Production Stock export.
 *
 *   opening   — the stock at the START of `from` (Σ delta strictly before it)
 *   movements — every prepare / delivery / sale / return transfer / adjustment
 *               ON `from`…`to`, summed
 *   balance   — the CLOSING stock at the END of `to` (opening + the movements)
 *
 * A one-day window is exactly the page's day. Outstanding branch demand is a
 * fact about NOW, so it is only counted when the window ends today.
 */
export async function getProductionStockWindowRows(from: string, to: string): Promise<ProductionStockRow[]> {
  const date = to;
  // MONTH-WISE (2026-12-14). Opening, Total Stock and Branch Demand count from
  // the 1st of the month; whatever earlier months left is carried in its own
  // figures (previousMonthBalance / previousMonthDemand) instead of being folded
  // into this month's. Balance still includes the carry, so it stays the real
  // shelf figure the counter sells against.
  const monthStart = monthStartOf(from);
  const [products, carried, prior, history, demand] = await Promise.all([
    db.from('products').select('id, name, stock_code, is_active, category_id, category_name'),
    ledgerSums({ column: 'business_date', op: 'lt', value: monthStart }),
    from > monthStart
      ? ledgerSums({ and: [
          { column: 'business_date', op: 'gte', value: monthStart },
          { column: 'business_date', op: 'lt', value: from },
        ] })
      : Promise.resolve([] as LedgerSum[]),
    ledgerSumsByType({ and: [
      { column: 'business_date', op: 'gte', value: from },
      { column: 'business_date', op: 'lte', value: to },
    ] }),
    getOutstandingDemandByMonth(monthStart),
  ]);
  if (products.error) throw products.error;

  const catalogue = (products.data ?? []) as {
    id: string; name: string; stock_code: string; is_active: boolean;
    category_id: string | null; category_name: string | null;
  }[];
  const metaById = new Map(catalogue.map((p) => [p.id, p]));

  const rows = new Map<string, ProductionStockRow>();
  const rowFor = (productId: string, fallbackName = 'Unknown product'): ProductionStockRow => {
    let r = rows.get(productId);
    if (!r) {
      const meta = metaById.get(productId);
      r = {
        productId,
        stockCode: meta?.stock_code ?? '—',
        productName: meta?.name ?? fallbackName,
        categoryId: meta?.category_id ?? null,
        categoryName: meta?.category_name ?? null,
        previousMonthBalance: 0,
        previousMonthDemand: 0,
        opening: 0,
        preparedToday: 0,
        totalStock: 0,
        branchDemand: 0,
        demandFulfilled: 0,
        soldToday: 0,
        returnTransferIn: 0,
        returned: 0,
        adjustment: 0,
        balance: 0,
        available: 0,
        status: 'out',
      };
      rows.set(productId, r);
    }
    return r;
  };

  // ── Last month's balance: everything booked BEFORE the 1st of the month ────
  for (const h of carried) {
    rowFor(h.productId).previousMonthBalance += h.delta;
  }

  // ── Opening: what THIS month booked before the day ─────────────────────────
  // previousMonthBalance + opening is the previous business day's closing
  // balance by construction. No snapshot, no reset, no 2 AM job — which matters,
  // because the node-cron schedulers in this project are all commented out and a
  // job-based carry-forward would silently never run.
  for (const h of prior) {
    rowFor(h.productId).opening += h.delta;
  }

  // ── The day's own movements ────────────────────────────────────────────────
  // SIGNED, not Math.abs. The pool stores prepare/return_transfer positive and
  // transfer_out/sale negative, so negating the two outbound types reports them
  // positive for display. It matters for corrections: an admin lowering "Prepared"
  // appends a NEGATIVE 'prepare', and abs() would count that as more production.
  for (const h of history) {
    const row = rowFor(h.productId);
    const delta = h.delta;
    if (h.type === 'prepare') row.preparedToday += delta;
    else if (h.type === 'transfer_out') row.demandFulfilled -= delta;
    else if (h.type === 'return_transfer') row.returnTransferIn += delta;
    // Pre-migration-139 rows only: nothing writes 'return_in' any more.
    else if (h.type === 'return_in') row.returned += delta;
    else if (h.type === 'sale') row.soldToday -= delta;
    else if (h.type === 'adjustment') row.adjustment += delta;
  }

  // ── The outstanding branch claim ───────────────────────────────────────────
  // NOT date-scoped: an outstanding demand is outstanding NOW, whatever day it was
  // raised on. Applied only while the page is showing TODAY — on a closed day the
  // live queue describes no moment that day ever had, and a shortage chip against
  // last Tuesday would be meaningless.
  if (date === businessDateStr()) {
    for (const [productId, qty] of demand.current) {
      if (qty) rowFor(productId).branchDemand += qty;
    }
    for (const [productId, qty] of demand.earlier) {
      if (qty) rowFor(productId).previousMonthDemand += qty;
    }
  }

  // ── Fold the row up ────────────────────────────────────────────────────────
  //     totalStock = opening + prepared − fulfilled   (this month only)
  //     balance    = previousMonthBalance + opening + prepared + returnTransferIn
  //                  + returned + adjustment − fulfilled − sold
  //     available  = balance − branchDemand − previousMonthDemand
  // (foldFigures holds the arithmetic.)
  //
  // `adjustment` is signed, so the spec's "+ positive − negative" is one addition.
  // Every figure is counted EXACTLY once.
  //
  // BRANCH RETURN STOCK IS NOT IN THIS SUM. Accepted returns sit in their own
  // inventory; `returnTransferIn` is only what was explicitly transferred here,
  // and `returned` is the legacy automatic credit, zero since migration 139.
  //
  // OUTSTANDING DEMAND IS NOT IN THE BALANCE. A branch asking for goods does not
  // consume them — the units are still on the shelf until the branch verifies the
  // delivery, which is what `demandFulfilled` counts. That also makes `balance`
  // exactly Σ delta over the ledger, which is why tomorrow's previousMonthBalance +
  // opening is today's balance with no further work.
  for (const row of rows.values()) {
    foldFigures(row);
    row.status = productionStockStatus(row.balance, row.branchDemand + row.previousMonthDemand);
  }

  const carriesFigures = (r: ProductionStockRow): boolean =>
    r.previousMonthBalance !== 0 || r.previousMonthDemand !== 0 || r.opening !== 0 || r.preparedToday !== 0 || r.branchDemand !== 0 ||
    r.demandFulfilled !== 0 || r.soldToday !== 0 || r.returnTransferIn !== 0 ||
    r.returned !== 0 || r.adjustment !== 0;

  // Shortages first — the rows someone has to do something about — then by size.
  const URGENCY: Record<ProductionStockRow['status'], number> = { shortage: 0, out: 1, low: 2, healthy: 3 };
  return [...rows.values()]
    .filter(carriesFigures)
    .sort((a, b) =>
      URGENCY[a.status] - URGENCY[b.status] ||
      b.balance - a.balance ||
      a.productName.localeCompare(b.productName));
}

/**
 * Admin → Production Stock: every active product on one business day, including
 * the ones sitting at zero (the production page leaves those out), so stock can be
 * added to a product that has never moved. A discontinued product stays listed
 * while it still carries a figure. The figures are getProductionStockRows' own.
 */
export async function getAdminProductionStockRows(date: string = businessDateStr()): Promise<AdminProductionStockRow[]> {
  const [rows, products, pool] = await Promise.all([
    getProductionStockRows(date),
    db.from('products').select('id, name, stock_code, is_active, is_special, category_id, category_name'),
    db.from('production_stock').select('product_id, updated_at'),
  ]);
  if (products.error) throw products.error;
  if (pool.error) throw pool.error;

  const catalogue = (products.data ?? []) as {
    id: string; name: string; stock_code: string | null; is_active: boolean; is_special: boolean;
    category_id: string | null; category_name: string | null;
  }[];
  const activeById = new Map(catalogue.map((p) => [p.id, p.is_active]));
  const updatedById = new Map(
    ((pool.data ?? []) as { product_id: string; updated_at: string | null }[]).map((p) => [p.product_id, p.updated_at]),
  );

  const listed = new Set(rows.map((r) => r.productId));
  const resting: ProductionStockRow[] = catalogue
    // A Special Order item is its branch's own, never Production's stock.
    .filter((p) => p.is_active && !p.is_special && !listed.has(p.id))
    .map((p) => ({
      productId: p.id,
      stockCode: p.stock_code ?? '—',
      productName: p.name,
      categoryId: p.category_id,
      categoryName: p.category_name,
      previousMonthBalance: 0, previousMonthDemand: 0, opening: 0, preparedToday: 0, totalStock: 0,
      branchDemand: 0, demandFulfilled: 0, soldToday: 0, returnTransferIn: 0, returned: 0,
      adjustment: 0, balance: 0, available: 0,
      status: productionStockStatus(0, 0),
    }));

  return [...rows, ...resting]
    .map((r) => ({
      ...r,
      openingStock: r.previousMonthBalance + r.opening,
      issued: r.demandFulfilled + r.soldToday,
      returnedIn: r.returnTransferIn + r.returned,
      updatedAt: updatedById.get(r.productId) ?? null,
      isActive: activeById.get(r.productId) ?? false,
    }))
    .sort((a, b) => a.productName.localeCompare(b.productName));
}

/**
 * The same nine figures for ONE product — the single-product form of
 * `getProductionStockRows`, for the Support Center's stock reference and the
 * product-detail view. Same definitions, so every screen reads one number.
 */
export async function getProductionStockFigures(
  productId: string,
  date: string = businessDateStr(),
): Promise<ProductionStockFigures> {
  const mine: LedgerCond = { column: 'product_id', op: 'eq', value: productId };
  const monthStart = monthStartOf(date);
  const [carried, prior, history, demand] = await Promise.all([
    ledgerSums({ and: [mine, { column: 'business_date', op: 'lt', value: monthStart }] }),
    date > monthStart
      ? ledgerSums({ and: [mine,
          { column: 'business_date', op: 'gte', value: monthStart },
          { column: 'business_date', op: 'lt', value: date }] })
      : Promise.resolve([] as LedgerSum[]),
    ledgerSumsByType({ and: [mine, { column: 'business_date', op: 'eq', value: date }] }),
    getOutstandingDemandByMonth(monthStart),
  ]);

  const figures: ProductionStockFigures = {
    previousMonthBalance: 0,
    previousMonthDemand: 0,
    opening: 0,
    preparedToday: 0,
    totalStock: 0,
    branchDemand: 0,
    demandFulfilled: 0,
    soldToday: 0,
    returnTransferIn: 0,
    returned: 0,
    adjustment: 0,
    balance: 0,
    available: 0,
  };

  for (const h of carried) {
    figures.previousMonthBalance += h.delta;
  }
  for (const h of prior) {
    figures.opening += h.delta;
  }
  for (const h of history) {
    const delta = h.delta;
    if (h.type === 'prepare') figures.preparedToday += delta;
    else if (h.type === 'transfer_out') figures.demandFulfilled -= delta;
    else if (h.type === 'return_transfer') figures.returnTransferIn += delta;
    else if (h.type === 'return_in') figures.returned += delta;
    else if (h.type === 'sale') figures.soldToday -= delta;
    else if (h.type === 'adjustment') figures.adjustment += delta;
  }
  if (date === businessDateStr()) {
    figures.branchDemand = demand.current.get(productId) ?? 0;
    figures.previousMonthDemand = demand.earlier.get(productId) ?? 0;
  }

  // Same arithmetic as getProductionStockRows.
  foldFigures(figures);
  return figures;
}


/**
 * What the admin may set on the pool. An omitted key is LEFT ALONE.
 *
 * `balance` is the residual, booked as one `adjustment` movement sized to close
 * the gap between what the four movement figures imply and what the shelf actually
 * holds. `opening`, `totalStock` and `branchDemand` are NOT correctable here:
 * opening is a closed day's arithmetic, totalStock is opening + prepared −
 * fulfilled, and
 * branchDemand belongs to the demand queue rather than to this ledger. Correct the
 * figures they are made of.
 */
export interface ProductionStockCorrectionTargets {
  preparedToday?: number;
  /**
   * The FULFILLED figure — `demandFulfilled` on a stock row, i.e. Σ −transfer_out.
   * Named `approvedQty` because that is the key
   * `apply_production_stock_correction` (migration 50) expects in its jsonb
   * targets, and renaming it here would mean renaming it in SQL for no gain.
   */
  approvedQty?: number;
  // No `returned`: a return is Branch Return Stock, not a pool figure, and the
  // RPC's `returned` target would book a `return_in` straight into the pool.
  soldToday?: number;
  balance?: number;
}

export interface ProductionStockCorrectionResult {
  applied: boolean;
  /** The ref_id every movement of this correction carries; null when nothing moved. */
  refId: string | null;
  before: ProductionStockFigures;
  after: ProductionStockFigures;
  movements: { type: ProductionStockMovementType; delta: number }[];
}

/**
 * Thrown when migration 50 has not been applied to the database yet. Migrations are
 * pushed by hand here (the server does not run them at boot), so the alternative is a
 * bare 500 from PostgREST that reads as a bug rather than as a pending deploy step.
 */
export class CorrectionUnavailableError extends Error {
  constructor() {
    super(
      'Production stock corrections are not installed on the database yet. Apply migrations 49 and 50, then try again.',
    );
    this.name = 'CorrectionUnavailableError';
  }
}

/**
 * Apply an admin correction to the central pool (migration 50) — the pool's
 * sibling of `applyStockCorrection`. Targets are ABSOLUTE: the server sizes one
 * compensating movement per figure against the live ledger, inside one
 * transaction, and the append-only history keeps every original row.
 *
 * Unlike the branch version this cannot fail on a negative result: the pool is
 * allowed to go negative (migration 15), and a product already negative has to
 * stay correctable. The resulting day figure comes back in `after` so the caller
 * can say so.
 */
export async function applyProductionStockCorrection(params: {
  productId: string;
  productName: string;
  targets: ProductionStockCorrectionTargets;
  ticketId: string;
  businessDate?: string;
}): Promise<ProductionStockCorrectionResult> {
  const { data, error } = await db.rpc('apply_production_stock_correction', {
    p_product_id: params.productId,
    p_product_name: params.productName,
    p_targets: params.targets,
    p_ticket_id: params.ticketId,
    p_business_date: params.businessDate ?? businessDateStr(),
  });
  if (error) {
    // PGRST202 is PostgREST's "no function matches this name and signature".
    if (error.code === 'PGRST202' || /apply_production_stock_correction/.test(error.message ?? '')) {
      throw new CorrectionUnavailableError();
    }
    throw error;
  }

  const result = (data ?? {}) as {
    applied?: boolean;
    refId?: string | null;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    movements?: { type: ProductionStockMovementType; delta: number | string }[];
  };

  // numeric(14,3) arrives as a string from PostgREST — coerce every figure.
  //
  // The RPC computes `totalStock` its own way (balance + approved + sold) and
  // knows nothing about opening or the demand queue, so the shape is rebuilt here
  // from the figures it DOES report, using the one definition in
  // `ProductionStockFigures`. `opening` comes back from the RPC's `balance` minus
  // what the day itself moved, which is what opening means.
  //
  // `branchDemand` is 0: a correction moves the LEDGER, and an outstanding claim
  // is not in it. The caller re-reads the live row afterwards for
  // a figure that includes it.
  // The RPC knows nothing about opening or the demand queue, so the shape is
  // rebuilt here from the figures it DOES report, using the one definition in
  // `ProductionStockFigures`. `balance` is the ledger's running total, which is
  // exactly what this module means by balance.
  //
  // `branchDemand` is 0: a correction moves the LEDGER, and an outstanding claim
  // is not in it. The caller re-reads the live row afterwards for a figure that
  // includes it — which is also why `available` mirrors `balance` here.
  const figures = (raw: Record<string, unknown> = {}): ProductionStockFigures => {
    const preparedToday = Number(raw['preparedToday'] ?? 0);
    const demandFulfilled = Number(raw['approvedQty'] ?? 0);
    const returned = Number(raw['returned'] ?? 0);
    const soldToday = Number(raw['soldToday'] ?? 0);
    const adjustment = Number(raw['adjustment'] ?? 0);
    const balance = Number(raw['balance'] ?? 0);
    // balance = opening + prepared + returned + adjustment − fulfilled − sold,
    // so opening is that identity rearranged.
    const opening =
      balance - preparedToday - returned - adjustment + demandFulfilled + soldToday;
    // The RPC cannot split the opening by month, so the whole carry sits in
    // `opening` here; the caller re-reads the live, month-split row afterwards.
    return {
      previousMonthBalance: 0,
      previousMonthDemand: 0,
      opening,
      preparedToday,
      totalStock: opening + preparedToday - demandFulfilled,
      branchDemand: 0,
      demandFulfilled,
      soldToday,
      // The RPC does not report transfers from Return Stock separately; any on
      // the day are inside `opening` as rebuilt above.
      returnTransferIn: 0,
      returned,
      adjustment,
      balance,
      available: balance,
    };
  };

  return {
    applied: Boolean(result.applied),
    refId: result.refId ?? null,
    before: figures(result.before),
    after: figures(result.after),
    movements: (result.movements ?? []).map((m) => ({ type: m.type, delta: Number(m.delta) })),
  };
}

/**
 * Book an authorised manual adjustment against the pool (§11).
 *
 * NOT an edit. The caller states a SIGNED quantity and a reason; the RPC appends
 * one `adjustment` movement of that size and moves the running balance by it. No
 * path here assigns a balance, which is the whole point of §38 — a wrong figure is
 * corrected by another movement, never by overwriting the first.
 *
 * The reason is checked twice, here and in SQL. The schema catches a caller that
 * forgot; the RPC catches one that bypassed the schema. An adjustment with no
 * stated cause is indistinguishable from someone typing over an inconvenient
 * number, and the audit trail exists precisely so that cannot happen.
 */
export async function recordProductionAdjustment(params: {
  productId: string;
  productName: string;
  /** SIGNED and non-zero. Positive is ADJUSTMENT_IN, negative ADJUSTMENT_OUT. */
  qty: number;
  adjustmentType: string;
  reason: string;
  remarks?: string | undefined;
  approvedBy?: string | undefined;
  actorId?: string | undefined;
  actorName?: string | undefined;
  businessDate?: string | undefined;
  /** The caller's id for this one save; the same id twice books nothing twice. */
  requestId?: string | undefined;
}): Promise<{ before: number; after: number; delta: number; duplicate: boolean }> {
  // A fresh ref per call. The idempotency key is (ref_id, product_id, type), and
  // reusing one would make a second, genuinely different adjustment a silent
  // no-op — the opposite of what an operator pressing Save twice deliberately
  // wants when the first was a different correction.
  const refId = `adj:${params.requestId ?? randomUUID()}`;

  const { data, error } = await db.rpc('apply_production_stock_adjustment', {
    p_product_id: params.productId,
    p_product_name: params.productName,
    p_delta: params.qty,
    p_reason: params.reason,
    p_ref_id: refId,
    p_business_date: params.businessDate ?? businessDateStr(),
    p_created_by: params.actorId ?? null,
    p_created_by_name: params.actorName ?? null,
    p_remarks: params.remarks ?? null,
    // Everything the popup collected that has no column of its own. Kept as
    // structured metadata rather than glued into the reason text, so the audit
    // trail can be queried by adjustment type later.
    p_metadata: {
      adjustmentType: params.adjustmentType,
      ...(params.approvedBy ? { approvedBy: params.approvedBy } : {}),
    },
  });
  if (error) {
    if (error.code === 'PGRST202' || /apply_production_stock_adjustment/.test(error.message ?? '')) {
      throw new CorrectionUnavailableError();
    }
    throw error;
  }

  const result = (data ?? {}) as { status?: string; error?: string; before?: number; after?: number; delta?: number };
  if (result.status === 'invalid') {
    throw Object.assign(new Error(result.error ?? 'Invalid adjustment'), { status: 400 });
  }
  return {
    before: Number(result.before ?? 0),
    after: Number(result.after ?? 0),
    delta: Number(result.delta ?? params.qty),
    duplicate: result.status === 'duplicate',
  };
}

/** The calendar day before a 'YYYY-MM-DD' business date. */
function previousDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/**
 * Admin → Production Stock → Edit. Sets the day's figures for one product.
 *
 * Reuses the two engines that already exist rather than adding a third:
 *
 *   · Prepared / Approved Demand / Sale go through `applyProductionStockCorrection`,
 *     which sizes each movement against the live ledger under a row lock.
 *   · Adjustment is booked as one signed adjustment. It is NOT sent to the
 *     correction as a target balance: that target is the pool's running total, so
 *     on a past date, or with a sale landing in between, it would book the wrong size.
 *   · Opening is the previous day's closing, so its difference is booked there as
 *     an adjustment, the way Branch Stock Control books an opening edit.
 *
 * Like a branch edit it refuses to leave a negative balance. The pool itself may
 * already be negative, so an edit that brings such a product nearer to zero is let through.
 *
 * Saving the same figures again books nothing, so a retry finishes a save that
 * stopped half way instead of repeating it.
 */
export async function setAdminProductionFigures(params: {
  productId: string;
  productName: string;
  date: string;
  reason: string;
  figures: { openingStock?: number; preparedToday?: number; demandFulfilled?: number; soldToday?: number; adjustment?: number };
  requestId?: string;
  actor: { id: string; name: string };
}): Promise<{ applied: boolean; before: ProductionStockFigures; after: ProductionStockFigures }> {
  const { productId, productName, date, reason, figures, actor } = params;
  const before = await getProductionStockFigures(productId, date);

  const opening = before.previousMonthBalance + before.opening;
  const openingDelta = (figures.openingStock ?? opening) - opening;
  const projected =
    before.balance + openingDelta +
    ((figures.preparedToday ?? before.preparedToday) - before.preparedToday) -
    ((figures.demandFulfilled ?? before.demandFulfilled) - before.demandFulfilled) -
    ((figures.soldToday ?? before.soldToday) - before.soldToday) +
    ((figures.adjustment ?? before.adjustment) - before.adjustment);
  if (projected < 0 && projected < before.balance) throw new NegativeBalanceError(projected);

  const targets: ProductionStockCorrectionTargets = {};
  if (figures.preparedToday !== undefined) targets.preparedToday = figures.preparedToday;
  if (figures.demandFulfilled !== undefined) targets.approvedQty = figures.demandFulfilled;
  if (figures.soldToday !== undefined) targets.soldToday = figures.soldToday;

  let applied = false;
  if (Object.keys(targets).length > 0) {
    const result = await applyProductionStockCorrection({
      productId, productName, targets, ticketId: `admin:${actor.id}`, businessDate: date,
    });
    applied = result.applied;
    if (result.refId) {
      // The correction function has no actor or reason of its own, so the rows it
      // just wrote are labelled here. Only the labels: never a quantity.
      const { error } = await db
        .from('production_stock_history')
        .update({ reason, created_by: actor.id, created_by_name: actor.name })
        .eq('ref_id', result.refId);
      // The stock has already moved. Failing now would report a save that did
      // happen as one that did not.
      if (error) console.error('[production-stock] could not label an admin correction:', error);
    }
  }

  const adjustments = [
    { qty: openingDelta, businessDate: previousDay(date), key: 'opening' },
    { qty: (figures.adjustment ?? before.adjustment) - before.adjustment, businessDate: date, key: 'day' },
  ];
  for (const a of adjustments) {
    if (a.qty === 0) continue;
    const result = await recordProductionAdjustment({
      productId,
      productName,
      qty: a.qty,
      adjustmentType: 'data_correction',
      reason,
      actorId: actor.id,
      actorName: actor.name,
      businessDate: a.businessDate,
      requestId: params.requestId && `${params.requestId}:${a.key}`,
    });
    applied = applied || !result.duplicate;
  }

  return { applied, before, after: await getProductionStockFigures(productId, date) };
}

/**
 * Balance / reserved / available for every product, from the ONE SQL definition
 * (migration 90) that the counter sale and the demand guard also use.
 */
export async function getProductionAvailability(): Promise<
  Map<string, { balance: number; reserved: number; available: number }>
> {
  const { data, error } = await db.rpc('production_stock_availability');
  if (error) throw error;
  const out = new Map<string, { balance: number; reserved: number; available: number }>();
  for (const r of (data ?? []) as { product_id: string; balance: number | string; reserved: number | string; available: number | string }[]) {
    out.set(r.product_id, {
      balance: Number(r.balance ?? 0),
      reserved: Number(r.reserved ?? 0),
      available: Number(r.available ?? 0),
    });
  }
  return out;
}
