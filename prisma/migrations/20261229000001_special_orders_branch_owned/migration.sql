-- Special Orders belong to the BRANCH that raised them.
--
-- Before: every Special Order line made a hidden row in `products` (the Admin
-- catalogue, and its stock-number sequence), Production's step added the units
-- to Production Stock, and the branch's verification moved them out again into
-- branch stock, to be rung up later at the till.
--
-- Now: the line's product lives in `branch_special_products`, numbered per
-- branch; Production's step only sends the order back to be verified; and the
-- branch's verification writes ONE sale to the branch's own sale record
-- (`orders`). Nothing here writes `products`, `production_stock`,
-- `production_stock_history`, `stock` or `stock_history`.
--
-- History is LINKED, never rewritten: past sale lines gain a Branch Product ID
-- beside the product they were sold as. The check at the end aborts the whole
-- migration if any figure in those tables moved.

-- One transaction, so a failed check leaves nothing behind.
begin;
set local search_path = public, app, extensions;

create temporary table so_before on commit drop as select
  (select count(*) from public.orders) as orders, (select coalesce(sum(grand_total), 0) from public.orders) as orders_total,
  (select count(*) from public.order_items) as lines, (select coalesce(sum(line_total), 0) from public.order_items) as lines_total,
  (select coalesce(sum(qty), 0) from public.order_items) as lines_qty,
  (select count(*) from public.products) as products, (select coalesce(sum(price), 0) from public.products) as products_price,
  (select count(*) from public.production_stock) as pool, (select coalesce(sum(balance), 0) from public.production_stock) as pool_balance,
  (select count(*) from public.production_stock_history) as pool_moves, (select coalesce(sum(delta), 0) from public.production_stock_history) as pool_delta,
  (select count(*) from public.stock) as stock, (select coalesce(sum(balance), 0) from public.stock) as stock_balance,
  (select count(*) from public.special_order_items) as so_lines, (select coalesce(sum(amount), 0) from public.special_order_items) as so_amount;

-- ---------------------------------------------------------------------------
-- The branch's own Special Order products
-- ---------------------------------------------------------------------------
create table public.branch_special_products (
  id                 uuid primary key default gen_random_uuid(),
  branch_id          uuid not null references public.branches(id) on delete restrict,
  -- 1, 2, 3 … within the branch.
  branch_seq         integer not null check (branch_seq > 0),
  -- The Product ID people read: <BRANCH>-SP-0001.
  product_code       text not null,
  name               text not null check (btrim(name) <> ''),
  description        text not null default '',
  unit_price         numeric(14,2) not null default 0 check (unit_price >= 0),
  -- A Special Order made before this migration was stocked and sold as this
  -- hidden catalogue row. Kept so those records still lead to it.
  legacy_product_id  uuid unique references public.products(id) on delete set null,
  created_by         uuid references public.users(id) on delete set null,
  created_by_name    text,
  created_at         timestamptz not null default now(),
  unique (branch_id, branch_seq),
  unique (product_code)
);

alter table public.special_order_items
  alter column product_id drop not null,
  add column branch_product_id uuid references public.branch_special_products(id) on delete restrict;
create unique index special_order_items_branch_product_key on public.special_order_items (branch_product_id) where branch_product_id is not null;

-- The sale a verification wrote. One per Special Order, always at its branch.
alter table public.special_orders add constraint special_orders_id_branch_key unique (id, branch_id);
alter table public.orders add column special_order_id uuid;
alter table public.orders add constraint orders_special_order_branch_fkey
  foreign key (special_order_id, branch_id) references public.special_orders (id, branch_id) on delete restrict;
create unique index orders_special_order_key on public.orders (special_order_id) where special_order_id is not null;

-- The code is a snapshot on the line, as product_name and category_name are.
alter table public.order_items
  add column branch_product_id uuid references public.branch_special_products(id) on delete restrict,
  add column branch_product_code text;
create index order_items_branch_product_idx on public.order_items (branch_product_id) where branch_product_id is not null;

create function app.new_branch_special_product(
  p_branch_id uuid, p_name text, p_description text, p_unit_price numeric, p_by uuid, p_by_name text, p_legacy uuid default null
) returns uuid language plpgsql set search_path = public, app as $$
declare
  v_slug text;
  v_seq  bigint;
  v_id   uuid;
begin
  select slug into v_slug from branches where id = p_branch_id;
  if not found then raise exception 'Branch not found' using errcode = 'foreign_key_violation'; end if;
  -- One counter per branch. The upsert locks its row, so two orders raised at
  -- once can never be given the same number.
  insert into counters (id, count) values ('special_product:' || p_branch_id, 1)
  on conflict (id) do update set count = counters.count + 1
  returning count into v_seq;
  insert into branch_special_products (branch_id, branch_seq, product_code, name, description, unit_price, legacy_product_id, created_by, created_by_name)
  values (p_branch_id, v_seq, upper(v_slug) || '-SP-' || lpad(v_seq::text, greatest(4, length(v_seq::text)), '0'),
          p_name, coalesce(p_description, ''), p_unit_price, p_legacy, p_by, p_by_name)
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------------
-- Raise / correct
-- ---------------------------------------------------------------------------
create function app.special_order_items_problem(p_items jsonb) returns text language plpgsql immutable as $$
declare r record;
begin
  if jsonb_typeof(coalesce(p_items, '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p_items, '[]'::jsonb)) = 0 then
    return 'A Special Order needs at least one item.';
  end if;
  for r in select o from jsonb_array_elements(p_items) as t(o) loop
    if btrim(coalesce(r.o->>'name', '')) = '' then return 'Please enter the item name.'; end if;
    if jsonb_typeof(r.o->'qty') is distinct from 'number' or (r.o->>'qty')::numeric <= 0 then return 'Please enter quantity.'; end if;
    if jsonb_typeof(r.o->'amount') is distinct from 'number' then return 'Please enter the Special Order amount.'; end if;
    if (r.o->>'amount')::numeric < 0 then return 'The Special Order amount cannot be negative.'; end if;
  end loop;
  return null;
end $$;

create or replace function public.create_special_order(p_branch_id uuid, p_branch_name text, p_business_date date, p_created_by uuid, p_created_by_name text, p_items jsonb, p_required_date date default null) returns jsonb
    language plpgsql
    as $$
declare
  v_id      uuid;
  v_number  text;
  v_problem text := app.special_order_items_problem(p_items);
  v_item_id uuid;
  v_items   jsonb := '[]'::jsonb;
  r         record;
begin
  if p_branch_id is null then
    return jsonb_build_object('status', 'invalid', 'error', 'No branch assigned to this account');
  end if;
  if v_problem is not null then return jsonb_build_object('status', 'invalid', 'error', v_problem); end if;

  insert into special_orders (branch_id, branch_name, business_date, required_date, status, created_by, created_by_name)
  values (p_branch_id, p_branch_name, p_business_date, p_required_date, 'pending', p_created_by, p_created_by_name)
  returning id, order_number into v_id, v_number;

  for r in
    select btrim(o->>'name') as name, (o->>'qty')::numeric as qty, (o->>'amount')::numeric as amount,
           btrim(coalesce(o->>'description', '')) as description, ord::integer as line_no
      from jsonb_array_elements(p_items) with ordinality as t(o, ord) order by ord
  loop
    insert into special_order_items (special_order_id, branch_product_id, item_name, qty, amount, description, line_no)
    values (v_id, app.new_branch_special_product(p_branch_id, r.name, r.description, round(r.amount / r.qty, 2), p_created_by, p_created_by_name),
            r.name, r.qty, r.amount, r.description, r.line_no)
    returning id into v_item_id;
    v_items := v_items || jsonb_build_object('id', v_item_id, 'lineNo', r.line_no);
  end loop;

  return jsonb_build_object('status', 'ok', 'id', v_id, 'orderNumber', v_number, 'items', v_items);
end;
$$;

-- The branch corrects an order Production has not acted on yet. A row sent with
-- its itemId keeps its Product ID and its photo; a row without one is new; a row
-- left out is removed.
create function public.update_special_order(p_order_id uuid, p_branch_id uuid, p_by uuid, p_by_name text, p_items jsonb, p_required_date date default null) returns jsonb
    language plpgsql
    as $$
declare
  v_branch  uuid;
  v_status  branch_production_order_status;
  v_problem text := app.special_order_items_problem(p_items);
  v_product uuid;
  v_line    integer;
  r         record;
begin
  select branch_id, status into v_branch, v_status from special_orders where id = p_order_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if p_branch_id is null or v_branch <> p_branch_id then return jsonb_build_object('status', 'forbidden'); end if;
  if v_status <> 'pending' then return jsonb_build_object('status', 'invalid_status', 'current', v_status); end if;
  if v_problem is not null then return jsonb_build_object('status', 'invalid', 'error', v_problem); end if;
  if exists (select 1 from jsonb_array_elements(p_items) o
              where nullif(o->>'itemId', '') is not null
                and not exists (select 1 from special_order_items i where i.id = (o->>'itemId')::uuid and i.special_order_id = p_order_id))
     or (select count(*) <> count(distinct o->>'itemId') from jsonb_array_elements(p_items) o where nullif(o->>'itemId', '') is not null) then
    return jsonb_build_object('status', 'invalid', 'error', 'One of the items is not on this Special Order. Reload and try again.');
  end if;

  delete from special_order_items i
   where i.special_order_id = p_order_id
     and not exists (select 1 from jsonb_array_elements(p_items) o where nullif(o->>'itemId', '')::uuid = i.id);
  select coalesce(max(line_no), 0) into v_line from special_order_items where special_order_id = p_order_id;

  for r in
    select nullif(o->>'itemId', '')::uuid as item_id, btrim(o->>'name') as name, (o->>'qty')::numeric as qty,
           (o->>'amount')::numeric as amount, btrim(coalesce(o->>'description', '')) as description
      from jsonb_array_elements(p_items) with ordinality as t(o, ord) order by ord
  loop
    if r.item_id is null then
      v_line := v_line + 1;
      insert into special_order_items (special_order_id, branch_product_id, item_name, qty, amount, description, line_no)
      values (p_order_id, app.new_branch_special_product(v_branch, r.name, r.description, round(r.amount / r.qty, 2), p_by, p_by_name),
              r.name, r.qty, r.amount, r.description, v_line);
    else
      update special_order_items set item_name = r.name, qty = r.qty, amount = r.amount, description = r.description
       where id = r.item_id returning branch_product_id into v_product;
      update branch_special_products set name = r.name, description = r.description, unit_price = round(r.amount / r.qty, 2)
       where id = v_product;
    end if;
  end loop;

  update special_orders set required_date = p_required_date where id = p_order_id;
  return jsonb_build_object('status', 'ok');
end;
$$;

-- ---------------------------------------------------------------------------
-- Production sends it to the branch to verify. No stock.
-- ---------------------------------------------------------------------------
create or replace function public.prepare_special_order(p_order_id uuid, p_by uuid, p_by_name text, p_items jsonb default '[]'::jsonb, p_business_date date default null) returns jsonb
    language plpgsql
    as $$
declare
  v_branch uuid;
  v_number text;
  v_status branch_production_order_status;
  v_low    numeric;
  v_high   numeric;
begin
  select branch_id, order_number, status into v_branch, v_number, v_status
    from special_orders where id = p_order_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_status <> 'pending' then return jsonb_build_object('status', 'invalid_status', 'current', v_status); end if;

  select min(q), max(q) into v_low, v_high from (
    select coalesce((select (o->>'preparedQty')::numeric from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) o
                      where (o->>'itemId')::uuid = i.id limit 1), i.qty) as q
      from special_order_items i where i.special_order_id = p_order_id) x;
  if v_low < 0 then
    return jsonb_build_object('status', 'invalid', 'error', 'Prepared quantity cannot be negative.');
  end if;
  if coalesce(v_high, 0) = 0 then
    return jsonb_build_object('status', 'invalid', 'error', 'Enter the quantity prepared for at least one item.');
  end if;

  update special_order_items i
     set prepared_qty = coalesce((select (o->>'preparedQty')::numeric from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) o
                                   where (o->>'itemId')::uuid = i.id limit 1), i.qty)
   where i.special_order_id = p_order_id;
  update special_orders
     set status = 'awaiting_verification', prepared_by = p_by, prepared_by_name = p_by_name, prepared_at = now()
   where id = p_order_id;
  return jsonb_build_object('status', 'ok', 'branchId', v_branch, 'orderNumber', v_number);
end;
$$;

-- ---------------------------------------------------------------------------
-- The branch verifies: the order is settled and its sale is written, together.
-- ---------------------------------------------------------------------------
drop function public.verify_special_order(uuid, uuid, uuid, text, jsonb, date);
create function public.verify_special_order(p_order_id uuid, p_branch_id uuid, p_by uuid, p_by_name text, p_payment_method payment_method, p_items jsonb default '[]'::jsonb, p_business_date date default null, p_tax_rate numeric default 0) returns jsonb
    language plpgsql
    as $$
declare
  v_branch      uuid;
  v_branch_name text;
  v_number      text;
  v_status      branch_production_order_status;
  v_date        date := coalesce(p_business_date, app.karachi_business_date());
  v_wanted      numeric;
  v_subtotal    numeric;
  v_tax         numeric;
  v_sale_id     uuid;
  v_sale_number text;
  r             record;
begin
  select branch_id, branch_name, status, order_number into v_branch, v_branch_name, v_status, v_number
    from special_orders where id = p_order_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if p_branch_id is null or v_branch <> p_branch_id then return jsonb_build_object('status', 'forbidden'); end if;
  if v_status = 'approved' then
    select order_number into v_sale_number from orders where special_order_id = p_order_id;
    return jsonb_build_object('status', 'already_verified', 'orderNumber', v_number, 'saleNumber', v_sale_number);
  end if;
  if v_status <> 'awaiting_verification' then
    return jsonb_build_object('status', 'invalid_status', 'current', v_status);
  end if;
  if not exists (select 1 from attachments where entity = 'special_order_verification' and entity_id = p_order_id) then
    return jsonb_build_object('status', 'photo_required');
  end if;
  if p_payment_method is null or p_payment_method = 'staff' then
    return jsonb_build_object('status', 'invalid', 'error', 'Choose the payment method.');
  end if;

  -- Every quantity is checked before anything is written.
  for r in
    select i.id, i.item_name, coalesce(i.prepared_qty, i.qty) as prepared,
           (select (o->>'receivedQty')::numeric from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) o
             where (o->>'itemId')::uuid = i.id limit 1) as wanted
      from special_order_items i where i.special_order_id = p_order_id
  loop
    v_wanted := coalesce(r.wanted, r.prepared);
    if v_wanted < 0 then
      return jsonb_build_object('status', 'invalid', 'error', 'Received quantity cannot be negative.');
    end if;
    if v_wanted > r.prepared then
      return jsonb_build_object('status', 'invalid', 'error',
        'Received quantity for ' || r.item_name || ' cannot be more than the ' || trim(to_char(r.prepared, 'FM999999990.###'), '.') || ' prepared.');
    end if;
  end loop;

  update special_order_items i
     set verified_qty = coalesce((select (o->>'receivedQty')::numeric from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) o
                                   where (o->>'itemId')::uuid = i.id limit 1), i.prepared_qty, i.qty)
   where i.special_order_id = p_order_id;
  update special_orders
     set status = 'approved',
         verified_by = p_by, verified_by_name = p_by_name, verified_at = now(),
         approved_by = p_by, approved_by_name = p_by_name, approved_at = now()
   where id = p_order_id;

  -- Nothing arrived: the order is closed and there is no sale to record.
  if exists (select 1 from special_order_items where special_order_id = p_order_id and verified_qty > 0) then
    -- `amount` is agreed for the row as ordered; fewer received is that share of it.
    select sum(round(amount * verified_qty / qty, 2)) into v_subtotal
      from special_order_items where special_order_id = p_order_id and verified_qty > 0;
    v_tax := round(v_subtotal * coalesce(p_tax_rate, 0), 2);

    -- orders_special_order_key allows one sale per Special Order, ever.
    insert into orders (order_number, branch_id, branch_name, customer_name, customer_phone, customer_address, subtotal, discount_total,
      delivery_charges, tax_rate, tax_amount, grand_total, payment_method, status, notes, created_by, created_by_name, business_date, special_order_id)
    values (next_order_number(), v_branch, v_branch_name, 'Walking Customer', '', '', v_subtotal, 0,
      0, coalesce(p_tax_rate, 0), v_tax, v_subtotal + v_tax, p_payment_method, 'delivered', 'Special Order ' || v_number, p_by, p_by_name, v_date, p_order_id)
    returning id, order_number into v_sale_id, v_sale_number;

    -- product_id stays null: this product is the branch's, not the catalogue's.
    insert into order_items (order_id, product_id, product_name, category_name, unit_price, qty, discount, line_total, line_no, branch_product_id, branch_product_code)
    select v_sale_id, null, i.item_name, 'Special Order', round(i.amount / i.qty, 2), i.verified_qty, 0,
           round(i.amount * i.verified_qty / i.qty, 2), row_number() over (order by i.line_no), p.id, p.product_code
      from special_order_items i join branch_special_products p on p.id = i.branch_product_id
     where i.special_order_id = p_order_id and i.verified_qty > 0;
  end if;

  return jsonb_build_object('status', 'ok', 'branchId', v_branch, 'orderNumber', v_number,
    'saleId', v_sale_id, 'saleNumber', v_sale_number, 'saleTotal', v_subtotal + v_tax,
    'items', (select jsonb_agg(jsonb_build_object('itemId', i.id, 'itemName', i.item_name, 'requestedQty', i.qty,
                'preparedQty', coalesce(i.prepared_qty, i.qty), 'verifiedQty', i.verified_qty) order by i.line_no)
                from special_order_items i where i.special_order_id = p_order_id));
end;
$$;

-- Finished orders verified before migration 145, by moving stock. None is left,
-- and nothing can become one.
drop function public.approve_special_order(uuid, uuid, text, date);

-- ---------------------------------------------------------------------------
-- History: link each past Special Order line, and each sale of it, to a Branch
-- Product ID at the branch that raised the order.
-- ---------------------------------------------------------------------------
do $$
declare r record; v_product uuid;
begin
  for r in
    select i.id, i.product_id, i.item_name, i.description, i.qty, i.amount, o.branch_id, o.created_by, o.created_by_name, o.submitted_at
      from public.special_order_items i join public.special_orders o on o.id = i.special_order_id
     where i.branch_product_id is null order by o.submitted_at, o.order_number, i.line_no
  loop
    v_product := app.new_branch_special_product(r.branch_id, r.item_name, r.description, round(r.amount / r.qty, 2), r.created_by, r.created_by_name, r.product_id);
    update public.branch_special_products set created_at = r.submitted_at where id = v_product;
    update public.special_order_items set branch_product_id = v_product where id = r.id;
  end loop;
end $$;

alter table public.special_order_items alter column branch_product_id set not null;

-- Only a sale made at the owning branch is linked. One made anywhere else would
-- be left exactly as it is, for the review list below.
update public.order_items oi
   set branch_product_id = p.id, branch_product_code = p.product_code
  from public.orders o, public.branch_special_products p
 where o.id = oi.order_id and p.legacy_product_id = oi.product_id and p.branch_id = o.branch_id;

-- An older Special Order item still in branch stock is sold at the till as
-- before; its line is given the Branch Product ID as it is written.
create function app.stamp_branch_special_product() returns trigger language plpgsql set search_path = public, app as $$
begin
  if new.branch_product_id is null and new.product_id is not null then
    select p.id, p.product_code into new.branch_product_id, new.branch_product_code
      from branch_special_products p join orders o on o.id = new.order_id and o.branch_id = p.branch_id
     where p.legacy_product_id = new.product_id;
  end if;
  return new;
end $$;
create trigger order_items_branch_special_product before insert on public.order_items
  for each row execute function app.stamp_branch_special_product();

-- What could not be tied to a branch with certainty, and is left untouched.
create view public.special_order_review with (security_invoker = true) as
  select 'product_without_order'::text as reason, p.id as product_id, p.name, null::uuid as order_id, null::text as order_number,
         'A special item with no Special Order behind it, so no owning branch is recorded.'::text as detail
    from public.products p
   where p.is_special and not exists (select 1 from public.branch_special_products b where b.legacy_product_id = p.id)
  union all
  select 'sale_at_other_branch', oi.product_id, oi.product_name, o.id, o.order_number,
         'Sold at a branch other than the one that raised the Special Order.'
    from public.order_items oi join public.orders o on o.id = oi.order_id join public.branch_special_products b on b.legacy_product_id = oi.product_id
   where oi.branch_product_id is null
  union all
  select 'left_in_production_stock', s.product_id, s.product_name, null, null,
         'Prepared under the old workflow and never received by the branch: ' || trim(to_char(s.balance, 'FM999999990.###'), '.') || ' still in Production Stock.'
    from public.production_stock s join public.products p on p.id = s.product_id
   where p.is_special and s.balance <> 0;

-- ---------------------------------------------------------------------------
-- Sale corrections keep the Branch Product ID (Support Center → edit sale).
-- Otherwise unchanged from the baseline.
-- ---------------------------------------------------------------------------
create or replace function public.edit_sale_items(p_order_id uuid, p_items jsonb, p_business_date date) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
declare
  v_branch_id    uuid;
  v_customer_id  uuid;
  v_tax_rate     numeric;
  v_delivery     numeric;
  v_old_grand    numeric;
  v_subtotal     numeric := 0;
  v_discount     numeric := 0;
  v_tax_amount   numeric;
  v_grand_total  numeric;
  v_shortfalls   jsonb := '[]'::jsonb;
  v_balances     jsonb := '{}'::jsonb;
  v_edit_ref     text;
  v_before       numeric;
  v_after        numeric;
  v_delta        numeric;
  v_branch_products jsonb;
  r              record;
begin
  -- Lock the order; capture the components we keep (tax_rate, delivery) and the
  -- values we reconcile afterward (customer, old grand total).
  select branch_id, customer_id, tax_rate, delivery_charges, grand_total
    into v_branch_id, v_customer_id, v_tax_rate, v_delivery, v_old_grand
    from orders
   where id = p_order_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ── Pass 1: lock each affected product's stock row (product_id order) and
  -- validate that no line increase would overdraw the branch balance. ─────────
  for r in
    with old_q as (
      select product_id, min(product_name) as product_name, sum(qty) as qty
        from order_items
       where order_id = p_order_id and product_id is not null
       group by product_id
    ),
    new_q as (
      select (i->>'productId')::uuid as product_id,
             min(i->>'productName')  as product_name,
             sum((i->>'qty')::numeric) as qty
        from jsonb_array_elements(p_items) as i
       where nullif(i->>'productId', '') is not null
       group by 1
    )
    select coalesce(o.product_id, n.product_id)     as product_id,
           coalesce(n.product_name, o.product_name) as product_name,
           coalesce(o.qty, 0)                       as old_qty,
           coalesce(n.qty, 0)                       as new_qty
      from old_q o
      full outer join new_q n on o.product_id = n.product_id
     order by 1
  loop
    select balance into v_before from stock
     where branch_id = v_branch_id and product_id = r.product_id
     for update;
    if not found then v_before := 0; end if;

    -- Net change applied to balance = old_qty - new_qty. If that drives the
    -- balance negative, the correction is trying to "sell" more than exists.
    if v_before + (r.old_qty - r.new_qty) < 0 then
      v_shortfalls := v_shortfalls || jsonb_build_object(
        'productId',   r.product_id,
        'productName', r.product_name,
        'requested',   r.new_qty,
        'available',   v_before + r.old_qty   -- what would be sellable after un-selling the old line
      );
    end if;
  end loop;

  if jsonb_array_length(v_shortfalls) > 0 then
    return jsonb_build_object('status', 'insufficient', 'shortfalls', v_shortfalls);
  end if;

  -- ── Apply stock deltas + append the compensating ledger rows ────────────────
  -- Runs BEFORE order_items is replaced, so old_qty still reads the current lines.
  v_edit_ref := p_order_id::text || ':edit:' || gen_random_uuid()::text;

  for r in
    with old_q as (
      select product_id, min(product_name) as product_name, sum(qty) as qty
        from order_items
       where order_id = p_order_id and product_id is not null
       group by product_id
    ),
    new_q as (
      select (i->>'productId')::uuid as product_id,
             min(i->>'productName')  as product_name,
             sum((i->>'qty')::numeric) as qty
        from jsonb_array_elements(p_items) as i
       where nullif(i->>'productId', '') is not null
       group by 1
    )
    select coalesce(o.product_id, n.product_id)     as product_id,
           coalesce(n.product_name, o.product_name) as product_name,
           coalesce(o.qty, 0)                       as old_qty,
           coalesce(n.qty, 0)                       as new_qty
      from old_q o
      full outer join new_q n on o.product_id = n.product_id
     order by 1
  loop
    v_delta := r.old_qty - r.new_qty;   -- +restores stock, -takes more
    continue when v_delta = 0;

    insert into stock (branch_id, product_id, product_name, balance)
    values (v_branch_id, r.product_id, r.product_name, v_delta)
    on conflict (branch_id, product_id) do update
       set balance = stock.balance + v_delta,
           product_name = coalesce(excluded.product_name, stock.product_name)
    returning balance into v_after;

    insert into stock_history (branch_id, product_id, product_name, type, delta, balance_after, ref_id, business_date)
    values (v_branch_id, r.product_id, r.product_name, 'adjustment', v_delta, v_after, v_edit_ref, p_business_date);

    v_balances := v_balances || jsonb_build_object(
      r.product_id::text,
      jsonb_build_object('productName', r.product_name, 'delta', v_delta, 'after', v_after)
    );
  end loop;

  -- ── Replace the line items ──────────────────────────────────────────────────
  -- A Special Order line keeps its Branch Product ID through a correction.
  select coalesce(jsonb_agg(jsonb_build_object('name', product_name, 'product', product_id,
           'id', branch_product_id, 'code', branch_product_code) order by line_no), '[]'::jsonb)
    into v_branch_products
    from order_items where order_id = p_order_id and branch_product_id is not null;

  delete from order_items where order_id = p_order_id;

  insert into order_items (
    order_id, product_id, product_name, category_id, category_name,
    unit_price, qty, discount, line_total, line_no
  )
  select
    p_order_id,
    nullif(i.value->>'productId', '')::uuid,
    i.value->>'productName',
    nullif(i.value->>'categoryId', '')::uuid,
    i.value->>'categoryName',
    (i.value->>'unitPrice')::numeric,
    (i.value->>'qty')::numeric,
    coalesce((i.value->>'discount')::numeric, 0),
    (i.value->>'unitPrice')::numeric * (i.value->>'qty')::numeric - coalesce((i.value->>'discount')::numeric, 0),
    i.ordinality::integer
  from jsonb_array_elements(p_items) with ordinality as i;

  update order_items oi
     set branch_product_id = (b->>'id')::uuid, branch_product_code = b->>'code'
    from jsonb_array_elements(v_branch_products) as b
   where oi.order_id = p_order_id and oi.branch_product_id is null
     and oi.product_name = b->>'name' and oi.product_id is not distinct from (b->>'product')::uuid;

  -- ── Recompute order totals from the new lines (mirrors migration 03) ─────────
  select coalesce(sum(line_total), 0), coalesce(sum(discount), 0)
    into v_subtotal, v_discount
    from order_items where order_id = p_order_id;

  v_tax_amount  := round(v_subtotal * coalesce(v_tax_rate, 0), 2);
  v_grand_total := v_subtotal + coalesce(v_delivery, 0) + v_tax_amount;

  update orders
     set subtotal       = v_subtotal,
         discount_total = v_discount,
         tax_amount     = v_tax_amount,
         grand_total    = v_grand_total,
         updated_at     = now()
   where id = p_order_id;

  -- Keep the customer's lifetime spend consistent (order count is unchanged — this
  -- is a correction, not a new order). Walk-in sales have no customer row.
  if v_customer_id is not null then
    update customers
       set total_spent = total_spent + (v_grand_total - v_old_grand)
     where id = v_customer_id;
  end if;

  return jsonb_build_object(
    'status',     'ok',
    'orderId',    p_order_id,
    'subtotal',   v_subtotal,
    'grandTotal', v_grand_total,
    'balances',   v_balances
  );
end;
$$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.branch_special_products to service_role;
    grant select on public.special_order_review to service_role;
    grant execute on all functions in schema app to service_role;
    grant execute on function public.update_special_order(uuid, uuid, uuid, text, jsonb, date),
      public.verify_special_order(uuid, uuid, uuid, text, payment_method, jsonb, date, numeric) to service_role;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Reconcile: every count and total is what it was, or nothing is applied.
-- ---------------------------------------------------------------------------
do $$
declare b record;
begin
  select * into b from so_before;
  if (b.orders, b.orders_total) is distinct from (select (count(*), coalesce(sum(grand_total), 0)) from public.orders) then raise exception 'Special Order migration: sales changed'; end if;
  if (b.lines, b.lines_total, b.lines_qty) is distinct from (select (count(*), coalesce(sum(line_total), 0), coalesce(sum(qty), 0)) from public.order_items) then raise exception 'Special Order migration: sale lines changed'; end if;
  if (b.products, b.products_price) is distinct from (select (count(*), coalesce(sum(price), 0)) from public.products) then raise exception 'Special Order migration: Admin items changed'; end if;
  if (b.pool, b.pool_balance) is distinct from (select (count(*), coalesce(sum(balance), 0)) from public.production_stock) then raise exception 'Special Order migration: Production Stock changed'; end if;
  if (b.pool_moves, b.pool_delta) is distinct from (select (count(*), coalesce(sum(delta), 0)) from public.production_stock_history) then raise exception 'Special Order migration: Production movements changed'; end if;
  if (b.stock, b.stock_balance) is distinct from (select (count(*), coalesce(sum(balance), 0)) from public.stock) then raise exception 'Special Order migration: branch stock changed'; end if;
  if (b.so_lines, b.so_amount) is distinct from (select (count(*), coalesce(sum(amount), 0)) from public.special_order_items) then raise exception 'Special Order migration: Special Orders changed'; end if;
  if exists (select 1 from public.special_order_items i join public.special_orders o on o.id = i.special_order_id
               join public.branch_special_products p on p.id = i.branch_product_id where p.branch_id <> o.branch_id) then
    raise exception 'Special Order migration: a product landed at the wrong branch';
  end if;
end $$;

commit;
