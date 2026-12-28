import { Router } from 'express';
import { randomUUID } from 'crypto';
import { dbFor } from '../db';
import { authenticate, type AuthRequest } from '../middleware/auth';
import { requireRole } from '../middleware/requireRole';
import { validate } from '../middleware/validate';
import {
  PrepareProductionSchema,
  CreateProductionAdjustmentSchema,
  AdminProductionStockSaveSchema,
  ProductionMovementQuerySchema,
  businessDateStr,
  type AdminProductionStockSaveInput,
  type ProductionAdjustmentType,
} from '../shared';
import {
  prepareProducts,
  getProductionStockRows,
  getAdminProductionStockRows,
  setAdminProductionFigures,
  getProductionStockFigures,
  getProductionAvailability,
  recordProductionAdjustment,
  CorrectionUnavailableError,
} from '../services/production-stock.service';
import { NegativeBalanceError } from '../services/stock.service';
import { getStockLedger, getProductDayLedger } from '../services/production-ledger.service';
import { notify } from '../services/push.service';

const db = dbFor('production-stock');

export const router = Router();

router.use(authenticate, requireRole('super_admin', 'production_user'));

const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });

/**
 * The business day a write is booked on. Production always books today; only a
 * Super Admin may name an earlier day, and nobody a later one.
 */
function writeDate(req: AuthRequest, date: string | undefined): string {
  const today = businessDateStr();
  if (!date || date === today) return today;
  if (req.user!.role !== 'super_admin') throw refuse(403, 'Only an admin can change stock on an earlier day.');
  if (date > today) throw refuse(400, 'The business date cannot be in the future.');
  return date;
}

/**
 * Tell Production an admin changed its stock, as Branch Stock Control tells the
 * branch. Best-effort: the movement is already booked.
 */
async function notifyProductionOfStockChange(req: AuthRequest, message: string): Promise<void> {
  if (req.user!.role !== 'super_admin') return;
  try {
    await notify({
      type: 'support_resolved',
      title: 'Production Stock Updated by Admin',
      message,
      targetRole: 'production_user',
      relatedId: null,
    });
  } catch (err) {
    console.error('[production-stock] admin change notification failed:', err);
  }
}

// GET /api/production-stock/admin?date= — every active product, for the admin page
router.get('/admin', requireRole('super_admin'), async (req: AuthRequest, res, next) => {
  try {
    const date = typeof req.query['date'] === 'string' && req.query['date'] ? String(req.query['date']) : businessDateStr();
    res.json({ rows: await getAdminProductionStockRows(date), date });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/production-stock/admin — save edited figures for one or many products.
// Rows are saved one by one, as on PATCH /api/stock/admin: a refused row is named
// in `failed` while the ones that went through stay booked.
router.patch('/admin', requireRole('super_admin'), validate(AdminProductionStockSaveSchema), async (req: AuthRequest, res, next) => {
  try {
    const { date, reason, requestId, rows } = req.body as AdminProductionStockSaveInput;
    const businessDate = writeDate(req, date);

    const productIds = rows.map((r) => r.productId);
    const { data: products, error } = await db.from('products').select('id, name').in('id', productIds);
    if (error) throw error;
    const nameById = new Map((products ?? []).map((p) => [p.id as string, p.name as string]));
    const missing = productIds.filter((id) => !nameById.has(id));
    if (missing.length) { res.status(400).json({ error: 'Product not found', details: missing }); return; }

    const saved: ({ productId: string; productName: string } & Awaited<ReturnType<typeof setAdminProductionFigures>>)[] = [];
    const failed: { productId: string; productName: string; error: string }[] = [];
    for (const { productId, ...figures } of rows) {
      const productName = nameById.get(productId)!;
      try {
        const result = await setAdminProductionFigures({
          productId,
          productName,
          date: businessDate,
          reason,
          figures,
          ...(requestId ? { requestId } : {}),
          actor: { id: req.user!.uid, name: req.user!.email },
        });
        saved.push({ productId, productName, ...result });
      } catch (err) {
        if (!(err instanceof NegativeBalanceError)) throw err;
        failed.push({ productId, productName, error: err.message });
      }
    }
    if (saved.length === 0) {
      res.status(409).json({ error: `${failed[0]!.productName}: ${failed[0]!.error}`, saved, failed });
      return;
    }

    const changed = saved.filter((s) => s.applied);
    if (changed.length > 0) {
      const detail = changed.length === 1
        ? `${changed[0]!.productName}: balance ${changed[0]!.before.balance} → ${changed[0]!.after.balance}`
        : `${changed.length} products`;
      await notifyProductionOfStockChange(req, `${businessDate} — ${detail} · ${reason}`);
    }
    res.json({ date: businessDate, saved, failed, changedCount: changed.length });
  } catch (err) {
    if (err instanceof CorrectionUnavailableError) {
      res.status(503).json({ error: err.message });
      return;
    }
    next(err);
  }
});

// GET /api/production-stock?date=YYYY-MM-DD — production pool table (defaults to today)
router.get('/', async (req: AuthRequest, res, next) => {
  try {
    const date = typeof req.query['date'] === 'string' && req.query['date'] ? String(req.query['date']) : businessDateStr();
    const rows = await getProductionStockRows(date);
    res.json({ rows, date });
  } catch (err) {
    next(err);
  }
});

// POST /api/production-stock/prepare — record "Today's Prepared Products"
router.post('/prepare', validate(PrepareProductionSchema), async (req: AuthRequest, res, next) => {
  try {
    const { items, date, remarks, requestId } = req.body as {
      items: { productId: string; qty: number }[];
      date?: string;
      remarks?: string;
      requestId?: string;
    };
    const businessDate = writeDate(req, date);

    // Resolve product names server-side (names/prices are Admin-owned). One query
    // rather than N point reads.
    const productIds = [...new Set(items.map((i) => i.productId))];
    const { data: products, error: prodErr } = await db
      .from('products')
      .select('id, name')
      .in('id', productIds);
    if (prodErr) throw prodErr;

    const nameById = new Map((products ?? []).map((p) => [p.id as string, p.name as string]));
    const resolved = items.map((i) => {
      const name = nameById.get(i.productId);
      if (!name) throw Object.assign(new Error(`Product ${i.productId} not found`), { status: 400 });
      return { productId: i.productId, productName: name, qty: i.qty };
    });

    // A fresh id per submission keeps each prep batch idempotent yet additive
    // (the ref_id half of the production_stock_history idempotency key).
    const refId = requestId ?? randomUUID();
    await prepareProducts(
      refId,
      resolved,
      { id: req.user!.uid, name: req.user!.email },
      { businessDate, reason: remarks || null },
    );
    await notifyProductionOfStockChange(
      req,
      [`${businessDate} — ${resolved.map((i) => `${i.productName}: +${i.qty} prepared`).join(', ')}`, remarks]
        .filter(Boolean)
        .join(' · '),
    );

    res.status(201).json({ id: refId, count: resolved.length });
  } catch (err) {
    next(err);
  }
});

// GET /api/production-stock/movements — the Stock Ledger (§13).
//
// Every filter and the free-text search are applied server-side; see
// production-ledger.service.ts for why the page must never filter a full
// download. Paged, newest first.
router.get('/movements', async (req: AuthRequest, res, next) => {
  try {
    const q = ProductionMovementQuerySchema.parse(req.query);
    res.json(await getStockLedger(q));
  } catch (err) {
    next(err);
  }
});

// GET /api/production-stock/movements/:productId — one product, one day, as §14
// draws it: OPENING, the day's movements, any outstanding reservation, CLOSING.
router.get('/movements/:productId', async (req: AuthRequest, res, next) => {
  try {
    const productId = req.params['productId']!;
    const date = typeof req.query['date'] === 'string' && req.query['date']
      ? String(req.query['date'])
      : businessDateStr();
    const [figures, movements] = await Promise.all([
      getProductionStockFigures(productId, date),
      getProductDayLedger(productId, date),
    ]);
    res.json({ productId, date, figures, movements });
  } catch (err) {
    next(err);
  }
});

// GET /api/production-stock/availability — balance / reserved / available per
// product, from the one SQL definition the counter sale and demand guard share.
router.get('/availability', async (_req: AuthRequest, res, next) => {
  try {
    const map = await getProductionAvailability();
    res.json({
      rows: [...map.entries()].map(([productId, v]) => ({ productId, ...v })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/production-stock/adjustment — an authorised manual correction (§11).
//
// Books ONE signed movement with a mandatory reason. It does not, and cannot, set
// a balance: §38's rule is that stock is never a collection of editable numbers,
// so a wrong figure is answered with another movement and the original stays in
// the audit trail.
router.post('/adjustment', validate(CreateProductionAdjustmentSchema), async (req: AuthRequest, res, next) => {
  try {
    const body = req.body as {
      productId: string;
      adjustmentType: ProductionAdjustmentType;
      qty: number;
      reason: string;
      remarks?: string;
      approvedBy?: string;
      date?: string;
      requestId?: string;
    };
    const businessDate = writeDate(req, body.date);

    // The name is resolved here, not taken from the client — the ledger keeps a
    // name snapshot and it should read as the name at the time of the adjustment.
    const { data: product, error: prodErr } = await db
      .from('products')
      .select('id, name')
      .eq('id', body.productId)
      .maybeSingle();
    if (prodErr) throw prodErr;
    if (!product) { res.status(404).json({ error: 'Product not found' }); return; }

    const result = await recordProductionAdjustment({
      productId: body.productId,
      productName: product.name as string,
      qty: body.qty,
      adjustmentType: body.adjustmentType,
      reason: body.reason,
      remarks: body.remarks,
      approvedBy: body.approvedBy,
      actorId: req.user!.uid,
      actorName: req.user!.email,
      businessDate,
      requestId: body.requestId,
    });
    if (!result.duplicate) {
      await notifyProductionOfStockChange(
        req,
        `${businessDate} — ${product.name as string}: ${body.qty > 0 ? '+' : ''}${body.qty} adjustment · ${body.reason}`,
      );
    }

    res.status(201).json(result);
  } catch (err) {
    if (err instanceof CorrectionUnavailableError) {
      res.status(503).json({ error: err.message });
      return;
    }
    next(err);
  }
});
