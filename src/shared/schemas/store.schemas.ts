import { z } from 'zod';
import { optionalAttachmentIds } from './attachment.schemas';
import { STORE_BARCODE_TYPES, STORE_PO_ACTIONS, STORE_QUERY_STATUSES, STORE_QUERY_TYPES, STORE_UNIT_TYPES } from '../types/store.types';

// ── Dry Items Store ──────────────────────────────────────────────────────────
//
// Shapes only. Numbers, statuses, balances, costs and who did what are the
// server's. The database functions re-check every rule (free stock, FIFO,
// Price Control, whole units); these give a form a field-level message first.

const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date as YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'That date does not exist');

const quantity = z
  .number({ message: 'Enter a valid quantity' })
  .gt(0, 'Enter a quantity above 0')
  .max(1_000_000, 'That quantity looks wrong — check the figure')
  .multipleOf(0.001, 'Quantity can have at most 3 decimal places');

const money = z
  .number({ message: 'Enter a valid amount' })
  .gt(0, 'Enter an amount above 0')
  .max(100_000_000, 'That amount looks wrong — check the figure')
  .multipleOf(0.01, 'Amount can have at most 2 decimal places');

const text = (max: number) => z.string().trim().max(max, `At most ${max} characters`);
const optionalText = (max: number) => text(max).optional().nullable();
const uuid = z.string().uuid('Invalid id');

/** Client-minted (crypto.randomUUID): a retried create returns the first result. */
const clientRequestId = z.string().uuid('Invalid request id').optional();

export const StoreItemInputSchema = z.object({
  itemCode: text(12).regex(/^[A-Za-z0-9-]{2,12}$/, 'Use 2–12 letters, numbers or dashes'),
  name: text(80).min(1, 'Enter the item name'),
  category: text(40).min(1, 'Select a category'),
  baseUnit: text(40).min(1, 'Select a base unit'),
  purchaseUnit: text(40).min(1, 'Select a purchase unit'),
  conversionQty: quantity,
  minStock: z.number({ message: 'Enter 0 or more' }).min(0, 'Enter 0 or more').max(1_000_000).multipleOf(0.001),
  remarks: optionalText(300),
  purchaseItemId: uuid.optional().nullable(),
  // Items v2 — all optional so existing forms and the Excel import stay valid.
  reorderQty: z.number().min(0).max(1_000_000).multipleOf(0.001).optional(),
  maxLevel: z.number().min(0).max(1_000_000).multipleOf(0.001).optional(),
  safetyStock: z.number().min(0).max(1_000_000).multipleOf(0.001).optional(),
  leadTimeDays: z.number().int().min(0).max(3650).optional().nullable(),
  preferredSupplierId: uuid.optional().nullable(),
  storageType: z.enum(['dry', 'chilled', 'frozen']).optional(),
  trackExpiry: z.boolean().optional(),
  description: optionalText(500),
});
export type StoreItemInput = z.infer<typeof StoreItemInputSchema>;

export const StoreItemStatusSchema = z.object({ active: z.boolean() });

/** Turn a store feature flag on or off (PUT /store/features/:key). */
export const StoreFeatureToggleSchema = z.object({ enabled: z.boolean() });
export type StoreFeatureToggleInput = z.infer<typeof StoreFeatureToggleSchema>;

export const StorePriceInputSchema = z.object({
  itemId: uuid,
  packageName: text(40).min(1, 'Select the purchase package'),
  packageQty: quantity,
  price: money,
  effectiveFrom: isoDate,
});
export type StorePriceInput = z.infer<typeof StorePriceInputSchema>;

/** A supplier added from the receiving form: the name is all the Store needs. */
export const StoreSupplierNameSchema = z.object({ name: text(120).min(1, 'Type the supplier name') });
export type StoreSupplierNameInput = z.infer<typeof StoreSupplierNameSchema>;

export const StoreReceiptLineSchema = z.object({
  itemId: uuid,
  /** A Price Control price; or none, with the package and its price typed. */
  priceId: uuid.optional().nullable(),
  packageName: optionalText(40),
  packageQty: quantity.optional().nullable(),
  packages: z.number().int('Whole packages only').min(1, 'At least 1 package').max(100_000),
  overridePrice: money.optional().nullable(),
  overrideReason: optionalText(200),
  batchNo: optionalText(60),
  expiryDate: isoDate.optional().nullable(),
}).refine((l) => !!l.priceId || (!!l.packageName && !!l.packageQty), { message: 'Select the package delivered', path: ['priceId'] });

export const StoreReceiptInputSchema = z.object({
  receiptDate: isoDate,
  supplierId: uuid.optional().nullable(),
  supplierName: optionalText(120),
  invoiceNo: optionalText(60),
  remarks: optionalText(500),
  confirmDuplicate: z.boolean().optional(),
  /** Pictures uploaded first to POST /api/attachments (entity `store_receipt`). */
  attachmentIds: optionalAttachmentIds,
  /** The purchase order this delivery is for. */
  poId: uuid.optional().nullable(),
  clientRequestId,
  lines: z.array(StoreReceiptLineSchema).min(1, 'Add at least one item').max(100),
}).refine((v) => !!v.supplierId || !!v.supplierName?.trim(), { message: 'Select the supplier', path: ['supplierName'] });
export type StoreReceiptInput = z.input<typeof StoreReceiptInputSchema>;

export const StoreAdjustInputSchema = z.object({
  itemId: uuid,
  direction: z.enum(['in', 'out']),
  qty: quantity,
  reason: text(40).min(1, 'Select a reason'),
  note: optionalText(300),
  businessDate: isoDate.optional(),
  clientRequestId,
});
export type StoreAdjustInput = z.infer<typeof StoreAdjustInputSchema>;

export const StoreDemandInputSchema = z.object({
  requiredDate: isoDate,
  remarks: optionalText(500),
  clientRequestId,
  lines: z
    .array(z.object({ itemId: uuid, qty: quantity, remarks: optionalText(200) }))
    .min(1, 'Add at least one item with a quantity')
    .max(60)
    .refine((ls) => new Set(ls.map((l) => l.itemId)).size === ls.length, 'An item appears twice'),
});
export type StoreDemandInput = z.infer<typeof StoreDemandInputSchema>;

export const StoreDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approve'), qty: quantity.optional().nullable(), note: optionalText(300) }),
  z.object({ decision: z.literal('reject'), note: text(300).min(1, 'Give Production a reason') }),
  z.object({ decision: z.literal('undo') }),
]);
export type StoreDecisionInput = z.infer<typeof StoreDecisionSchema>;

export const StoreIssueInputSchema = z.object({
  demandId: uuid,
  receivedBy: text(80).min(1, 'Enter who in Production received the items'),
  remarks: optionalText(300),
  clientRequestId,
  /** Omit to issue everything approved; give lines to issue part of a line. */
  lines: z.array(z.object({ lineId: uuid, qty: quantity })).max(60).optional(),
});
export type StoreIssueInput = z.infer<typeof StoreIssueInputSchema>;

export const StoreConfirmIssueSchema = z.object({
  lines: z
    .array(z.object({ issueItemId: uuid, receivedQty: z.number().min(0).max(1_000_000).multipleOf(0.001) }))
    .max(60)
    .optional(),
  note: optionalText(300),
});
export type StoreConfirmIssueInput = z.infer<typeof StoreConfirmIssueSchema>;

export const StoreQueryInputSchema = z.object({
  subject: text(120).min(1, 'Enter a subject'),
  queryType: z.enum(STORE_QUERY_TYPES),
  description: text(2000).min(1, 'Describe the problem'),
  relatedReceiptNo: optionalText(30),
  relatedDemandNo: optionalText(30),
  relatedIssueNo: optionalText(30),
});
export type StoreQueryInput = z.infer<typeof StoreQueryInputSchema>;

export const StoreQueryMessageSchema = z.object({
  body: optionalText(2000),
  status: z.enum(STORE_QUERY_STATUSES).optional(),
}).refine((v) => !!v.body?.trim() || !!v.status, { message: 'Write a reply or change the status', path: ['body'] });
export type StoreQueryMessageInput = z.infer<typeof StoreQueryMessageSchema>;

export const StoreAccountFlagsSchema = z.object({
  canManageItems: z.boolean(),
  canEditPrices: z.boolean(),
  canAdjustStock: z.boolean(),
  canIssue: z.boolean(),
  notes: optionalText(300),
});
export type StoreAccountFlagsInput = z.infer<typeof StoreAccountFlagsSchema>;

export const StoreLookupInputSchema = z.object({
  kind: z.enum(['category', 'base_unit', 'purchase_unit', 'adjust_reason']),
  value: text(40).min(1, 'Enter a value'),
  sortOrder: z.number().int().min(0).max(9999).optional(),
  /** Classifies a unit (ignored for category / adjust_reason). */
  unitType: z.enum(STORE_UNIT_TYPES).optional().nullable(),
});
export type StoreLookupInput = z.infer<typeof StoreLookupInputSchema>;

/** A Store keeper asks Finance to price an item that has no active price. */
export const StorePriceRequestInputSchema = z.object({
  itemId: uuid,
  note: optionalText(300),
});
export type StorePriceRequestInput = z.infer<typeof StorePriceRequestInputSchema>;

/** Create/edit a supplier in the shared master (Phase 2). */
export const StoreSupplierInputSchema = z.object({
  name: text(120).min(1, 'Enter the supplier name'),
  contactPerson: optionalText(120),
  phone: optionalText(30),
  // Optional for store-only suppliers; must be international format when given.
  whatsappNumber: optionalText(30).refine((v) => !v || /^\+[1-9][0-9]{7,14}$/.test(v), 'Use international format, e.g. +923001234567'),
  email: optionalText(120),
  category: optionalText(60),
  address: optionalText(300),
  ntn: optionalText(30),
  strn: optionalText(30),
  paymentTerms: optionalText(120),
  leadTimeDays: z.number().int().min(0).max(3650).optional().nullable(),
  notes: optionalText(500),
  isActive: z.boolean().optional(),
});
export type StoreSupplierInput = z.infer<typeof StoreSupplierInputSchema>;

/** Add a purchase package to an item (Items v2). */
export const StoreItemPackageInputSchema = z.object({
  packageName: text(40).min(1, 'Select the purchase package'),
  packageQty: quantity,
});
export type StoreItemPackageInput = z.infer<typeof StoreItemPackageInputSchema>;

/** Add a barcode to an item (Items v2, behind the `barcodes` flag). */
export const StoreItemBarcodeInputSchema = z.object({
  code: text(60).min(1, 'Enter the barcode'),
  type: z.enum(STORE_BARCODE_TYPES).optional(),
  packageId: uuid.optional().nullable(),
});
export type StoreItemBarcodeInput = z.infer<typeof StoreItemBarcodeInputSchema>;

/** Bulk action on selected items (Items v2): activate / deactivate / change category. */
export const StoreItemBulkInputSchema = z.object({
  ids: z.array(uuid).min(1, 'Select at least one item').max(1000, 'Too many items at once'),
  action: z.enum(['activate', 'deactivate', 'set_category']),
  categoryTo: optionalText(40),
});
export type StoreItemBulkInput = z.infer<typeof StoreItemBulkInputSchema>;

// ── Purchase Orders (Phase 3) ────────────────────────────────────────────────
export const StorePoLineInputSchema = z.object({
  itemId: uuid,
  packageName: text(40).min(1, 'Select a package'),
  packageQty: quantity,
  qtyPackages: z.number({ message: 'Enter how many' }).int('Whole packages only').min(1, 'At least 1').max(100_000),
  expectedPrice: z.number().min(0).max(100_000_000).optional(),
});
export type StorePoLineInput = z.infer<typeof StorePoLineInputSchema>;

export const StorePoInputSchema = z.object({
  supplierId: uuid,
  clientRequestId,
  expectedDate: isoDate.optional().nullable(),
  notes: optionalText(500),
  lines: z.array(StorePoLineInputSchema).min(1, 'Add at least one item').max(200, 'Too many lines')
    .refine((ls) => new Set(ls.map((l) => l.itemId)).size === ls.length, 'An item appears twice'),
});
export type StorePoInput = z.infer<typeof StorePoInputSchema>;

/** An approved Reorder into one purchase order per supplier. */
export const StoreReorderToPoSchema = z.object({
  expectedDate: isoDate.optional().nullable(),
  lines: z.array(z.object({ itemId: uuid, supplierId: uuid })).min(1).max(200),
});
export type StoreReorderToPoInput = z.infer<typeof StoreReorderToPoSchema>;

export const StorePoTransitionSchema = z.object({
  action: z.enum(STORE_PO_ACTIONS),
  reason: optionalText(500),
});
export type StorePoTransitionInput = z.infer<typeof StorePoTransitionSchema>;

export const StoreSettingsSchema = z.object({
  name: text(80).min(1, 'Enter the store name'),
  openingDate: isoDate.optional().nullable(),
});
export type StoreSettingsInput = z.infer<typeof StoreSettingsSchema>;

/**
 * Commit payload for the item Excel import: the confirmed rows, each validated
 * as a full item plus the matched item id (null = create a new item). The
 * server re-validates with this — the preview is advisory, never trusted.
 */
export const StoreItemImportCommitSchema = z.object({
  rows: z
    .array(StoreItemInputSchema.extend({ id: z.string().uuid('Invalid id').nullable() }))
    .min(1, 'No rows to import')
    .max(2000, 'Too many rows in one import'),
});
export type StoreItemImportCommitInput = z.infer<typeof StoreItemImportCommitSchema>;
export type StoreItemImportCommitRow = StoreItemImportCommitInput['rows'][number];

const uniqueItems = (ls: Array<{ itemId: string }>) => new Set(ls.map((l) => l.itemId)).size === ls.length;

/** An order: supplier, package and price are the server's (the last ones used). */
export const StoreReorderInputSchema = z.object({
  note: optionalText(300),
  clientRequestId,
  lines: z
    .array(z.object({ itemId: uuid, packages: z.number({ message: 'Enter how many' }).int('Whole packages only').min(1, 'At least 1').max(100_000) }))
    .min(1, 'Choose at least one item')
    .max(200)
    .refine(uniqueItems, 'An item appears twice'),
});
export type StoreReorderInput = z.infer<typeof StoreReorderInputSchema>;

const countQty = z.number({ message: 'Enter 0 or more' }).min(0, 'Enter 0 or more').max(1_000_000).multipleOf(0.001, 'At most 3 decimal places');

/** A stock count. `systemQty` is what the keeper was shown while counting. */
export const StoreCountInputSchema = z.object({
  reason: optionalText(200),
  clientRequestId,
  lines: z
    .array(z.object({ itemId: uuid, countedQty: countQty, systemQty: countQty }))
    .min(1, 'Count at least one item')
    .max(1000)
    .refine(uniqueItems, 'An item appears twice'),
});
export type StoreCountInput = z.infer<typeof StoreCountInputSchema>;

export const StoreRequestDecisionSchema = z.object({
  decision: z.enum(['approved', 'rejected', 'cancelled']),
  note: optionalText(300),
}).refine((v) => v.decision !== 'rejected' || !!v.note?.trim(), { message: 'Give the Store a reason', path: ['note'] });
export type StoreRequestDecisionInput = z.infer<typeof StoreRequestDecisionSchema>;
