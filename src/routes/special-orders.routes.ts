import { Router } from 'express';
import { dbFor } from '../db';
import { authenticate, type AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/requireRole';
import { validate } from '../middleware/validate';
import { idempotent } from '../middleware/idempotency';
import { requireInsideGeofence } from '../middleware/requireInsideGeofence';
import {
  CreateSpecialOrderSchema,
  PrepareSpecialOrderSchema,
  UpdateSpecialOrderSchema,
  VerifySpecialOrderSchema,
  BRANCH_ROLES,
  isBranchRole,
  businessDateStr,
  businessDaysAgoStr,
  type CreateSpecialOrderInput,
  type UpdateSpecialOrderInput,
  type VerifySpecialOrderInput,
} from '../shared';
import { bindAttachments, listAttachmentsFor } from '../services/attachments.service';
import { notify } from '../services/push.service';
import { resolveTaxRate } from '../services/settings.service';
import { resolveClientBusinessDate } from '../utils/clientBusinessDate';
import { rowToApi } from '../utils/case';

const db = dbFor('special-orders');

/**
 * Special Orders — a branch's one-off, owned by that branch throughout.
 *
 *   POST /                branch raises it                   → pending
 *   PUT  /:id             branch corrects it while pending
 *   PUT  /:id/prepare     Production sends it to be verified → awaiting_verification
 *   PUT  /:id/verify      branch verifies, WITH PHOTO        → approved
 *                                                              + one sale in the
 *                                                              branch's sale record
 *
 * No step writes Admin items, Production Stock or branch stock, and none touches
 * `production_orders`: a Special Order is not a demand. Its products live in
 * `branch_special_products`, numbered per branch.
 *
 * Every state change is an RPC that does its own check-and-set in one
 * transaction; the handlers below authorise, validate and translate.
 */
export const router = Router();

router.use(authenticate);

const PRODUCTION_ROLES = ['super_admin', 'production_user'] as const;

/** Statuses still in somebody's queue — always listed, however old. */
const OPEN_STATUSES = ['pending', 'awaiting_verification', 'verified'] as const;

const ORDER_SELECT = `
  *,
  items:special_order_items(
    id, item_name, qty, prepared_qty, verified_qty, amount, description, line_no,
    branch_product:branch_special_products(
      product_code,
      sold:order_items(sale:orders(id, order_number, business_date, payment_method))
    )
  )
`;

const ITEMS_ORDER = { referencedTable: 'special_order_items', ascending: true } as const;

/**
 * Hang both kinds of photo off a page of orders — two queries for the page, not
 * two per order. The request photo belongs to the ITEM; the verification photo
 * belongs to the ORDER, under a different entity. They are read separately and
 * returned under separate keys.
 *
 * `withSales` is false for Production: the sale is the branch's record.
 */
async function toApi(rows: Record<string, unknown>[], withSales: boolean): Promise<Record<string, unknown>[]> {
  const orders = rowToApi<Record<string, unknown>[]>(rows);
  const itemIds = orders.flatMap((o) => ((o['items'] ?? []) as { id: string }[]).map((i) => i.id));

  const [requestPhotos, verificationPhotos] = await Promise.all([
    itemIds.length > 0 ? listAttachmentsFor('production_order_special_item', itemIds) : Promise.resolve(new Map()),
    orders.length > 0
      ? listAttachmentsFor('special_order_verification', orders.map((o) => String(o['id'])))
      : Promise.resolve(new Map()),
  ]);

  type Sale = { id: string; orderNumber: string };
  return orders.map(({ businessDate, stockAddedAt: _stockAddedAt, ...o }) => {
    const sales = new Map<string, Sale>();
    // numeric columns arrive from PostgREST as strings — coerce once, here.
    const qtyOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    const items = ((o['items'] ?? []) as Record<string, unknown>[]).map(({ branchProduct, ...i }) => {
      const product = branchProduct as { productCode: string; sold: { sale: Sale }[] } | null;
      for (const { sale } of product?.sold ?? []) sales.set(sale.id, sale);
      return {
        ...i,
        productCode: product?.productCode ?? '',
        qty: Number(i['qty'] ?? 0),
        preparedQty: qtyOrNull(i['preparedQty']),
        verifiedQty: qtyOrNull(i['verifiedQty']),
        amount: Number(i['amount'] ?? 0),
        requestPhotos: requestPhotos.get(String(i['id'])) ?? [],
      };
    });
    return {
      ...o,
      date: businessDate,
      items,
      totalAmount: items.reduce((sum, i) => sum + i.amount, 0),
      verificationPhotos: verificationPhotos.get(String(o['id'])) ?? [],
      sales: withSales ? [...sales.values()] : [],
    };
  });
}

/** 404/409 for an RPC that refused because of where the order is in its life. */
function statusProblem(result: { status: string; current?: string }, wanted: string): { code: number; error: string } {
  if (result.status === 'not_found') return { code: 404, error: 'Special Order not found' };
  return { code: 409, error: `This Special Order is ${String(result.current).replace(/_/g, ' ')} — it must be ${wanted} first` };
}

// POST /api/special-orders — the branch raises a Special Order.
//
// `idempotent` makes this safe to retry: the mobile app queues it offline and
// re-sends under one Idempotency-Key until it lands, and a repeat replays the
// first response instead of raising a second order.
router.post('/', requireRole(...BRANCH_ROLES), idempotent('special_order.create'), validate(CreateSpecialOrderSchema), async (req: AuthRequest, res, next) => {
  try {
    // The branch is the token's, never the body's.
    const branchId = req.user!.branchId;
    if (!branchId) { res.status(400).json({ error: 'No branch assigned to this account' }); return; }

    const { items, requiredDate, businessDate: claimedDate } = req.body as CreateSpecialOrderInput;

    // Every request photo is checked BEFORE the order is written. Binding
    // enforces the same three predicates (staged, this user's, this entity), but
    // it runs after the order exists — and a failure there would leave an order
    // saved while the caller is told it failed, which a retry then duplicates.
    const photoIds = [...new Set(items.flatMap((i) => i.attachmentIds ?? []))];
    if (photoIds.length > 0) {
      const { data: staged, error: stagedErr } = await db
        .from('attachments')
        .select('id')
        .in('id', photoIds)
        .eq('entity', 'production_order_special_item')
        .eq('uploaded_by', req.user!.uid)
        .is('entity_id', null);
      if (stagedErr) throw stagedErr;
      if ((staged ?? []).length !== photoIds.length) {
        res.status(409).json({ error: 'One of the attached photos is no longer available. Retake it and submit again.' });
        return;
      }
    }

    const businessDate = await resolveClientBusinessDate(claimedDate, req.user!.role, new Date());

    // Order + items + a Product ID each, in one transaction. `amount` is sent
    // exactly as entered and stored on the item; nothing reads a price list.
    const { data, error } = await db.rpc('create_special_order', {
      p_branch_id: branchId,
      p_branch_name: req.user!.branchName || '',
      p_business_date: businessDate,
      p_created_by: req.user!.uid,
      p_created_by_name: req.user!.email,
      p_items: items.map((i) => ({ name: i.name, qty: i.qty, amount: i.amount, description: i.description ?? '' })),
      p_required_date: requiredDate ?? null,
    });
    if (error) throw error;

    const result = data as
      | { status: 'ok'; id: string; orderNumber: string; items: { id: string; lineNo: number }[] }
      | { status: 'invalid'; error: string };
    if (result.status === 'invalid') { res.status(400).json({ error: result.error }); return; }

    // Each row's photo is bound to ITS item, matched by line number rather than
    // by array position.
    const itemIdByLine = new Map(result.items.map((i) => [i.lineNo, i.id]));
    for (const [idx, item] of items.entries()) {
      const itemId = itemIdByLine.get(idx + 1);
      if (!itemId || (item.attachmentIds ?? []).length === 0) continue;
      await bindAttachments({
        entity: 'production_order_special_item',
        entityId: itemId,
        attachmentIds: item.attachmentIds,
        actor: { uid: req.user!.uid },
      });
    }

    // branchId null for the reason production-orders.routes.ts gives: production
    // users carry no branch claim, and a branch-stamped role broadcast would be
    // filtered out for every one of them.
    await notify({
      type: 'production_demand',
      title: `SPECIAL ORDER ${result.orderNumber}`,
      message:
        `${req.user!.branchName || 'A branch'} sent a Special Order — ` +
        items.map((i) => `${i.name} × ${i.qty}`).join(', '),
      targetRole: 'production_user',
      branchId: null,
      relatedId: result.id,
    });

    res.status(201).json({ id: result.id, orderNumber: result.orderNumber });
  } catch (err) {
    next(err);
  }
});

// PUT /api/special-orders/:id — the branch corrects its own order, until
// Production has acted on it.
router.put('/:id', requireRole(...BRANCH_ROLES), validate(UpdateSpecialOrderSchema), async (req: AuthRequest, res, next) => {
  try {
    const { items, requiredDate } = req.body as UpdateSpecialOrderInput;
    const { data, error } = await db.rpc('update_special_order', {
      p_order_id: req.params['id']!,
      p_branch_id: req.user!.branchId,
      p_by: req.user!.uid,
      p_by_name: req.user!.email,
      p_items: items,
      p_required_date: requiredDate ?? null,
    });
    if (error) throw error;

    const result = data as { status: string; current?: string; error?: string };
    if (result.status === 'invalid') { res.status(400).json({ error: result.error }); return; }
    if (result.status === 'forbidden') { res.status(403).json({ error: 'This Special Order belongs to a different branch' }); return; }
    if (result.status === 'invalid_status') {
      res.status(409).json({ error: 'Production has already sent this Special Order to be verified, so it can no longer be changed' });
      return;
    }
    if (result.status !== 'ok') { res.status(404).json({ error: 'Special Order not found' }); return; }
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

/** Finished orders returned by one `?history=1` read, newest first. */
const HISTORY_LIMIT = 300;

// GET /api/special-orders — everything still open, plus the last 7 business
// days of finished ones; `?history=1` is every finished one instead. A branch
// role sees ONLY its own branch; that scope is the token's branch and cannot be
// widened by a query parameter.
router.get('/', requireRole(...BRANCH_ROLES, ...PRODUCTION_ROLES), async (req: AuthRequest, res, next) => {
  try {
    let query = db
      .from('special_orders')
      .select(ORDER_SELECT)
      .order('submitted_at', { ascending: false })
      .order('line_no', ITEMS_ORDER);
    query = req.query['history'] === '1'
      ? query.eq('status', 'approved').limit(HISTORY_LIMIT)
      : query.or(`status.in.(${OPEN_STATUSES.join(',')}),business_date.gte.${businessDaysAgoStr(6)}`);

    if (isBranchRole(req.user!.role)) {
      if (!req.user!.branchId) { res.json({ orders: [], total: 0 }); return; }
      query = query.eq('branch_id', req.user!.branchId);
    } else if (typeof req.query['branchId'] === 'string' && req.query['branchId']) {
      query = query.eq('branch_id', req.query['branchId']);
    }

    const { data, error } = await query;
    if (error) throw error;

    const orders = await toApi((data ?? []) as Record<string, unknown>[], req.user!.role !== 'production_user');
    res.json({ orders, total: orders.length });
  } catch (err) {
    next(err);
  }
});

// PUT /api/special-orders/:id/prepare — Production sends the demand to its
// branch to verify, with how many it made. No stock moves.
//
// The body is optional: with none, every item is prepared in full. A prepared
// quantity is stored beside the requested one, never over it.
router.put('/:id/prepare', requireRole(...PRODUCTION_ROLES), validate(PrepareSpecialOrderSchema), async (req: AuthRequest, res, next) => {
  try {
    const id = req.params['id']!;
    const { items = [] } = req.body as { items?: { itemId: string; preparedQty: number }[] };
    const { data, error } = await db.rpc('prepare_special_order', {
      p_order_id: id,
      p_by: req.user!.uid,
      p_by_name: req.user!.email,
      p_items: items,
      p_business_date: businessDateStr(),
    });
    if (error) throw error;

    const result = data as { status: string; current?: string; error?: string; branchId?: string; orderNumber?: string };
    if (result.status === 'invalid') { res.status(400).json({ error: result.error }); return; }
    if (result.status !== 'ok') {
      const p = statusProblem(result, 'waiting for preparation');
      res.status(p.code).json({ error: p.error });
      return;
    }

    await notify({
      type: 'production_reviewed',
      title: `Special Order ${result.orderNumber} — Please Verify`,
      message: 'Production has sent your Special Order for verification. Check what you received, add a photo and the payment method — it is saved in your Sale Records when you verify.',
      targetRole: 'branch_manager',
      branchId: result.branchId!,
      relatedId: id,
    });

    res.json({ success: true, status: 'awaiting_verification' });
  } catch (err) {
    next(err);
  }
});

// PUT /api/special-orders/:id/verify — the branch confirms what it received,
// with its photo and how it was paid. Scoped to the owning branch. This writes
// the sale to the branch's sale record, so it follows the till's rules: inside
// the branch area, and on a business day that is still open.
//
// Safe to repeat. `idempotent` replays the first answer to a re-send under the
// same key, and without a key a repeat — a second tap on a slow connection — is
// answered as the success it already was. The database allows one sale per
// Special Order either way.
router.put('/:id/verify', requireRole(...BRANCH_ROLES), idempotent('special_order.verify'), validate(VerifySpecialOrderSchema), requireInsideGeofence('special_order.verify'), async (req: AuthRequest, res, next) => {
  try {
    const id = req.params['id']!;
    const { attachmentIds, items = [], paymentMethod } = req.body as VerifySpecialOrderInput;

    // Checked before the photo is bound, so a photo can never be attached to
    // another branch's order or to one that is not waiting for it. The RPC
    // re-checks all of this under a row lock; this read is what keeps a refused
    // request from leaving a bound photo behind.
    const { data: order, error: orderErr } = await db
      .from('special_orders')
      .select('id, branch_id, status')
      .eq('id', id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) { res.status(404).json({ error: 'Special Order not found' }); return; }
    if (!req.user!.branchId || order.branch_id !== req.user!.branchId) {
      res.status(403).json({ error: 'This Special Order belongs to a different branch' });
      return;
    }
    // Already done — by an earlier tap or an earlier attempt of this request.
    if (order.status === 'approved') {
      res.json({ success: true, status: 'approved', alreadyVerified: true });
      return;
    }
    if (order.status !== 'awaiting_verification') {
      const p = statusProblem({ status: 'invalid_status', current: order.status as string }, 'sent for verification by Production');
      res.status(p.code).json({ error: p.error });
      return;
    }

    const [businessDate, taxRate] = await Promise.all([
      resolveClientBusinessDate(undefined, req.user!.role),
      resolveTaxRate(),
    ]);

    // A retry after a half-finished attempt arrives with photos this order
    // already holds. Bind only the ones it does not, so the retry completes
    // instead of failing on its own earlier success.
    const { data: already, error: alreadyErr } = await db
      .from('attachments')
      .select('id')
      .in('id', attachmentIds)
      .eq('entity', 'special_order_verification')
      .eq('entity_id', id);
    if (alreadyErr) throw alreadyErr;
    const bound = new Set((already ?? []).map((a) => a.id as string));

    await bindAttachments({
      entity: 'special_order_verification',
      entityId: id,
      attachmentIds: attachmentIds.filter((a) => !bound.has(a)),
      actor: { uid: req.user!.uid },
    });

    const { data, error } = await db.rpc('verify_special_order', {
      p_order_id: id,
      p_branch_id: req.user!.branchId,
      p_by: req.user!.uid,
      p_by_name: req.user!.email,
      p_payment_method: paymentMethod,
      p_items: items,
      p_business_date: businessDate,
      p_tax_rate: taxRate,
    });
    if (error) throw error;

    const result = data as {
      status: string;
      current?: string;
      error?: string;
      orderNumber?: string;
      saleId?: string | null;
      saleNumber?: string | null;
      saleTotal?: number | string | null;
      items?: { itemName: string; requestedQty: number | string; preparedQty: number | string; verifiedQty: number | string }[];
    };
    if (result.status === 'already_verified') {
      res.json({ success: true, status: 'approved', alreadyVerified: true });
      return;
    }
    if (result.status === 'invalid') { res.status(400).json({ error: result.error }); return; }
    if (result.status === 'forbidden') {
      res.status(403).json({ error: 'This Special Order belongs to a different branch' });
      return;
    }
    if (result.status === 'photo_required') {
      res.status(400).json({ error: 'A verification photo is required' });
      return;
    }
    if (result.status !== 'ok') {
      const p = statusProblem(result, 'sent for verification by Production');
      res.status(p.code).json({ error: p.error });
      return;
    }

    const received = (result.items ?? []).map((m) => ({
      itemName: m.itemName,
      requestedQty: Number(m.requestedQty),
      preparedQty: Number(m.preparedQty),
      verifiedQty: Number(m.verifiedQty),
    }));

    await notify({
      type: 'production_order_verified',
      title: `Special Order ${result.orderNumber} Verified`,
      message:
        `${req.user!.branchName || 'A branch'} verified its Special Order with a photo — ` +
        received.map((m) => `${m.itemName}: received ${m.verifiedQty} of ${m.preparedQty} prepared`).join(' · '),
      targetRole: 'production_user',
      branchId: null,
      relatedId: id,
    });

    res.json({
      success: true,
      status: 'approved',
      items: received,
      sale: result.saleId ? { id: result.saleId, orderNumber: result.saleNumber, grandTotal: Number(result.saleTotal) } : null,
    });
  } catch (err) {
    next(err);
  }
});
