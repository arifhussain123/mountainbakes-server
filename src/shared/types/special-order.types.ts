import type { Attachment } from './attachment.types';
import type { PaymentMethod } from './order.types';

/**
 * A Special Order's status, in the existing `branch_production_order_status`
 * enum read with Special Order meanings:
 *
 *   pending               sent to Production
 *   awaiting_verification Production sent it back for the branch to verify
 *   approved              the branch verified it — its sale is in the branch's
 *                         sale record
 *
 * `verified` belongs to an earlier workflow and is no longer produced.
 *
 * A Special Order is the BRANCH's from start to finish. No step touches Admin
 * items, Production Stock or branch stock.
 */
export type SpecialOrderStatus = 'pending' | 'awaiting_verification' | 'verified' | 'approved';

export const SPECIAL_ORDER_STATUS_LABELS: Record<SpecialOrderStatus, string> = {
  pending: 'With Production',
  awaiting_verification: 'Waiting for Branch Verification',
  verified: 'Branch Verified',
  approved: 'Verified',
};

/** A sale of a Special Order, in its branch's sale record. */
export interface SpecialOrderSale {
  id: string;
  /** MB-###### */
  orderNumber: string;
  businessDate: string;
  paymentMethod: PaymentMethod;
}

export interface SpecialOrderItem {
  id: string;
  itemName: string;
  /** REQUESTED quantity — what the branch asked for. Never overwritten. */
  qty: number;
  /** PREPARED quantity — what Production made. Null until prepared. */
  preparedQty: number | null;
  /** VERIFIED quantity — what the branch received and sold. Null until verified. */
  verifiedQty: number | null;
  /** The agreed amount for the WHOLE ROW. Not a unit rate. */
  amount: number;
  description: string;
  lineNo: number;
  /** The branch's own Product ID for this line, e.g. CLIFTON-SP-0001. */
  productCode: string;
  /** The photo(s) the order was raised with. Never replaced by the verification photo. */
  requestPhotos: Attachment[];
}

export interface SpecialOrder {
  id: string;
  /** SO-###### — also the reference Production works from. */
  orderNumber: string;
  branchId: string;
  branchName: string | null;
  date: string; // 'YYYY-MM-DD' (Karachi) — the day it was raised
  requiredDate: string | null;
  status: SpecialOrderStatus;
  items: SpecialOrderItem[];
  /** Σ of the rows' amounts. */
  totalAmount: number;
  /** The branch's proof of the finished item. Empty until verification. */
  verificationPhotos: Attachment[];
  createdBy: string | null;
  createdByName: string | null;
  submittedAt: string; // ISO UTC
  preparedBy: string | null;
  preparedByName: string | null;
  preparedAt: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  /** What it sold as. Empty until verified, and never sent to Production. */
  sales: SpecialOrderSale[];
}
