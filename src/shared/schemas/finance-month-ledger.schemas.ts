import { z } from 'zod';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be YYYY-MM');

export const SetMonthOpeningSchema = z.object({
  month,
  amount: z.number().finite().min(-999_999_999_999).max(999_999_999_999),
  remarks: z.string().max(500).nullish(),
  /** Required (server-side) when changing an opening that is already approved. */
  reason: z.string().max(500).nullish(),
  approve: z.boolean().default(false),
});

export const MonthOnlySchema = z.object({ month });

export const ReopenMonthSchema = z.object({
  month,
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters').max(500),
});

export type SetMonthOpeningInput = z.infer<typeof SetMonthOpeningSchema>;
export type ReopenMonthInput = z.infer<typeof ReopenMonthSchema>;

/** Soft-delete branch income approvals still pending (Pending Approvals' Delete). */
export const DeletePendingBranchIncomeSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters').max(500),
});
