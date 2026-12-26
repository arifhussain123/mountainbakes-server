import { Router } from 'express';
import { authenticate, type AuthRequest } from '../middleware/auth';
import { requireFinance, requireMonthLedgerAdmin } from '../middleware/requireFinance';
import { validate } from '../middleware/validate';
import {
  AdjustLedgerEntrySchema,
  DeleteLedgerEntrySchema,
  DeletePendingBranchIncomeSchema,
  EditLedgerEntrySchema,
  businessDateStr,
  CloseFinanceDaySchema,
  CreateLedgerHeadSchema,
  UpdateFinanceSettingsSchema,
  UpdateLedgerHeadSchema,
  FINANCE_DASHBOARD_METRICS,
  type FinanceAccount,
  type FinanceDashboardMetric,
  type LedgerEntryStatus,
  type LedgerHeadType,
  type LedgerQuery,
  type LedgerSourceType,
} from '../shared';
import {
  adjustEntry,
  closeFinanceDay,
  createLedgerHead,
  deleteLedgerEntry,
  editLedgerEntry,
  getDayClosing,
  getFinanceDashboard,
  getLedgerEntry,
  getLedgerSummary,
  listDayClosings,
  listLedgerHeads,
  listPendingApprovals,
  deletePendingBranchIncome,
  queryLedger,
  updateLedgerHead,
} from '../services/finance-ledger.service';
import { getFinanceSettings, updateFinanceSettings } from '../services/finance-settings.service';
import {
  getFinanceDashboardRecords,
  getFinanceMonthlyDashboard,
  monthBounds,
} from '../services/finance-monthly-dashboard.service';
import { auditSnapshot, listFinanceAudit, logFinanceAudit, type FinanceAuditQuery } from '../services/finance-audit.service';

/**
 * /api/finance — the ledger, its chart of accounts, the daily closing, settings
 * and the audit trail.
 *
 * Every route below is gated twice: `authenticate` verifies the access token and
 * fails closed on an unrecognised role, then `requireFinance(permission)` decides
 * whether THAT role may do THIS. Branch and production users never get past the
 * second gate, on any endpoint, including the read-only ones.
 *
 * The audit trail is written by the ROUTE rather than the service, deliberately:
 * only the route has the request, and the request is where the IP and the device
 * come from. A service-level trail would have to be handed a fake one.
 */

export const router = Router();

router.use(authenticate);

/** The signed-in user as the services and the trail want them. */
function actorOf(req: AuthRequest): { uid: string; name: string } {
  return { uid: req.user!.uid, name: req.user!.email };
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

router.get('/dashboard', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    // `date` is the pre-range param, kept as a fallback for `from`/`to` so an
    // old cached URL/tab still resolves to the same single-day view it always did.
    const legacyDate = typeof req.query['date'] === 'string' ? req.query['date'] : undefined;
    const from = typeof req.query['from'] === 'string' ? req.query['from'] : legacyDate;
    const to = typeof req.query['to'] === 'string' ? req.query['to'] : legacyDate;
    const branchId = typeof req.query['branchId'] === 'string' && req.query['branchId'] ? req.query['branchId'] : null;
    res.json(await getFinanceDashboard({ from, to, branchId }));
  } catch (err) {
    next(err);
  }
});

// The documents behind the dashboard's "pending approval" figure, as rows.
router.get('/pending-approvals', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    // Optional ?from=&to= (YYYY-MM-DD): only what is waiting on those dates.
    const date = (k: string) => {
      const v = typeof req.query[k] === 'string' ? String(req.query[k]) : '';
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Object.assign(new Error(`${k} must be YYYY-MM-DD`), { status: 400 });
      return v || undefined;
    };
    // ?all=1 — every kind, branch income approvals included, whatever the date (Pending Approvals).
    res.json({ items: await listPendingApprovals({ from: date('from'), to: date('to') }, { everyKind: req.query['all'] === '1' }) });
  } catch (err) {
    next(err);
  }
});

// POST /pending-approvals/branch-income/delete {ids, reason} — soft-delete
// branch income approvals still waiting (no screen decides them any more).
// Super Admin + Finance Admin; each one is stamped, never destroyed, and the
// Audit Trail records it.
router.post(
  '/pending-approvals/branch-income/delete',
  requireMonthLedgerAdmin(),
  validate(DeletePendingBranchIncomeSchema),
  async (req: AuthRequest, res, next) => {
    try {
      const { ids, reason } = req.body as { ids: string[]; reason: string };
      const result = await deletePendingBranchIncome(ids, reason.trim(), actorOf(req));
      for (const ref of result.deleted) {
        await logFinanceAudit(req, { entity: 'income_approval', entityRef: ref, action: 'deleted', newValues: { reason: reason.trim() } });
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  },
);

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const queryStr = (req: AuthRequest, key: string): string | undefined => {
  const v = req.query[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

/**
 * GET /api/finance/dashboard/monthly?month=YYYY-MM&from&to&branchId
 *
 * Production income (demand, company share, return, discount) against ledger
 * receipts and company expense, per branch per business month. `month`
 * defaults to the current business month (02:00 Karachi rollover); `from`/`to`
 * narrow it to a date range inside that month.
 */
router.get('/dashboard/monthly', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const month = queryStr(req, 'month') ?? businessDateStr().slice(0, 7);
    const from = queryStr(req, 'from');
    const to = queryStr(req, 'to');
    const branchId = queryStr(req, 'branchId') ?? null;
    if (!MONTH_RE.test(month)) {
      res.status(400).json({ error: 'month must be YYYY-MM' });
      return;
    }
    const { first, last } = monthBounds(month);
    for (const d of [from, to]) {
      if (d !== undefined && (!DATE_RE.test(d) || d < first || d > last)) {
        res.status(400).json({ error: 'from/to must be dates inside the selected month' });
        return;
      }
    }
    if (from && to && from > to) {
      res.status(400).json({ error: 'from must not be after to' });
      return;
    }
    if (branchId && !UUID_RE.test(branchId)) {
      res.status(400).json({ error: 'Unknown branch' });
      return;
    }
    res.json(await getFinanceMonthlyDashboard({ month, from, to, branchId }));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/finance/dashboard/records?metric&from&to&branchId|noBranch&ledgerHeadId&search&page&pageSize
 *
 * The source records behind one dashboard figure, paged server-side. The
 * response's `amount` is the sum of every matching record, so it always equals
 * the figure that was clicked.
 */
router.get('/dashboard/records', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const metric = queryStr(req, 'metric');
    const from = queryStr(req, 'from');
    const to = queryStr(req, 'to');
    const branchId = queryStr(req, 'branchId') ?? null;
    const ledgerHeadId = queryStr(req, 'ledgerHeadId') ?? null;
    if (!metric || !(FINANCE_DASHBOARD_METRICS as readonly string[]).includes(metric)) {
      res.status(400).json({ error: 'Unknown metric' });
      return;
    }
    if (!from || !to || !DATE_RE.test(from) || !DATE_RE.test(to) || from > to) {
      res.status(400).json({ error: 'from and to are required dates' });
      return;
    }
    if ((branchId && !UUID_RE.test(branchId)) || (ledgerHeadId && !UUID_RE.test(ledgerHeadId))) {
      res.status(400).json({ error: 'Unknown branch or ledger head' });
      return;
    }
    const page = Math.max(1, Math.floor(Number(queryStr(req, 'page') ?? 1)) || 1);
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(queryStr(req, 'pageSize') ?? 25)) || 25));
    res.json(
      await getFinanceDashboardRecords({
        metric: metric as FinanceDashboardMetric,
        from,
        to,
        branchId,
        noBranch: queryStr(req, 'noBranch') === 'true',
        ledgerHeadId,
        search: queryStr(req, 'search')?.slice(0, 100) ?? null,
        page,
        pageSize,
      }),
    );
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/**
 * GET /api/finance/ledger — the cash book.
 *
 * Defaults to the current business date rather than "everything": an unfiltered
 * ledger is both slow and useless, and the Daily Ledger page always arrives with
 * a date in hand.
 */
router.get('/ledger', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const today = businessDateStr();

    const query: LedgerQuery = {
      from: q['from'] ?? today,
      to: q['to'] ?? q['from'] ?? today,
      branchId: q['branchId'] || undefined,
      ledgerHeadId: q['ledgerHeadId'] || undefined,
      type: (q['type'] as LedgerHeadType) || undefined,
      account: (q['account'] as FinanceAccount) || undefined,
      status: (q['status'] as LedgerEntryStatus) || undefined,
      sourceType: (q['sourceType'] as LedgerSourceType) || undefined,
      voucherNo: q['voucherNo'] || undefined,
      search: q['search'] || undefined,
      minAmount: q['minAmount'] ? Number(q['minAmount']) : undefined,
      maxAmount: q['maxAmount'] ? Number(q['maxAmount']) : undefined,
      limit: q['limit'] ? Number(q['limit']) : undefined,
      offset: q['offset'] ? Number(q['offset']) : undefined,
    };

    res.json(await queryLedger(query));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/finance/ledger/summary — the Daily Ledger's top summary cards.
 *
 * Must come before `/ledger/:id` so Express doesn't match "summary" as an id.
 * Month-to-date as of `date` (defaults to today, same as `/ledger`), scoped
 * by the same optional `branchId` the ledger table itself filters by.
 */
router.get('/ledger/summary', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const to = q['date'] || q['to'] || businessDateStr();
    const branchId = q['branchId'] || undefined;

    res.json(await getLedgerSummary({ to, branchId }));
  } catch (err) {
    next(err);
  }
});

router.get('/ledger/:id', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const entry = await getLedgerEntry(String(req.params['id']));
    if (!entry) {
      res.status(404).json({ error: 'Ledger entry not found' });
      return;
    }
    res.json({ entry });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/finance/ledger/:id/adjust — reverse, or reverse and re-post.
 *
 * The ONLY route in this module that touches a posted figure, and it does not
 * edit one: it posts new entries that cancel and (optionally) replace the
 * original, leaving both in the book. `adjust` is a Finance Admin permission
 * because it is the one action that can move money without a source document
 * behind it.
 */
router.post(
  '/ledger/:id/adjust',
  requireFinance('adjust'),
  validate(AdjustLedgerEntrySchema),
  async (req: AuthRequest, res, next) => {
    try {
      const id = String(req.params['id']);
      const before = await getLedgerEntry(id);
      if (!before) {
        res.status(404).json({ error: 'Ledger entry not found' });
        return;
      }

      const entries = await adjustEntry(id, req.body, actorOf(req));

      await logFinanceAudit(req, {
        entity: 'ledger_entry',
        entityId: id,
        entityRef: before.voucherNo,
        action: req.body.correctedAmount !== undefined ? 'adjusted' : 'reversed',
        previousValues: auditSnapshot(before as unknown as Record<string, unknown>, [
          'voucherNo', 'entryDate', 'ledgerHeadName', 'description', 'debit', 'credit', 'balance', 'status',
        ]),
        newValues: {
          reason: req.body.reason,
          correctedAmount: req.body.correctedAmount ?? null,
          postedVouchers: entries.map((e) => e.voucherNo),
        },
      });

      res.status(201).json({ entries });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * EDIT = change the same entry. The voucher keeps its PV-/RV- number; nothing
 * is reversed and nothing new is posted. Only the fields EditLedgerEntrySchema
 * lists reach the database — a voucher number in the body is dropped by the
 * parser, and the trigger would refuse it anyway.
 */
router.patch(
  '/ledger/:id',
  requireFinance('adjust'),
  validate(EditLedgerEntrySchema),
  async (req: AuthRequest, res, next) => {
    try {
      const id = String(req.params['id']);
      const before = await getLedgerEntry(id);
      if (!before) {
        res.status(404).json({ error: 'Ledger entry not found' });
        return;
      }

      const entry = await editLedgerEntry(id, req.body, actorOf(req));

      const fields = ['voucherNo', 'entryDate', 'ledgerHeadName', 'branchName', 'description', 'debit', 'credit', 'account', 'paymentMethod'];
      await logFinanceAudit(req, {
        entity: 'ledger_entry',
        entityId: id,
        entityRef: before.voucherNo,
        action: 'updated',
        previousValues: auditSnapshot(before as unknown as Record<string, unknown>, fields),
        newValues: {
          ...auditSnapshot(entry as unknown as Record<string, unknown>, fields),
          reason: req.body.reason,
          changedFields: Object.keys(req.body.changes).filter((k) => req.body.changes[k] !== undefined),
        },
      });

      res.json({ entry });
    } catch (err) {
      next(err);
    }
  },
);

/** DELETE = delete the entry. No reversal, no new voucher. */
router.delete(
  '/ledger/:id',
  requireFinance('adjust'),
  validate(DeleteLedgerEntrySchema),
  async (req: AuthRequest, res, next) => {
    try {
      const id = String(req.params['id']);
      const before = await getLedgerEntry(id);
      if (!before) {
        res.status(404).json({ error: 'Ledger entry not found, or it has already been deleted' });
        return;
      }

      await deleteLedgerEntry(id, req.body.reason, actorOf(req));

      await logFinanceAudit(req, {
        entity: 'ledger_entry',
        entityId: id,
        entityRef: before.voucherNo,
        action: 'deleted',
        previousValues: auditSnapshot(before as unknown as Record<string, unknown>, [
          'voucherNo', 'entryDate', 'ledgerHeadName', 'branchName', 'description', 'debit', 'credit', 'balance', 'status',
        ]),
        newValues: { reason: req.body.reason },
      });

      res.json({ deleted: true, voucherNo: before.voucherNo });
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// Ledger heads
// ---------------------------------------------------------------------------

router.get('/heads', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const heads = await listLedgerHeads({
      type: (req.query['type'] as LedgerHeadType) || undefined,
      includeInactive: req.query['includeInactive'] === 'true',
    });
    res.json({ heads, total: heads.length });
  } catch (err) {
    next(err);
  }
});

router.post(
  '/heads',
  requireFinance('configure'),
  validate(CreateLedgerHeadSchema),
  async (req: AuthRequest, res, next) => {
    try {
      const head = await createLedgerHead(req.body, actorOf(req));
      await logFinanceAudit(req, {
        entity: 'ledger_head',
        entityId: head.id,
        entityRef: head.code,
        action: 'created',
        newValues: auditSnapshot(head as unknown as Record<string, unknown>, ['code', 'name', 'type', 'groupName']),
      });
      res.status(201).json({ head });
    } catch (err) {
      next(err);
    }
  },
);

router.put(
  '/heads/:id',
  requireFinance('configure'),
  validate(UpdateLedgerHeadSchema),
  async (req: AuthRequest, res, next) => {
    try {
      const id = String(req.params['id']);
      const before = (await listLedgerHeads({ includeInactive: true })).find((h) => h.id === id);
      const head = await updateLedgerHead(id, req.body);

      await logFinanceAudit(req, {
        entity: 'ledger_head',
        entityId: id,
        entityRef: head.code,
        action: 'updated',
        previousValues: before
          ? auditSnapshot(before as unknown as Record<string, unknown>, ['name', 'groupName', 'isActive', 'sortOrder'])
          : null,
        newValues: auditSnapshot(head as unknown as Record<string, unknown>, ['name', 'groupName', 'isActive', 'sortOrder']),
      });

      res.json({ head });
    } catch (err) {
      next(err);
    }
  },
);

// A head is never DELETEd. It is deactivated, because every voucher ever filed
// under it still names it, and the FK from ledger_entries is ON DELETE RESTRICT.
// The absence of a DELETE route here is the point, not an omission.

// ---------------------------------------------------------------------------
// Daily closing
// ---------------------------------------------------------------------------

router.get('/closing', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const businessDate = typeof req.query['date'] === 'string' ? req.query['date'] : businessDateStr();
    res.json({ closing: await getDayClosing(businessDate) });
  } catch (err) {
    next(err);
  }
});

router.get('/closing/history', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const days = Math.max(1, Math.min(365, Number(req.query['days'] ?? 30)));
    const closings = await listDayClosings(days);
    res.json({ closings, total: closings.length });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/finance/closing — close and lock a business date.
 *
 * `approve`, not `configure`: closing a day is signing off its figures, which is
 * the same class of act as approving a voucher, and a Finance Manager should be
 * able to do it without also being able to rewrite the share percentages.
 */
router.post(
  '/closing',
  requireFinance('approve'),
  validate(CloseFinanceDaySchema),
  async (req: AuthRequest, res, next) => {
    try {
      const closing = await closeFinanceDay(req.body.businessDate, actorOf(req), req.body.notes);
      await logFinanceAudit(req, {
        entity: 'day_closing',
        entityRef: req.body.businessDate,
        action: 'locked',
        newValues: {
          openingBalance: closing.openingBalance,
          totalIncome: closing.totalIncome,
          totalExpenses: closing.totalExpenses,
          closingBalance: closing.closingBalance,
          cashInHand: closing.cashInHand,
          bankBalance: closing.bankBalance,
          entryCount: closing.entryCount,
        },
      });
      res.status(201).json({ closing });
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

router.get('/settings', requireFinance('view'), async (_req: AuthRequest, res, next) => {
  try {
    res.json({ settings: await getFinanceSettings() });
  } catch (err) {
    next(err);
  }
});

router.put(
  '/settings',
  requireFinance('configure'),
  validate(UpdateFinanceSettingsSchema),
  async (req: AuthRequest, res, next) => {
    try {
      const { settings, previous, postedVouchers } = await updateFinanceSettings(
        req.body,
        actorOf(req),
        businessDateStr(),
      );

      const watched = [
        'companySharePct', 'branchSharePct', 'shareBasis',
        'openingCashBalance', 'openingBankBalance',
        'autoImportBranchIncome', 'requireAdminVerification', 'allowSuperAdminWrite',
      ] as const;

      await logFinanceAudit(req, {
        entity: 'settings',
        entityRef: 'finance_settings',
        action: 'settings_updated',
        previousValues: auditSnapshot(previous as unknown as Record<string, unknown>, [...watched]),
        newValues: {
          ...auditSnapshot(settings as unknown as Record<string, unknown>, [...watched]),
          // Changing an opening balance posts a real voucher for the difference —
          // record which, so the trail explains where that entry came from.
          ...(postedVouchers.length > 0 ? { openingBalanceVouchers: postedVouchers } : {}),
        },
      });

      res.json({ settings, postedVouchers });
    } catch (err) {
      next(err);
    }
  },
);

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

router.get('/audit', requireFinance('view'), async (req: AuthRequest, res, next) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    const { logs, total } = await listFinanceAudit({
      entity: q['entity'],
      entityId: q['entityId'],
      action: q['action'],
      actorId: q['actorId'],
      from: q['from'],
      to: q['to'],
      limit: q['limit'] ? Number(q['limit']) : undefined,
      offset: q['offset'] ? Number(q['offset']) : undefined,
      sortBy: q['sortBy'] as FinanceAuditQuery['sortBy'],
      sortDir: q['sortDir'] as FinanceAuditQuery['sortDir'],
    });
    res.json({ logs, total });
  } catch (err) {
    next(err);
  }
});
