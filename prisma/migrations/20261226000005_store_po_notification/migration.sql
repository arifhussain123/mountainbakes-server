-- Purchase orders tell Admin and the Store about a decision. In a migration of
-- its own because an enum value cannot be used in the transaction that adds it.
alter type public.notification_type add value if not exists 'store_purchase_order';
