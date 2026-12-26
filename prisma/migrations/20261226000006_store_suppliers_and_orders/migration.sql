-- Suppliers and Purchase orders, finished (tables from 20261117000005/10).
--
--   * An approved Reorder becomes one purchase order per supplier. Admin has
--     already approved it, so those orders are approved from the start.
--   * An order the Store writes itself waits for Admin.
--   * A delivery can be received against an order. That fills in what arrived;
--     stock still moves only through store_receive_stock.
--   * Every figure on a supplier is read from receipts and orders.
--
-- No saved row changes, except that both modules are switched on.

alter table public.store_purchase_orders
  add column reorder_id        uuid references public.store_reorders (id) on delete restrict,
  add column client_request_id uuid unique,
  add column sent_at           timestamptz,
  add column sent_by_name      text;
create index store_purchase_orders_reorder_idx on public.store_purchase_orders (reorder_id);

alter table public.store_receipts add column po_id uuid references public.store_purchase_orders (id) on delete restrict;
create index store_receipts_po_idx on public.store_receipts (po_id);
create index if not exists store_receipts_supplier_idx on public.store_receipts (supplier_id);

alter table public.store_audit_events drop constraint if exists store_audit_events_entity_check;
alter table public.store_audit_events add constraint store_audit_events_entity_check
  check (entity in ('item', 'price', 'receipt', 'demand', 'issue', 'adjustment', 'account', 'settings', 'query', 'reorder', 'count', 'purchase_order'));

insert into public.store_features (store_id, feature_key, enabled)
select d.id, k, true from public.store_departments d, unnest(array['suppliers', 'purchase_orders']) k
on conflict (store_id, feature_key) do update set enabled = true, updated_at = now();

-- ---------------------------------------------------------------------------
-- The plan: open purchase orders count as on the way
-- ---------------------------------------------------------------------------

create or replace function app.store_plan_rows(p_day date) returns table (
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
      -- Still to come: what is missing on open purchase orders, and orders sent
      -- or approved in the last 30 days that no purchase order was made from and
      -- nothing of the item received since.
      left join lateral (
        select coalesce((
          select sum(greatest(pl.qty_packages * pl.package_qty - pl.received_qty_base, 0))
            from public.store_purchase_order_lines pl join public.store_purchase_orders po on po.id = pl.po_id
           where pl.item_id = b.id and po.status in ('pending_approval', 'approved', 'sent', 'partially_received')), 0)
        + coalesce((
          select sum(oi.packages * oi.package_qty)
            from public.store_reorder_items oi join public.store_reorders ro on ro.id = oi.order_id
           where oi.item_id = b.id and ro.status in ('pending', 'approved') and ro.order_date > p_day - 30
             and not exists (select 1 from public.store_purchase_orders po where po.reorder_id = ro.id)
             and not exists (select 1 from public.store_batches x
                              where x.item_id = b.id and x.source = 'receipt' and x.created_at > ro.created_at)), 0) as qty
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

create or replace function public.store_plan(p_day date) returns jsonb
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
    'pending_counts', (select count(*) from public.store_counts where status = 'pending'),
    'pending_purchase_orders', (select count(*) from public.store_purchase_orders where status = 'pending_approval'),
    'due_orders', (select coalesce(jsonb_agg(row_to_json(d)::jsonb order by d.expected_date, d.po_no), '[]'::jsonb) from (
        select po.id, po.po_no, s.name as supplier_name, po.expected_date
          from public.store_purchase_orders po join public.suppliers s on s.id = po.supplier_id
         where po.status in ('approved', 'sent', 'partially_received') and po.expected_date <= p_day) d)
  );
  $$;

create or replace function app.store_reorder_json(p_id uuid) returns jsonb
  language sql stable as $$
  select to_jsonb(o) || jsonb_build_object(
    'lines', (select coalesce(jsonb_agg(to_jsonb(l) order by l.line_no), '[]'::jsonb) from public.store_reorder_items l where l.order_id = o.id),
    'purchase_orders', (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'po_no', p.po_no) order by p.po_no), '[]'::jsonb)
                          from public.store_purchase_orders p where p.reorder_id = o.id and p.status <> 'cancelled'))
    from public.store_reorders o where o.id = p_id;
  $$;

-- ---------------------------------------------------------------------------
-- Purchase orders
-- ---------------------------------------------------------------------------

create function app.store_po_json(p_id uuid) returns jsonb
  language sql stable as $$
  select to_jsonb(p) || jsonb_build_object(
    'supplier_name', s.name, 'supplier_phone', s.phone, 'supplier_whatsapp', s.whatsapp_number, 'supplier_address', s.address,
    'reorder_no', (select r.order_no from public.store_reorders r where r.id = p.reorder_id),
    'lines', (select coalesce(jsonb_agg(to_jsonb(l) || jsonb_build_object('unit', i.base_unit) order by l.line_no), '[]'::jsonb)
                from public.store_purchase_order_lines l join public.store_items i on i.id = l.item_id where l.po_id = p.id),
    'receipts', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'receipt_no', c.receipt_no, 'receipt_date', c.receipt_date,
                   'total_amount', c.total_amount, 'received_by_name', c.received_by_name) order by c.created_at), '[]'::jsonb)
                   from public.store_receipts c where c.po_id = p.id))
    from public.store_purchase_orders p join public.suppliers s on s.id = p.supplier_id where p.id = p_id;
  $$;

create function public.store_list_purchase_orders(p_statuses text[], p_supplier_id uuid, p_limit integer, p_offset integer) returns jsonb
  language sql stable as $$
  with hits as (
    select id, created_at from public.store_purchase_orders
     where (p_statuses is null or status = any (p_statuses)) and (p_supplier_id is null or supplier_id = p_supplier_id))
  select jsonb_build_object(
    'total', (select count(*) from hits),
    'counts', (select coalesce(jsonb_object_agg(c.status, c.n), '{}'::jsonb) from (select status, count(*) as n from public.store_purchase_orders group by status) c),
    'rows', (select coalesce(jsonb_agg(app.store_po_json(t.id) order by t.created_at desc, t.id), '[]'::jsonb)
               from (select * from hits order by created_at desc, id limit p_limit offset p_offset) t));
  $$;

create function public.store_get_purchase_order(p_id uuid) returns jsonb
  language plpgsql stable as $$
  declare v jsonb := app.store_po_json(p_id);
  begin
    if v is null then raise exception 'Purchase order not found.' using errcode = 'P0002'; end if;
    return v;
  end;
  $$;

-- One order. p_lines: [{itemId, packageName, packageQty, qtyPackages, expectedPrice}].
create function app.store_insert_po(p_actor_id uuid, p_actor_name text, p_actor_role text, p_supplier uuid, p_expected date, p_notes text,
  p_req uuid, p_reorder uuid, p_approved_by uuid, p_approved_name text, p_lines jsonb) returns uuid
  language plpgsql as $$
  declare
    v_store public.store_departments%rowtype := app.store_the_store();
    v_today date := app.karachi_business_date();
    v_po    public.store_purchase_orders%rowtype;
    v_item  public.store_items%rowtype;
    v_total numeric(14,2);
    r       record;
  begin
    perform 1 from public.suppliers where id = p_supplier and deleted_at is null and is_active;
    if not found then raise exception 'Select an active supplier.' using errcode = 'P0002'; end if;
    if p_expected is not null and p_expected < v_today then raise exception 'The delivery date is in the past.' using errcode = '22023'; end if;
    if coalesce(jsonb_array_length(p_lines), 0) = 0 then raise exception 'Add at least one item.' using errcode = '22023'; end if;
    insert into public.store_purchase_orders (store_id, supplier_id, order_date, expected_date, notes, client_request_id, reorder_id,
      status, created_by, created_by_name, approved_by, approved_by_name, approved_at)
    values (v_store.id, p_supplier, v_today, p_expected, nullif(btrim(coalesce(p_notes, '')), ''), p_req, p_reorder,
      case when p_approved_name is null then 'pending_approval' else 'approved' end, p_actor_id, p_actor_name,
      p_approved_by, p_approved_name, case when p_approved_name is null then null else now() end)
    returning * into v_po;
    for r in select x.value as l, x.ordinality as n from jsonb_array_elements(p_lines) with ordinality x loop
      select * into v_item from public.store_items where id = (r.l->>'itemId')::uuid;
      if not found or v_item.status <> 'active' then raise exception 'Line %: this item is no longer active.', r.n using errcode = 'P0001'; end if;
      if exists (select 1 from public.store_purchase_order_lines where po_id = v_po.id and item_id = v_item.id) then
        raise exception '% appears twice.', v_item.name using errcode = '22023';
      end if;
      if (r.l->>'qtyPackages')::numeric <> trunc((r.l->>'qtyPackages')::numeric) then
        raise exception '%: whole packages only.', v_item.name using errcode = '22023';
      end if;
      if not app.store_unit_allows_fraction(v_item.base_unit) and (r.l->>'packageQty')::numeric <> trunc((r.l->>'packageQty')::numeric) then
        raise exception '%: one % must hold a whole number of %.', v_item.name, r.l->>'packageName', v_item.base_unit using errcode = '22023';
      end if;
      insert into public.store_purchase_order_lines (po_id, line_no, item_id, item_name, package_name, package_qty, qty_packages, expected_price, line_total)
      values (v_po.id, r.n, v_item.id, v_item.name, app.store_assert_lookup('purchase_unit', r.l->>'packageName', 'Purchase package'), (r.l->>'packageQty')::numeric,
              (r.l->>'qtyPackages')::numeric, coalesce((r.l->>'expectedPrice')::numeric, 0),
              round((r.l->>'qtyPackages')::numeric * coalesce((r.l->>'expectedPrice')::numeric, 0), 2));
    end loop;
    select sum(line_total) into v_total from public.store_purchase_order_lines where po_id = v_po.id;
    update public.store_purchase_orders set total_amount = v_total where id = v_po.id;
    perform app.store_audit('purchase_order', v_po.id, v_po.po_no, 'created', format('Rs. %s', v_total), p_actor_id, p_actor_name, null, null, p_actor_role);
    return v_po.id;
  end;
  $$;

create function public.store_create_purchase_order(p_actor_id uuid, p_actor_name text, p_actor_role text, p_input jsonb) returns jsonb
  language plpgsql as $$
  declare
    v_req   uuid := nullif(p_input->>'clientRequestId', '')::uuid;
    v_admin boolean := p_actor_role = 'super_admin';
    v_id    uuid;
  begin
    if v_req is not null then
      select id into v_id from public.store_purchase_orders where client_request_id = v_req;
      if found then return app.store_po_json(v_id) || jsonb_build_object('replayed', true); end if;
    end if;
    v_id := app.store_insert_po(p_actor_id, p_actor_name, p_actor_role, (p_input->>'supplierId')::uuid, nullif(p_input->>'expectedDate', '')::date,
      p_input->>'notes', v_req, null, case when v_admin then p_actor_id end, case when v_admin then p_actor_name end, p_input->'lines');
    return app.store_po_json(v_id);
  end;
  $$;

-- p_suppliers: [{itemId, supplierId}], one entry for every line of the order.
create function public.store_reorder_to_purchase_orders(p_actor_id uuid, p_actor_name text, p_actor_role text, p_id uuid, p_expected date, p_suppliers jsonb) returns jsonb
  language plpgsql as $$
  declare
    v    public.store_reorders%rowtype;
    v_no text;
    r    record;
  begin
    select * into v from public.store_reorders where id = p_id for update;
    if not found then raise exception 'Order not found.' using errcode = 'P0002'; end if;
    if v.status <> 'approved' then raise exception '% is not approved.', v.order_no using errcode = 'P0001'; end if;
    select string_agg(po_no, ', ' order by po_no) into v_no from public.store_purchase_orders where reorder_id = v.id and status <> 'cancelled';
    if v_no is not null then raise exception '% already has %.', v.order_no, v_no using errcode = 'P0001'; end if;
    for r in select l.item_name from public.store_reorder_items l
              where l.order_id = v.id and not exists (select 1 from jsonb_array_elements(p_suppliers) s
                where (s->>'itemId')::uuid = l.item_id and nullif(s->>'supplierId', '') is not null) loop
      raise exception 'Select the supplier for %.', r.item_name using errcode = '22023';
    end loop;
    for r in
      select (s->>'supplierId')::uuid as supplier_id,
             jsonb_agg(jsonb_build_object('itemId', l.item_id, 'packageName', l.package_name, 'packageQty', l.package_qty,
               'qtyPackages', l.packages, 'expectedPrice', l.price) order by l.line_no) as lines
        from public.store_reorder_items l join jsonb_array_elements(p_suppliers) s on (s->>'itemId')::uuid = l.item_id
       where l.order_id = v.id group by 1 order by min(l.line_no)
    loop
      perform app.store_insert_po(p_actor_id, p_actor_name, p_actor_role, r.supplier_id, p_expected, v.note, null, v.id,
        v.decided_by, coalesce(v.decided_by_name, 'Admin'), r.lines);
    end loop;
    return app.store_reorder_json(v.id);
  end;
  $$;

create function public.store_purchase_order_action(p_actor_id uuid, p_actor_name text, p_actor_role text, p_id uuid, p_action text, p_reason text) returns jsonb
  language plpgsql as $$
  declare
    v        public.store_purchase_orders%rowtype;
    v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
    v_admin  boolean := p_actor_role = 'super_admin';
  begin
    select * into v from public.store_purchase_orders where id = p_id for update;
    if not found then raise exception 'Purchase order not found.' using errcode = 'P0002'; end if;
    if p_action = 'approve' then
      if not v_admin then raise exception 'Only Admin can approve a purchase order.' using errcode = 'P0001'; end if;
      if v.status not in ('draft', 'pending_approval') then raise exception '% is not waiting for approval.', v.po_no using errcode = 'P0001'; end if;
      update public.store_purchase_orders set status = 'approved', approved_by = p_actor_id, approved_by_name = p_actor_name, approved_at = now() where id = v.id;
    elsif p_action = 'send' then
      if v.status <> 'approved' then raise exception '% must be approved before it goes to the supplier.', v.po_no using errcode = 'P0001'; end if;
      update public.store_purchase_orders set status = 'sent', sent_at = now(), sent_by_name = p_actor_name where id = v.id;
    elsif p_action = 'cancel' then
      if v.status not in ('draft', 'pending_approval', 'approved', 'sent') then raise exception '% can no longer be cancelled.', v.po_no using errcode = 'P0001'; end if;
      if v_reason is null then raise exception 'Give a reason.' using errcode = '22023'; end if;
      update public.store_purchase_orders set status = 'cancelled', cancel_reason = v_reason where id = v.id;
    elsif p_action = 'short_close' then
      if v.status <> 'partially_received' then raise exception 'Only an order that partly arrived can be closed.' using errcode = 'P0001'; end if;
      if v_reason is null then raise exception 'Give a reason.' using errcode = '22023'; end if;
      update public.store_purchase_orders set status = 'closed', short_close_reason = v_reason where id = v.id;
    else
      raise exception 'Unknown action.' using errcode = '22023';
    end if;
    perform app.store_audit('purchase_order', v.id, v.po_no, p_action, v_reason, p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_po_json(v.id);
  end;
  $$;

-- A delivery against an order: the ordinary receipt, then what arrived per line.
create function public.store_receive_for_order(p_actor_id uuid, p_actor_name text, p_actor_role text, p_po_id uuid, p_input jsonb) returns jsonb
  language plpgsql as $$
  declare
    v     public.store_purchase_orders%rowtype;
    v_rec jsonb;
    v_id  uuid;
    v_req uuid := nullif(p_input->>'clientRequestId', '')::uuid;
  begin
    select * into v from public.store_purchase_orders where id = p_po_id for update;
    if not found then raise exception 'Purchase order not found.' using errcode = 'P0002'; end if;
    -- A retry of a saved delivery is answered before the order is judged: it may be complete by now.
    if v_req is not null then
      select id into v_id from public.store_receipts where client_request_id = v_req;
      if found then return app.store_receipt_json(v_id); end if;
    end if;
    if v.status not in ('approved', 'sent', 'partially_received') then raise exception '% is not open for delivery.', v.po_no using errcode = 'P0001'; end if;
    if nullif(p_input->>'supplierId', '')::uuid is distinct from v.supplier_id then
      raise exception '% belongs to another supplier.', v.po_no using errcode = 'P0001';
    end if;
    v_rec := public.store_receive_stock(p_actor_id, p_actor_name, p_actor_role, p_input);
    v_id := (v_rec->>'id')::uuid;
    if not exists (select 1 from public.store_batches b join public.store_purchase_order_lines l on l.item_id = b.item_id and l.po_id = v.id where b.receipt_id = v_id) then
      raise exception 'None of these items are on %.', v.po_no using errcode = 'P0001';
    end if;
    update public.store_receipts set po_id = v.id where id = v_id;
    update public.store_purchase_order_lines l set received_qty_base = l.received_qty_base + b.qty
      from (select item_id, sum(received_qty) as qty from public.store_batches where receipt_id = v_id group by item_id) b
     where l.po_id = v.id and l.item_id = b.item_id;
    update public.store_purchase_orders set status = case
        when exists (select 1 from public.store_purchase_order_lines l where l.po_id = v.id and l.received_qty_base < l.qty_packages * l.package_qty)
        then 'partially_received' else 'received' end
     where id = v.id;
    perform app.store_audit('purchase_order', v.id, v.po_no, 'received', v_rec->>'receipt_no', p_actor_id, p_actor_name, null, null, p_actor_role);
    return app.store_receipt_json(v_id);
  end;
  $$;

-- ---------------------------------------------------------------------------
-- Suppliers: what they delivered. Older receipts carry only the name.
-- ---------------------------------------------------------------------------

create function app.store_supplier_receipts(p_id uuid) returns setof public.store_receipts
  language sql stable as $$
  select r.* from public.store_receipts r join public.suppliers s on s.id = p_id
   where r.supplier_id = s.id or (r.supplier_id is null and lower(btrim(r.supplier_name)) = lower(btrim(s.name)));
  $$;

create function public.store_supplier_totals() returns jsonb
  language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'deliveries', t.n, 'total_amount', coalesce(t.total, 0), 'last_delivery', t.last_day,
    'open_orders', (select count(*) from public.store_purchase_orders p where p.supplier_id = s.id and p.status in ('pending_approval', 'approved', 'sent', 'partially_received')))), '[]'::jsonb)
    from public.suppliers s cross join lateral (
      select count(*) as n, sum(r.total_amount) as total, max(r.receipt_date) as last_day from app.store_supplier_receipts(s.id) r) t
   where s.deleted_at is null;
  $$;

create function public.store_supplier_history(p_id uuid, p_day date) returns jsonb
  language plpgsql stable as $$
  begin
    perform 1 from public.suppliers where id = p_id and deleted_at is null;
    if not found then raise exception 'Supplier not found.' using errcode = 'P0002'; end if;
    return jsonb_build_object(
      -- The last price paid to this supplier, the one before, and the cheapest last price of any other supplier.
      'items', (with b as (
          select x.item_id, x.package_name, x.package_qty, x.price_per_package, x.unit_cost, x.received_at, x.created_at,
                 row_number() over (partition by x.item_id order by x.received_at desc, x.created_at desc) as rn
            from public.store_batches x join app.store_supplier_receipts(p_id) r on r.id = x.receipt_id where x.source = 'receipt'),
        others as (
          select distinct on (x.item_id, lower(btrim(r.supplier_name))) x.item_id, r.supplier_name, x.unit_cost
            from public.store_batches x join public.store_receipts r on r.id = x.receipt_id
           where x.source = 'receipt' and r.id not in (select id from app.store_supplier_receipts(p_id))
           order by x.item_id, lower(btrim(r.supplier_name)), x.received_at desc, x.created_at desc),
        best as (select distinct on (item_id) * from others order by item_id, unit_cost)
        select coalesce(jsonb_agg(jsonb_build_object('item_id', i.id, 'item_name', i.name, 'base_unit', i.base_unit,
            'package_name', a.package_name, 'package_qty', a.package_qty, 'price', a.price_per_package, 'last_day', a.received_at::date,
            'previous_price', z.price_per_package, 'previous_package_qty', z.package_qty,
            'deliveries', (select count(*) from b where b.item_id = a.item_id),
            'history', (select jsonb_agg(jsonb_build_object('day', h.received_at::date, 'price', h.price_per_package, 'package_qty', h.package_qty) order by h.rn desc)
                          from b h where h.item_id = a.item_id and h.rn <= 6),
            'other_supplier', o.supplier_name, 'other_unit_price', o.unit_cost) order by lower(i.name)), '[]'::jsonb)
          from b a join public.store_items i on i.id = a.item_id
          left join b z on z.item_id = a.item_id and z.rn = 2
          left join best o on o.item_id = a.item_id where a.rn = 1),
      'receipts', (select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t.receipt_date desc, t.receipt_no desc), '[]'::jsonb) from (
          select r.id, r.receipt_no, r.receipt_date, r.invoice_no, r.total_amount,
                 (select string_agg(i.name, ', ' order by x.line_no) from public.store_batches x join public.store_items i on i.id = x.item_id where x.receipt_id = r.id) as items
            from app.store_supplier_receipts(p_id) r order by r.receipt_date desc, r.created_at desc limit 10) t),
      'months', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'),
            'amount', coalesce((select sum(r.total_amount) from app.store_supplier_receipts(p_id) r
              where r.receipt_date >= m::date and r.receipt_date < (m + interval '1 month')::date), 0)) order by m)
          from generate_series(date_trunc('month', p_day::timestamp) - interval '5 months', date_trunc('month', p_day::timestamp), interval '1 month') m),
      -- Days from the order to the first delivery on it.
      'average_days', (select round(avg(f.day - p.order_date), 1) from public.store_purchase_orders p
          join lateral (select min(r.receipt_date) as day from public.store_receipts r where r.po_id = p.id) f on f.day is not null
         where p.supplier_id = p_id));
  end;
  $$;
