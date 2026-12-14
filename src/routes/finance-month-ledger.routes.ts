import { Router } from 'express';
import { authenticate, type AuthRequest } from '../middleware/auth';
import { requireFinance, requireMonthLedgerAdmin } from '../middleware/requireFinance';
import { validate } from '../middleware/validate';
import {
  businessDateStr,
  financeMonthLabel,
  MonthOnlySchema,
  ReopenMonthSchema,
  SetMonthOpeningSchema,
  type FinanceMonthStatementType,
} from '../shared';
import { logFinanceAudit } from '../services/finance-audit.service';
import {
  approveMonthOpening,
  freezeMonth,
  getMonthLedger,
  getMonthStatement,
  listMonthEvents,
  listMonthLedgers,
  monthStatementWorkbook,
  reopenMonth,
  setMonthOpening,
  type MonthActor,
} from '../services/finance-month-ledger.service';

/**
 * Monthly Ledger Management — /api/finance/monthly-ledger.
 *
 * Reads (the month, its RV / PV statements, the Excel export, the closing
 * history): every finance role + Super Admin, via requireFinance('view') —
 * which refuses Branch, Production and Store accounts outright.
 *
 * Writes and the event history: Super Admin + Finance Admin only
 * (requireMonthLedgerAdmin). Each write is one RPC and also lands in the
 * finance Audit Trail.
 */
export const router = Router();
router.use(authenticate);

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function monthParam(req: AuthRequest): string {
  const m = String(req.query['month'] ?? '').trim();
  if (!m) return businessDateStr().slice(0, 7);
  if (!MONTH.test(m)) throw Object.assign(new Error('month must be YYYY-MM'), { status: 400 });
  return m;
}

function typeParam(req: AuthRequest): FinanceMonthStatementType {
  const t = String(req.query['type'] ?? '');
  if (t !== 'income' && t !== 'expense') throw Object.assign(new Error('type must be income or expense'), { status: 400 });
  return t;
}

const actorOf = (req: AuthRequest): MonthActor => ({ uid: req.user!.uid, name: req.user!.email, role: req.user!.role });

// GET /?month=YYYY-MM
router.get('/', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    res.json({ ledger: await getMonthLedger(monthParam(req)) });
  } catch (err) {
    next(err);
  }
});

// GET /history — every month with a record (the Monthly Closing History)
router.get('/history', requireFinance('view'), async (_req: AuthRequest, res, next) => {
  try {
    res.json({ months: await listMonthLedgers() });
  } catch (err) {
    next(err);
  }
});

// GET /entries?month&type=income|expense&sort=asc|desc
router.get('/entries', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const sort = req.query['sort'] === 'desc' ? 'desc' : 'asc';
    res.json({ statement: await getMonthStatement(monthParam(req), typeParam(req), sort) });
  } catch (err) {
    next(err);
  }
});

// GET /entries/export?month&type — .xlsx
router.get('/entries/export', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const { buffer, filename } = await monthStatementWorkbook(monthParam(req), typeParam(req));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

// GET /events?month — the month's audit history (Admin)
router.get('/events', requireMonthLedgerAdmin(), async (req: AuthRequest, res, next) => {
  try {
    res.json({ events: await listMonthEvents(monthParam(req)) });
  } catch (err) {
    next(err);
  }
});

// POST /opening {month, amount, remarks?, reason?, approve}
router.post('/opening', requireMonthLedgerAdmin(), validate(SetMonthOpeningSchema), async (req: AuthRequest, res, next) => {
  try {
    const before = (await getMonthLedger(req.body.month)).record;
    const record = await setMonthOpening(req.body, actorOf(req));
    await logFinanceAudit(req, {
      entity: 'month_closing',
      entityRef: req.body.month,
      action: before?.openingBalance == null ? 'created' : 'updated',
      previousValues: before?.openingBalance == null ? undefined : {
        openingBalance: before.openingBalance, openingStatus: before.openingStatus, remarks: before.openingRemarks,
      },
      newValues: {
        openingBalance: record.openingBalance, openingStatus: record.openingStatus,
        remarks: record.openingRemarks, reason: req.body.reason ?? null,
      },
    });
    res.status(201).json({ record });
  } catch (err) {
    next(err);
  }
});

// POST /opening/approve {month}
router.post('/opening/approve', requireMonthLedgerAdmin(), validate(MonthOnlySchema), async (req: AuthRequest, res, next) => {
  try {
    const record = await approveMonthOpening(req.body.month, actorOf(req));
    await logFinanceAudit(req, {
      entity: 'month_closing', entityRef: req.body.month, action: 'approved',
      newValues: { openingBalance: record.openingBalance, openingStatus: record.openingStatus },
    });
    res.json({ record });
  } catch (err) {
    next(err);
  }
});

// POST /freeze {month}
router.post('/freeze', requireMonthLedgerAdmin(), validate(MonthOnlySchema), async (req: AuthRequest, res, next) => {
  try {
    const record = await freezeMonth(req.body.month, actorOf(req));
    await logFinanceAudit(req, {
      entity: 'month_closing', entityRef: req.body.month, action: 'frozen',
      newValues: {
        month: financeMonthLabel(req.body.month),
        openingBalance: record.openingBalance, totalIncome: record.totalIncome,
        totalExpense: record.totalExpense, closingBalance: record.closingBalance, entryCount: record.entryCount,
      },
    });
    res.json({ record });
  } catch (err) {
    next(err);
  }
});

// POST /reopen {month, reason}
router.post('/reopen', requireMonthLedgerAdmin(), validate(ReopenMonthSchema), async (req: AuthRequest, res, next) => {
  try {
    const record = await reopenMonth(req.body.month, req.body.reason, actorOf(req));
    await logFinanceAudit(req, {
      entity: 'month_closing', entityRef: req.body.month, action: 'reopened',
      previousValues: { status: 'frozen', closingBalance: record.closingBalance },
      newValues: { status: 'open', reason: req.body.reason },
    });
    res.json({ record });
  } catch (err) {
    next(err);
  }
});
