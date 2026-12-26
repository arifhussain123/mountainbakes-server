-- Notification types for the Store's orders and stock counts. On a migration of
-- its own because an enum value cannot be used in the transaction that adds it.

alter type public.notification_type add value if not exists 'store_reorder'; -- an order was sent (→ Admin) or decided (→ the sender)
alter type public.notification_type add value if not exists 'store_count';   -- a stock count was sent (→ Admin) or decided (→ the sender)
