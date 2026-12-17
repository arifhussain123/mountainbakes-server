-- Loan payments get a voucher in the finance ledger (next migration). Their
-- source type goes in on its own: an enum value added in a transaction cannot
-- be used in that same transaction, and the next migration posts vouchers.
alter type public.finance_ledger_source add value if not exists 'loan_payment';
