-- Dry Items Store: how long stock will last, orders, and stock counts.
--
--   store_plan      reads only: use per day, days left, what expires soon, and
--                   how much to order.
--   store_reorders  what the Store wants to buy. Admin approves or rejects.
--                   An order never moves stock; receiving does.
--   store_counts    what the Store found on the shelf. Stock changes only when
--                   Admin approves, through store_adjust_stock, so every
--                   correction is an ordinary ADJ- entry in the ledger.
--
-- Additive only. Nothing here touches a finance table or function.

alter table public.store_audit_events drop constraint if exists store_audit_events_entity_check;
alter table public.store_audit_events add constraint store_audit_events_entity_check
  check (entity in ('item', 'price', 'receipt', 'demand', 'issue', 'adjustment', 'account', 'settings', 'query', 'reorder', 'count'));

create table public.store_reorders (
  id                 uuid primary key default gen_random_uuid(),
  order_no           text not null unique default app.next_store_number('store_reorder', 'ORD'),
  store_id           uuid not null references public.store_departments (id) on delete restrict,
  order_date         date not null,
  status             text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  note               text,
  total_amount       numeric(14,2) not null default 0,
  client_request_id  uuid unique,
  created_by         uuid references public.users (id) on delete set null,
  created_by_name    text,
  created_at         timestamptz not null default now(),
  decided_by         uuid references public.users (id) on delete set null,
  decided_by_name    text,
  decided_at         timestamptz,
  decision_note      text
);
create index store_reorders_date_idx on public.store_reorders (order_date desc, created_at desc);

create table public.store_reorder_items (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid not null references public.store_reorders (id) on delete cascade,
  line_no            integer not null,
  item_id            uuid not null references public.store_items (id) on delete restrict,
  item_name          text not null,
  unit               text not null,
  supplier_name      text,
  package_name       text not null,
  package_qty        numeric(14,3) not null check (package_qty > 0),
  packages           integer not null check (packages >= 1),
  -- The last price paid, or Price Control's. Null: no price is known yet.
  price              numeric(14,2),
  amount             numeric(14,2) not null default 0,
  unique (order_id, item_id)
);
create index store_reorder_items_item_idx on public.store_reorder_items (item_id);

create table public.store_counts (
  id                 uuid primary key default gen_random_uuid(),
  count_no           text not null unique default app.next_store_number('store_count', 'CNT'),
  store_id           uuid not null references public.store_departments (id) on delete restrict,
  count_date         date not null,
  status             text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  reason             text,
  client_request_id  uuid unique,
  created_by         uuid references public.users (id) on delete set null,
  created_by_name    text,
  created_at         timestamptz not null default now(),
  decided_by         uuid references public.users (id) on delete set null,
  decided_by_name    text,
  decided_at         timestamptz,
  decision_note      text
);
create index store_counts_date_idx on public.store_counts (count_date desc, created_at desc);

create table public.store_count_items (
  id                 uuid primary key default gen_random_uuid(),
  count_id           uuid not null references public.store_counts (id) on delete cascade,
  line_no            integer not null,
  item_id            uuid not null references public.store_items (id) on delete restrict,
  item_name          text not null,
  unit               text not null,
  system_qty         numeric(14,3) not null check (system_qty >= 0),
  counted_qty        numeric(14,3) not null check (counted_qty >= 0),
  -- counted − system, at what the stock cost.
  diff_value         numeric(14,2) not null default 0,
  adjustment_id      uuid references public.store_adjustments (id) on delete restrict,
  unique (count_id, item_id)
);
create index store_count_items_item_idx on public.store_count_items (item_id);

-- ---------------------------------------------------------------------------
-- The plan
-- ---------------------------------------------------------------------------

-- One row per active item. Use per day is what was issued to Production in the
-- last 14 days (or since the item first moved, when that is sooner). Stock that
-- is already promised to an approved demand is not counted as left.
create function app.store_plan_rows(p_day date) returns table (
  item_id uuid, item_no text, item_code text, name text, category text, base_unit text,
  available_qty numeric, committed numeric, min_stock numeric, daily_use numeric, days_left numeric,
  on_order_qty numeric, supplier_name text, package_name text, package_qty numeric, price numeric,
  previous_price numeric, last_received_on date, suggested_packages integer
)
  language sql stable as $$
  with base as (
    select i.*, app.store_committed(i.id) as committed_now,
           coalesce(u.used, 0) / greatest(1, least(14, p_day - f.first_day + 1)) as per_day
      from public.store_items i
      left join lateral (
        select -sum(m.qty_delta) as used from public.store_movements m
         where m.item_id = i.id and m.type = 'issue' and m.business_date > p_day - 14 and m.business_date <= p_day
      ) u on true
      left join lateral (
        select coalesce(min(m.business_date), p_day) as first_day from public.store_movements m where m.item_id = i.id
      ) f on true
     where i.status = 'active'
  ), enriched as (
    select b.*, greatest(b.available_qty - b.committed_now, 0) as free_qty,
           coalesce(o.qty, 0) as ordered, l.supplier_name as last_supplier,
           coalesce(l.package_name, p.package_name, b.purchase_unit) as pkg_name,
           coalesce(l.package_qty, p.package_qty, b.conversion_qty) as pkg_qty,
           coalesce(l.price_per_package, p.price) as pkg_price,
           l.received_at as last_day, l.created_at as last_created, l.package_name as lpn, l.package_qty as lpq
      from base b
      left join lateral (
        select r.supplier_name, x.package_name, x.package_qty, x.price_per_package, x.received_at, x.created_at
          from public.store_batches x join public.store_receipts r on r.id = x.receipt_id
         where x.item_id = b.id and x.source = 'receipt'
         order by x.received_at desc, x.created_at desc limit 1
      ) l on true
      left join lateral (
        select q.package_name, q.package_qty, q.price from public.store_item_prices q
         where q.item_id = b.id and app.store_price_state(q, p_day) = 'active'
         order by q.package_qty desc, q.effective_from desc limit 1
      ) p on true
      -- Still to come: sent or approved in the last 30 days, and nothing of the
      -- item received since.
      left join lateral (
        select sum(oi.packages * oi.package_qty) as qty
          from public.store_reorder_items oi join public.store_reorders ro on ro.id = oi.order_id
         where oi.item_id = b.id and ro.status in ('pending', 'approved') and ro.order_date > p_day - 30
           and not exists (select 1 from public.store_batches x
                            where x.item_id = b.id and x.source = 'receipt' and x.created_at > ro.created_at)
      ) o on true
  )
  select e.id, e.item_no, e.item_code, e.name, e.category, e.base_unit,
         e.available_qty, e.committed_now, e.min_stock, round(e.per_day, 3),
         case when e.per_day > 0 then floor(e.free_qty / e.per_day) end,
         e.ordered, e.last_supplier, e.pkg_name, e.pkg_qty, e.pkg_price,
         (select x.price_per_package from public.store_batches x
           where x.item_id = e.id and x.source = 'receipt' and x.package_name = e.lpn and x.package_qty = e.lpq
             and (x.received_at, x.created_at) < (e.last_day, e.last_created)
           order by x.received_at desc, x.created_at desc limit 1),
         e.last_day::date,
         -- Enough for 14 days on top of the low-stock level, in whole packages.
         greatest(0, ceil((e.per_day * 14 + e.min_stock - e.free_qty - e.ordered) / e.pkg_qty))::integer
    from enriched e;
  $$;

create function public.store_plan(p_day date) returns jsonb
  language sql stable as $$
  select jsonb_build_object(
    'items', (select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.days_left nulls last, lower(t.name)), '[]'::jsonb)
                from app.store_plan_rows(p_day) t),
    'expiring', (select coalesce(jsonb_agg(row_to_json(x)::jsonb order by x.expiry_date, x.batch_no), '[]'::jsonb) from (
        select b.id, b.batch_no, b.item_id, i.name as item_name, i.base_unit, b.remaining_qty, b.expiry_date,
               b.expiry_date - p_day as days_left, round(b.remaining_qty * b.unit_cost, 2) as value
          from public.store_batches b join public.store_items i on i.id = b.item_id
         where b.remaining_qty > 0 and b.expiry_date is not null and b.expiry_date <= p_day + 30) x),
    'last_count_date', (select max(count_date) from public.store_counts where status in ('pending', 'approved')),
    'pending_reorders', (select count(*) from public.store_reorders where status = 'pending'),
    'pending_counts', (select count(*) from public.store_counts where status = 'pending')
  );
  $$;

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------

create function app.store_reorder_json(p_id uuid) returns jsonb
  language sql stable as $$
  select to_jsonb(o) || jsonb_build_object('lines',
    (select coalesce(jsonb_agg(to_jsonb(l) order by l.line_no), '[]'::jsonb) from public.store_reorder_items l where l.order_id = o.id))
    from public.store_reorders o where o.id = p_id;
  $$;

create function public.store_list_reorders(p_limit integer, p_offset integer) returns jsonb
  language sql stable as $$
  select jsonb_build_object(
    'total', (select count(*) from public.store_reorders),
    'rows', (select coalesce(jsonb_agg(app.store_reorder_json(t.id) order by t.created_at desc), '[]'::jsonb) from (
      select id, created_at from public.store_reorders order by created_at desc limit p_limit offset p_offset) t));
  $$;

-- The Store chooses the item and how many packages. Supplier, package and price
-- are the last ones used, so an order cannot carry a made-up price.
create function public.store_send_reorder(p_actor_id uuid, p_actor_name text, p_actor_role text, p_input jsonb) returns jsonb
  language plpgsql as $$
  declare
    v_store  public.store_departments%rowtype := app.store_the_store();
    v_today  date := app.karachi_business_date();
    v_req    uuid := nullif(p_input->>'clientRequestId', '')::uuid;
    v_order  public.store_reorders%rowtype;
    v_line   record;
    v_plan   record;
    v_found  uuid;
    v_n      integer := 0;
  begin
    if v_req is not null then
      select id into v_found from public.store_reorders where client_request_id = v_req;
      if found then return app.store_reorder_json(v_found) || jsonb_build_object('replayed', true); end if;
    end if;
    if coalesce(jsonb_array_length(p_input->'lines'), 0) = 0 then raise exception 'Choose at least one item.' using errcode = '22023'; end if;
    insert into public.store_reorders (store_id, order_date, note, client_request_id, created_by, created_by_name)
    values (v_store.id, v_today, nullif(btrim(coalesce(p_input->>'note', '')), ''), v_req, p_actor_id, p_actor_name)
    returning * into v_order;
    for v_line in select (x->>'itemId')::uuid as item_id, (x->>'packages')::integer as packages from jsonb_array_elements(p_input->'lines') x loop
      select * into v_plan from app.store_plan_rows(v_today) r where r.item_id = v_line.item_id;
      if not found then raise exception 'One of the items is no longer active.' using errcode = 'P0001'; end if;
      if v_line.packages is null or v_line.packages < 1 then raise exception 'Enter how many to order for %.', v_plan.name using errcode = '22023'; end if;
      v_n := v_n + 1;
      insert into public.store_reorder_items (order_id, line_no, item_id, item_name, unit, supplier_name, package_name, package_qty, packages, price, amount)
      values (v_order.id, v_n, v_plan.item_id, v_plan.name, v_plan.base_unit, v_plan.supplier_name, v_plan.package_name, v_plan.package_qty,
              v_line.packages, v_plan.price, round(v_line.packages * coalesce(v_plan.price, 0), 2));
    end loop;
    update public.store_reorders set total_amount = (select sum(amount) from public.store_reorder_items where order_id = v_order.id)
     where id = v_order.id returning * into v_order;
    perform app.store_audit('reorder', v_order.id, v_order.order_no, 'sent', format('%s items, Rs. %s', v_n, v_order.total_amount),
      p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_reorder_json(v_order.id);
  end;
  $$;

create function app.store_assert_decision(p_status text, p_decision text, p_note text, p_role text, p_owner uuid, p_actor uuid, p_ref text) returns void
  language plpgsql immutable as $$
  begin
    if p_decision not in ('approved', 'rejected', 'cancelled') then raise exception 'Unknown decision.' using errcode = '22023'; end if;
    if p_status <> 'pending' then raise exception '% is already %.', p_ref, p_status using errcode = 'P0001'; end if;
    if p_decision = 'cancelled' then
      if p_role <> 'super_admin' and p_owner is distinct from p_actor then raise exception 'Only the person who sent % can cancel it.', p_ref using errcode = 'P0001'; end if;
    elsif p_role <> 'super_admin' then
      raise exception 'Only Admin decides this.' using errcode = 'P0001';
    end if;
    if p_decision = 'rejected' and btrim(coalesce(p_note, '')) = '' then raise exception 'Give the Store a reason.' using errcode = '22023'; end if;
  end;
  $$;

create function public.store_decide_reorder(p_actor_id uuid, p_actor_name text, p_actor_role text, p_id uuid, p_decision text, p_note text) returns jsonb
  language plpgsql as $$
  declare v public.store_reorders%rowtype;
  begin
    select * into v from public.store_reorders where id = p_id for update;
    if not found then raise exception 'Order not found.' using errcode = 'P0002'; end if;
    perform app.store_assert_decision(v.status, p_decision, p_note, p_actor_role, v.created_by, p_actor_id, v.order_no);
    update public.store_reorders set status = p_decision, decided_by = p_actor_id, decided_by_name = p_actor_name, decided_at = now(),
           decision_note = nullif(btrim(coalesce(p_note, '')), '') where id = p_id;
    perform app.store_audit('reorder', v.id, v.order_no, p_decision, p_note, p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_reorder_json(p_id);
  end;
  $$;

-- ---------------------------------------------------------------------------
-- Stock counts
-- ---------------------------------------------------------------------------

create function app.store_count_json(p_id uuid) returns jsonb
  language sql stable as $$
  select to_jsonb(c) || jsonb_build_object('lines',
    (select coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('adj_no', a.adj_no) order by l.line_no), '[]'::jsonb)
       from public.store_count_items l left join public.store_adjustments a on a.id = l.adjustment_id where l.count_id = c.id))
    from public.store_counts c where c.id = p_id;
  $$;

create function public.store_list_counts(p_limit integer, p_offset integer) returns jsonb
  language sql stable as $$
  select jsonb_build_object(
    'total', (select count(*) from public.store_counts),
    'rows', (select coalesce(jsonb_agg(app.store_count_json(t.id) order by t.created_at desc), '[]'::jsonb) from (
      select id, created_at from public.store_counts order by created_at desc limit p_limit offset p_offset) t));
  $$;

-- Each line says what the keeper was shown (systemQty). If stock moved while
-- they were counting, the figure is stale and the count is refused.
create function public.store_send_count(p_actor_id uuid, p_actor_name text, p_actor_role text, p_input jsonb) returns jsonb
  language plpgsql as $$
  declare
    v_store  public.store_departments%rowtype := app.store_the_store();
    v_req    uuid := nullif(p_input->>'clientRequestId', '')::uuid;
    v_reason text := nullif(btrim(coalesce(p_input->>'reason', '')), '');
    v_count  public.store_counts%rowtype;
    v_line   record;
    v_item   public.store_items%rowtype;
    v_cost   numeric;
    v_other  text;
    v_found  uuid;
    v_n      integer := 0;
    v_diffs  integer := 0;
  begin
    if v_req is not null then
      select id into v_found from public.store_counts where client_request_id = v_req;
      if found then return app.store_count_json(v_found) || jsonb_build_object('replayed', true); end if;
    end if;
    if coalesce(jsonb_array_length(p_input->'lines'), 0) = 0 then raise exception 'Count at least one item.' using errcode = '22023'; end if;
    insert into public.store_counts (store_id, count_date, reason, client_request_id, created_by, created_by_name)
    values (v_store.id, app.karachi_business_date(), v_reason, v_req, p_actor_id, p_actor_name)
    returning * into v_count;
    for v_line in
      select (x->>'itemId')::uuid as item_id, (x->>'countedQty')::numeric as counted, (x->>'systemQty')::numeric as shown
        from jsonb_array_elements(p_input->'lines') x order by 1
    loop
      select * into v_item from public.store_items where id = v_line.item_id for update;
      if not found then raise exception 'Select an item.' using errcode = '22023'; end if;
      if v_line.counted is null or v_line.counted < 0 then raise exception 'Enter 0 or more for %.', v_item.name using errcode = '22023'; end if;
      if not app.store_unit_allows_fraction(v_item.base_unit) and v_line.counted <> trunc(v_line.counted) then
        raise exception 'Whole % only for %.', lower(v_item.base_unit), v_item.name using errcode = '22023';
      end if;
      if v_line.shown is distinct from v_item.available_qty then
        raise exception 'Stock of % changed while you were counting. It is now % %. Count it again.', v_item.name, trim_scale(v_item.available_qty), v_item.base_unit using errcode = 'P0001';
      end if;
      -- Two open counts of one item would correct the same difference twice.
      select c.count_no into v_other from public.store_count_items ci join public.store_counts c on c.id = ci.count_id
       where ci.item_id = v_item.id and c.status = 'pending' and c.id <> v_count.id limit 1;
      if found then raise exception '% is already on %, which waits for Admin.', v_item.name, v_other using errcode = 'P0001'; end if;
      select sum(b.remaining_qty * b.unit_cost) / nullif(sum(b.remaining_qty), 0) into v_cost from public.store_batches b where b.item_id = v_item.id;
      v_n := v_n + 1;
      if v_line.counted <> v_item.available_qty then v_diffs := v_diffs + 1; end if;
      insert into public.store_count_items (count_id, line_no, item_id, item_name, unit, system_qty, counted_qty, diff_value)
      values (v_count.id, v_n, v_item.id, v_item.name, v_item.base_unit, v_item.available_qty, v_line.counted,
              round((v_line.counted - v_item.available_qty) * coalesce(v_cost, app.store_unit_price(v_item.id, v_count.count_date), 0), 2));
    end loop;
    if v_diffs > 0 and v_reason is null then raise exception 'Give a reason for the difference.' using errcode = '22023'; end if;
    perform app.store_audit('count', v_count.id, v_count.count_no, 'sent', format('%s items, %s different', v_n, v_diffs),
      p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_count_json(v_count.id);
  end;
  $$;

-- Approving applies each DIFFERENCE to today's stock, not the counted figure:
-- what was received or issued after the count stays as it is.
create function public.store_decide_count(p_actor_id uuid, p_actor_name text, p_actor_role text, p_id uuid, p_decision text, p_note text) returns jsonb
  language plpgsql as $$
  declare
    v      public.store_counts%rowtype;
    v_line record;
    v_adj  jsonb;
    v_diff numeric;
  begin
    select * into v from public.store_counts where id = p_id for update;
    if not found then raise exception 'Stock count not found.' using errcode = 'P0002'; end if;
    perform app.store_assert_decision(v.status, p_decision, p_note, p_actor_role, v.created_by, p_actor_id, v.count_no);
    if p_decision = 'approved' then
      for v_line in select * from public.store_count_items where count_id = p_id and counted_qty <> system_qty order by item_id loop
        v_diff := v_line.counted_qty - v_line.system_qty;
        v_adj := public.store_adjust_stock(p_actor_id, p_actor_name, p_actor_role, jsonb_build_object(
          'itemId', v_line.item_id, 'direction', case when v_diff > 0 then 'in' else 'out' end, 'qty', abs(v_diff),
          'reason', 'Count correction', 'note', left(v.count_no || coalesce(' · ' || v.reason, ''), 300)));
        update public.store_count_items set adjustment_id = (v_adj->>'id')::uuid where id = v_line.id;
      end loop;
    end if;
    update public.store_counts set status = p_decision, decided_by = p_actor_id, decided_by_name = p_actor_name, decided_at = now(),
           decision_note = nullif(btrim(coalesce(p_note, '')), '') where id = p_id;
    perform app.store_audit('count', v.id, v.count_no, p_decision, p_note, p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_count_json(p_id);
  end;
  $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on public.store_reorders, public.store_reorder_items, public.store_counts, public.store_count_items to service_role;
  end if;
end; $$;
