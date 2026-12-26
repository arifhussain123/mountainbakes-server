/**
 * Refundable & Receivable Loans — a client-wise loan register kept beside the
 * finance ledger (migration 20261031000001_finance_loans).
 *
 * Loans (refundable and receivable) DEBIT the register; payments CREDIT it.
 * Balance = debit − credit, run in posting order (business date, then seq).
 *
 * A loan posts no voucher. A PAYMENT waits for approval and then posts one to
 * the Daily Ledger (migration 20261217000003): a PV- when it pays a Refundable
 * Loan (money out), an RV- when it is against a Receivable Loan (money in).
 */

import type { Attachment } from './attachment.types';

export const LOAN_ENTRY_TYPES = ['paid_payment', 'refundable_loan', 'receivable_loan'] as const;
export type LoanEntryType = (typeof LOAN_ENTRY_TYPES)[number];

export const LOAN_ENTRY_TYPE_LABELS: Record<LoanEntryType, string> = {
  paid_payment: 'Paid Payment',
  refundable_loan: 'Refundable Loan',
  receivable_loan: 'Receivable Loan',
};

/** The kind of loan a Paid Payment is against. It decides PV or RV. */
export const LOAN_SETTLES = ['refundable_loan', 'receivable_loan'] as const;
export type LoanSettles = (typeof LOAN_SETTLES)[number];

/** The voucher an approved payment posts. */
export const LOAN_PAYMENT_VOUCHER: Record<LoanSettles, { prefix: 'PV' | 'RV'; label: string }> = {
  refundable_loan: { prefix: 'PV', label: 'PV — money paid out' },
  receivable_loan: { prefix: 'RV', label: 'RV — money received' },
};

/**
 * Which ledger-head list an entry classifies under. A payment follows the loan
 * it is against: money in needs an income head, money out an expense head. The
 * side is fixed by the type, not the head.
 */
export function loanEntryHeadType(type: LoanEntryType, settles?: LoanSettles | null): 'income' | 'expense' {
  return type === 'receivable_loan' || (type === 'paid_payment' && settles === 'receivable_loan') ? 'income' : 'expense';
}

/**
 * The kind of loan a client has, from its posted totals: what a new payment
 * defaults to. Null when it has both kinds or none — then it must be chosen.
 */
export function loanClientSettles(c: { totalRefundable: number; totalReceivable: number } | null | undefined): LoanSettles | null {
  if (!c) return null;
  if (c.totalRefundable > 0 && c.totalReceivable > 0) return null;
  if (c.totalRefundable > 0) return 'refundable_loan';
  return c.totalReceivable > 0 ? 'receivable_loan' : null;
}

/** Only `posted` counts in any balance. `pending_approval` and `rejected` are payments only. */
export const LOAN_ENTRY_STATUSES = ['pending_approval', 'posted', 'rejected', 'cancelled'] as const;
export type LoanEntryStatus = (typeof LOAN_ENTRY_STATUSES)[number];

export const LOAN_ENTRY_STATUS_LABELS: Record<LoanEntryStatus, string> = {
  pending_approval: 'Pending Approval',
  posted: 'Posted',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};

export interface LoanClient {
  id: string;
  clientCode: string;
  companyName: string | null;
  clientName: string;
  mobileNumber: string | null;
  whatsappNumber: string | null;
  address: string | null;
  note: string | null;
  isActive: boolean;
  createdByName: string | null;
  updatedByName: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Posted totals for one client. `balance` = totalDebit − totalCredit. */
export interface LoanClientBalance {
  clientId: string;
  clientCode: string;
  clientName: string;
  companyName: string | null;
  isActive: boolean;
  totalRefundable: number;
  totalReceivable: number;
  totalDebit: number;
  totalCredit: number;
  balance: number;
  entryCount: number;
}

/** A client row on the Detail of Clients table: details plus its balances. */
export type LoanClientWithBalance = LoanClient & Omit<LoanClientBalance, 'clientId' | 'clientCode' | 'clientName' | 'companyName' | 'isActive'>;

export interface LoanEntry {
  id: string;
  voucherNo: string;
  seq: number;
  clientId: string;
  clientCode: string;
  clientName: string;
  companyName: string | null;
  entryType: LoanEntryType;
  ledgerHeadId: string;
  ledgerHeadName: string;
  branchId: string | null;
  branchName: string | null;
  businessDate: string;
  amount: number;
  debit: number;
  credit: number;
  /** Running balance after this row. A row that is not posted carries the balance before it. */
  balance: number;
  paymentMethod: string | null;
  description: string;
  note: string | null;
  status: LoanEntryStatus;
  /** Paid Payment only: the kind of loan it is against. */
  settles: LoanSettles | null;
  /** The PV-/RV- an approved payment posted. Null on a loan and until approval. */
  ledgerEntryId: string | null;
  ledgerVoucherNo: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  /** Why it was cancelled — or, on a rejected payment, why it was rejected (by / at likewise). */
  cancelReason: string | null;
  cancelledByName: string | null;
  cancelledAt: string | null;
  createdByName: string | null;
  createdAt: string;
  attachments?: Attachment[];
}

export interface LoanLedgerPage {
  from: string;
  to: string;
  /** Posted debit − credit of the filtered set before `from`. */
  openingBalance: number;
  /** Posted rows in the window only. */
  totalDebit: number;
  /** totalDebit split by type: Refundable Loan + Receivable Loan = totalDebit. */
  totalRefundable: number;
  totalReceivable: number;
  totalCredit: number;
  /** totalCredit split by the kind of loan each payment is against: Refundable + Receivable = totalCredit. */
  totalPaidRefundable: number;
  totalPaidReceivable: number;
  /** openingBalance + totalDebit − totalCredit — the last row's balance. */
  closingBalance: number;
  /** closingBalance split by kind: what is left on Refundable Loans + on Receivable Loans = closingBalance. */
  closingRefundable: number;
  closingReceivable: number;
  /** Payments in the window waiting for approval. In no figure above. */
  pendingCount: number;
  pendingAmount: number;
  total: number;
  limit: number;
  offset: number;
  entries: LoanEntry[];
}

export interface LoanClientDetail {
  client: LoanClient;
  balance: LoanClientBalance;
}
