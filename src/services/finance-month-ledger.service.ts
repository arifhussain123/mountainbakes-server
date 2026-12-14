import { dbFor, maxRows } from '../db';
import {
  businessDateStr,
  financeMonthLabel,
  type FinanceMonthEntry,
  type FinanceMonthEvent,
  type FinanceMonthLedger,
  type FinanceMonthRecord,
  type FinanceMonthStatement,
  type FinanceMonthStatementType,
} from '../shared';
import { round2 } from './finance-settings.service';
import { listPendingApprovals } from './finance-ledger.service';
import { genericExcelMultiSheet, type ExcelSheet } from './production-export.service';

const db = dbFor('finance-month-ledger');

/**
 * Monthly Ledger Management (migration 20261214000001).
 *
 *   closing = opening (Admin-approved) + income (Σ debit, RV) − expense (Σ credit, PV)
 *
 * Every figure is the ledger's own, summed in SQL (`finance_month_totals`), or
 * the snapshot a freeze took. A month's closing is never carried into the next
 * month: the previous month's closing is returned beside the opening, view only.
 *
 * The writes are single RPCs (one transaction each, the month row locked), so a
 * freeze's snapshot and its status change cannot be separated, and the freeze
 * guard on `ledger_entries` refuses every write dated in a frozen month.
 */

const num = (v: unknown) => Number(v ?? 0);
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export interface MonthActor {
  uid: string;
  name: string;
  role: string;
}

/** 'YYYY-MM' → 'YYYY-MM-01'. */
export const monthDate = (month: string) => `${month}-01`;

function monthBounds(month: string): { first: string; last: string; next: string } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const next = new Date(Date.UTC(y, m, 1));
  return {
    first: `${month}-01`,
    last: `${month}-${String(last).padStart(2, '0')}`,
    next: `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`,
  };
}

export function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function toRecord(r: Record<string, unknown>): FinanceMonthRecord {
  return {
    month: String(r['month']).slice(0, 7),
    openingBalance: numOrNull(r['opening_balance']),
    openingRemarks: (r['opening_remarks'] as string | null) ?? null,
    openingStatus: (r['opening_status'] as FinanceMonthRecord['openingStatus']) ?? null,
    openingCreatedByName: (r['opening_created_by_name'] as string | null) ?? null,
    openingCreatedAt: (r['opening_created_at'] as string | null) ?? null,
    openingApprovedByName: (r['opening_approved_by_name'] as string | null) ?? null,
    openingApprovedAt: (r['opening_approved_at'] as string | null) ?? null,
    status: (r['status'] as FinanceMonthRecord['status']) ?? 'open',
    isFrozen: r['status'] === 'frozen',
    totalIncome: numOrNull(r['total_income']),
    totalExpense: numOrNull(r['total_expense']),
    closingBalance: numOrNull(r['closing_balance']),
    entryCount: numOrNull(r['entry_count']),
    closedAt: (r['closed_at'] as string | null) ?? null,
    closedByName: (r['closed_by_name'] as string | null) ?? null,
    reopenedAt: (r['reopened_at'] as string | null) ?? null,
    reopenedByName: (r['reopened_by_name'] as string | null) ?? null,
    reopenReason: (r['reopen_reason'] as string | null) ?? null,
  };
}

async function readRecord(month: string): Promise<FinanceMonthRecord | null> {
  const { data, error } = await db
    .from('finance_month_ledgers')
    .select('*')
    .eq('month', monthDate(month))
    .maybeSingle();
  if (error) throw error;
  return data ? toRecord(data as Record<string, unknown>) : null;
}

async function liveTotals(month: string) {
  const { data, error } = await db.rpc('finance_month_totals', { p_month: monthDate(month) });
  if (error) throw error;
  const row = ((Array.isArray(data) ? data[0] : data) ?? {}) as Record<string, unknown>;
  return {
    totalIncome: round2(num(row['total_income'])),
    totalExpense: round2(num(row['total_expense'])),
    incomeCount: num(row['income_count']),
    expenseCount: num(row['expense_count']),
  };
}

/** The Monthly Ledger for one month — every figure from the ledger or the freeze snapshot. */
export async function getMonthLedger(month: string): Promise<FinanceMonthLedger> {
  const { first, last, next } = monthBounds(month);
  const today = businessDateStr();
  const [record, prev, live, pending] = await Promise.all([
    readRecord(month),
    readRecord(previousMonth(month)),
    liveTotals(month),
    // Only an open month can be waiting on approvals that would change it.
    first <= today ? listPendingApprovals({ from: first, to: last }).then((l) => l.length) : Promise.resolve(0),
  ]);

  const frozen = record?.status === 'frozen';
  const openingApproved = record?.openingStatus === 'approved';
  const openingBalance = openingApproved ? round2(record!.openingBalance ?? 0) : 0;
  const totalIncome = frozen ? round2(record!.totalIncome ?? 0) : live.totalIncome;
  const totalExpense = frozen ? round2(record!.totalExpense ?? 0) : live.totalExpense;
  const closingBalance = frozen
    ? round2(record!.closingBalance ?? 0)
    : round2(openingBalance + totalIncome - totalExpense);

  return {
    month,
    status: frozen ? 'frozen' : 'open',
    record,
    openingBalance,
    openingApproved,
    totalIncome,
    totalExpense,
    incomeCount: live.incomeCount,
    expenseCount: live.expenseCount,
    closingBalance,
    result: closingBalance >= 0 ? 'profit' : 'loss',
    // View only — shown beside the opening, never added to it.
    previousMonthClosing: prev?.status === 'frozen' ? prev.closingBalance : null,
    previousMonthStatus: prev?.status ?? null,
    pendingCount: frozen ? 0 : pending,
    ended: next <= today,
  };
}

/** Every month that has a record, most recent first — the Monthly Closing History. */
export async function listMonthLedgers(): Promise<FinanceMonthRecord[]> {
  const { data, error } = await db
    .from('finance_month_ledgers')
    .select('*')
    .order('month', { ascending: false })
    .limit(maxRows());
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map(toRecord);
}

export async function listMonthEvents(month: string): Promise<FinanceMonthEvent[]> {
  const { data, error } = await db
    .from('finance_month_ledger_events')
    .select('*')
    .eq('month', monthDate(month))
    .order('created_at', { ascending: false })
    .limit(maxRows());
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    id: String(r['id']),
    month: String(r['month']).slice(0, 7),
    action: r['action'] as FinanceMonthEvent['action'],
    previousValues: (r['previous_values'] as Record<string, unknown> | null) ?? null,
    newValues: (r['new_values'] as Record<string, unknown> | null) ?? null,
    reason: (r['reason'] as string | null) ?? null,
    actorName: (r['actor_name'] as string | null) ?? null,
    actorRole: (r['actor_role'] as string | null) ?? null,
    createdAt: String(r['created_at']),
  }));
}

/** Upper bound on one statement, so a runaway read cannot loop for ever. */
const STATEMENT_CAP = 100_000;

/**
 * The month's RV (income: debit) or PV (expense: credit) vouchers — the same
 * rows `finance_month_totals` sums, so the table's total is the card's figure.
 *
 * Paged: every read is capped at DB_MAX_ROWS, and a busy month can hold more.
 */
export async function getMonthStatement(
  month: string,
  type: FinanceMonthStatementType,
  sort: 'asc' | 'desc' = 'asc',
): Promise<FinanceMonthStatement> {
  const { first, next } = monthBounds(month);
  const side = type === 'income' ? 'debit' : 'credit';
  const pageSize = Math.min(maxRows(), 1000);
  const rows: Record<string, unknown>[] = [];
  for (;;) {
    const { data, error } = await db
      .from('ledger_entries')
      .select('id, entry_date, voucher_no, seq, description, ledger_head_name, branch_name, debit, credit')
      .is('deleted_at', null)
      .neq('source_type', 'opening')
      .gt(side, 0)
      .gte('entry_date', first)
      .lt('entry_date', next)
      .order('entry_date', { ascending: true })
      .order('seq', { ascending: true })
      .range(rows.length, rows.length + pageSize - 1);
    if (error) throw error;
    const page = (data ?? []) as Record<string, unknown>[];
    if (page.length === 0) break;
    rows.push(...page);
    if (rows.length >= STATEMENT_CAP) break;
  }

  const entries: FinanceMonthEntry[] = rows.map((r) => {
    const head = (r['ledger_head_name'] as string | null) ?? '';
    const desc = (r['description'] as string | null) ?? '';
    const branch = (r['branch_name'] as string | null) ?? '';
    const detail = [head, desc && desc !== head ? desc : '', branch ? `(${branch})` : '']
      .filter(Boolean).join(' — ').replace(' — (', ' (');
    return {
      id: String(r['id']),
      date: String(r['entry_date']).slice(0, 10),
      voucherNo: String(r['voucher_no'] ?? ''),
      detail,
      amount: round2(num(r[side])),
    };
  });
  if (sort === 'desc') entries.reverse();
  return { month, type, entries, total: round2(entries.reduce((s, e) => s + e.amount, 0)) };
}

const RS = '"Rs. "#,##0.00;-"Rs. "#,##0.00';

/** The month statement as .xlsx: heading, Date | RV/PV detail | Amount, total. */
export async function monthStatementWorkbook(
  month: string,
  type: FinanceMonthStatementType,
): Promise<{ buffer: Buffer; filename: string }> {
  const st = await getMonthStatement(month, type, 'asc');
  const label = financeMonthLabel(month);
  const [monthName, year] = label.split(' ');
  const isIncome = type === 'income';
  const sheet: ExcelSheet = {
    title: isIncome ? 'Income' : 'Expense',
    preamble: [
      { cells: ['MOUNTAIN BAKES'], bold: true, size: 16 },
      { cells: ['FINANCE DEPARTMENT'], bold: true },
      { cells: [`Monthly ${isIncome ? 'Income' : 'Expense'} Statement`], bold: true },
      { cells: ['Financial Month', monthName ?? ''] },
      { cells: ['Financial Year', year ?? ''] },
      { cells: ['Generated', new Date().toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })] },
    ],
    headers: ['Date', isIncome ? 'RV / Income Detail' : 'PV / Expense Detail', 'Amount'],
    columns: [
      { date: true, numFmt: 'dd mmm yyyy', width: 14 },
      { width: 60 },
      { numFmt: RS, totalNumFmt: RS, width: 18 },
    ],
    rows: [
      ...st.entries.map((e) => [e.date, `${e.voucherNo}  ${e.detail}`.trim(), e.amount]),
      [isIncome ? 'Total Income' : 'Total Expense', `${st.entries.length} voucher${st.entries.length === 1 ? '' : 's'}`, st.total],
    ],
    totalRows: [st.entries.length],
    borders: true,
  };
  const buffer = await genericExcelMultiSheet([sheet]);
  const filename = `Mountain_Bakes_${isIncome ? 'Income' : 'Expense'}_${monthName}_${year}.xlsx`;
  return { buffer, filename };
}

// ── Admin writes (each one RPC, one transaction) ─────────────────────────────

async function call(fn: string, args: Record<string, unknown>): Promise<FinanceMonthRecord> {
  const { data, error } = await db.rpc(fn, args);
  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') {
      throw Object.assign(new Error('Monthly Ledger is not installed on the database yet (migration 20261214000001).'), { status: 503 });
    }
    throw error;
  }
  return toRecord((data ?? {}) as Record<string, unknown>);
}

export function setMonthOpening(
  input: { month: string; amount: number; remarks?: string | null; reason?: string | null; approve: boolean },
  actor: MonthActor,
): Promise<FinanceMonthRecord> {
  return call('finance_set_month_opening', {
    p_month: monthDate(input.month),
    p_amount: round2(input.amount),
    p_remarks: input.remarks ?? null,
    p_reason: input.reason ?? null,
    p_approve: input.approve,
    p_actor_id: actor.uid,
    p_actor_name: actor.name,
    p_actor_role: actor.role,
  });
}

export function approveMonthOpening(month: string, actor: MonthActor): Promise<FinanceMonthRecord> {
  return call('finance_approve_month_opening', {
    p_month: monthDate(month), p_actor_id: actor.uid, p_actor_name: actor.name, p_actor_role: actor.role,
  });
}

export async function freezeMonth(month: string, actor: MonthActor): Promise<FinanceMonthRecord> {
  const { first, last } = monthBounds(month);
  const pending = (await listPendingApprovals({ from: first, to: last })).length;
  if (pending > 0) {
    throw Object.assign(
      new Error(
        `${pending} item${pending === 1 ? '' : 's'} in ${financeMonthLabel(month)} ${pending === 1 ? 'is' : 'are'} ` +
          'still awaiting approval (see Pending Approvals for that month). Approve or reject them before freezing it.',
      ),
      { status: 409 },
    );
  }
  return call('finance_freeze_month', {
    p_month: monthDate(month), p_actor_id: actor.uid, p_actor_name: actor.name, p_actor_role: actor.role,
  });
}

export function reopenMonth(month: string, reason: string, actor: MonthActor): Promise<FinanceMonthRecord> {
  return call('finance_reopen_month', {
    p_month: monthDate(month), p_reason: reason, p_actor_id: actor.uid, p_actor_name: actor.name, p_actor_role: actor.role,
  });
}
