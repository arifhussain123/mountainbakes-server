import type { UserRole } from './user.types';

// Monthly Ledger Management (2026-12-14, migration 20261214000001).
//
// Each finance month is closed and frozen ON ITS OWN:
//
//   closing = opening (set and approved by Admin) + income (RV) − expense (PV)
//
// A month's closing is NEVER carried into the next month's opening; the
// previous month's closing is shown beside the opening, view only.

export type FinanceMonthStatus = 'open' | 'frozen';
export type FinanceMonthOpeningStatus = 'draft' | 'approved';
export type FinanceMonthStatementType = 'income' | 'expense';

export type FinanceMonthEventAction =
  | 'opening_created'
  | 'opening_changed'
  | 'opening_approved'
  | 'month_frozen'
  | 'month_reopened'
  | 'closing_recalculated';

/** The stored month record (`finance_month_ledgers`). Null until first touched. */
export interface FinanceMonthRecord {
  month: string; // 'YYYY-MM'
  openingBalance: number | null;
  openingRemarks: string | null;
  openingStatus: FinanceMonthOpeningStatus | null;
  openingCreatedByName: string | null;
  openingCreatedAt: string | null;
  openingApprovedByName: string | null;
  openingApprovedAt: string | null;
  status: FinanceMonthStatus;
  isFrozen: boolean;
  /** The freeze snapshot — set when frozen, kept (as the last snapshot) after a reopen. */
  totalIncome: number | null;
  totalExpense: number | null;
  closingBalance: number | null;
  entryCount: number | null;
  closedAt: string | null;
  closedByName: string | null;
  reopenedAt: string | null;
  reopenedByName: string | null;
  reopenReason: string | null;
}

/** GET /api/finance/monthly-ledger?month= */
export interface FinanceMonthLedger {
  month: string; // 'YYYY-MM'
  status: FinanceMonthStatus;
  record: FinanceMonthRecord | null;
  /** The opening used in the closing: the APPROVED figure, else 0. */
  openingBalance: number;
  openingApproved: boolean;
  /**
   * When frozen, the snapshot taken at the freeze; otherwise live from the
   * ledger. Never computed in the browser.
   */
  totalIncome: number;
  totalExpense: number;
  incomeCount: number;
  expenseCount: number;
  closingBalance: number;
  /** closing ≥ 0 → profit (surplus), < 0 → loss (deficit). */
  result: 'profit' | 'loss';
  /** The previous month's frozen closing — VIEW ONLY, never added to this month. */
  previousMonthClosing: number | null;
  previousMonthStatus: FinanceMonthStatus | null;
  /** Entries in the month still waiting for approval; freezing is refused while > 0. */
  pendingCount: number;
  /** Whether the month has ended (a month can be frozen from the 1st of the next). */
  ended: boolean;
}

/** One RV (income) or PV (expense) line of a month statement. */
export interface FinanceMonthEntry {
  id: string;
  date: string; // 'YYYY-MM-DD'
  voucherNo: string;
  detail: string;
  amount: number;
}

export interface FinanceMonthStatement {
  month: string;
  type: FinanceMonthStatementType;
  entries: FinanceMonthEntry[];
  total: number;
}

export interface FinanceMonthEvent {
  id: string;
  month: string;
  action: FinanceMonthEventAction;
  previousValues: Record<string, unknown> | null;
  newValues: Record<string, unknown> | null;
  reason: string | null;
  actorName: string | null;
  actorRole: string | null;
  createdAt: string;
}

/**
 * Who may set / approve the opening, freeze and reopen a month: Super Admin and
 * Finance Admin (owner's decision, 2026-12-14). Every other finance role views,
 * prints and exports only; Branch / Production / Store have no access at all.
 */
export function canManageMonthLedger(role: UserRole | string | null | undefined): boolean {
  return role === 'super_admin' || role === 'finance_admin';
}

/** 'July 2026' for '2026-07'. */
export function financeMonthLabel(month: string): string {
  const names = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
  const [y, m] = month.split('-').map(Number) as [number, number];
  return `${names[m - 1] ?? ''} ${y}`;
}
