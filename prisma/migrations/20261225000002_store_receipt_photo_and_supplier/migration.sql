-- New Stock Receiving: a new supplier saved by name, and pictures on a receipt
-- (owner, 2026-12-25).
--
--   * The Store shares public.suppliers with WhatsApp Purchasing. A supplier the
--     Store adds may have no WhatsApp number, so the column becomes optional.
--     WhatsApp Purchasing still requires one in SupplierInputSchema and lists
--     only suppliers that have one. The CHECK on its format passes on NULL.
--   * Pictures use the shared attachments table under their own entity. Nothing
--     in this migration may USE the new value (it is not visible inside the
--     transaction that adds it); attachments.service.ts binds at run time.

alter table public.suppliers alter column whatsapp_number drop not null;

alter type public.attachment_entity add value if not exists 'store_receipt';
