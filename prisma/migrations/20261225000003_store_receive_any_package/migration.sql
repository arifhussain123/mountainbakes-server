-- New Stock Receiving: any purchase package, not only those in Price Control
-- (owner, 2026-12-25).
--
--   * A receipt line may name a package from the Purchase Unit list with what
--     one of it holds and the price paid, instead of a Price Control price.
--     Both stay on that receipt's batch; Price Control is not written.
--   * A typed package that Price Control does price on that day is received
--     against that price, as if it had been picked.
--   * Such a price is written to the store audit trail as 'price typed'.
--
-- No saved row changes. The batch rule is widened, never tightened, so every
-- existing batch still meets it.

do $$
  declare v_name text;
  begin
    select conname into strict v_name from pg_constraint
     where conrelid = 'public.store_batches'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%price_id%';
    execute format('alter table public.store_batches drop constraint %I', v_name);
  end $$;

alter table public.store_batches add constraint store_batches_receipt_check check (
  source <> 'receipt' or (receipt_id is not null and packages is not null and (price_id is not null
    or (package_name is not null and package_qty is not null and price_per_package is not null))));

create or replace function public.store_receive_stock(p_actor_id uuid, p_actor_name text, p_actor_role text, p_input jsonb) returns jsonb
  language plpgsql as $$
  declare
    v_store     public.store_departments%rowtype := app.store_the_store();
    v_today     date := app.karachi_business_date();
    v_date      date := coalesce(nullif(p_input->>'receiptDate', '')::date, app.karachi_business_date());
    v_req       uuid := nullif(p_input->>'clientRequestId', '')::uuid;
    v_sup_id    uuid := nullif(p_input->>'supplierId', '')::uuid;
    v_sup_name  text := nullif(btrim(coalesce(p_input->>'supplierName', '')), '');
    v_lines     jsonb := p_input->'lines';
    v_receipt   public.store_receipts%rowtype;
    v_item      public.store_items%rowtype;
    v_price     public.store_item_prices%rowtype;
    v_batch     public.store_batches%rowtype;
    r           record;
    v_existing  uuid;
    v_sig       text;
    v_dup       text;
    v_pkgs      numeric;
    v_ovr       numeric;
    v_ppp       numeric(14,2);
    v_qty       numeric(14,3);
    v_pkg       text;
    v_pkg_qty   numeric(14,3);
    v_amt       numeric(14,2);
    v_total     numeric(14,2) := 0;
    v_expiry    date;
    v_seen      text[] := '{}';
  begin
    if v_req is not null then
      select id into v_existing from public.store_receipts where client_request_id = v_req;
      if found then return app.store_receipt_json(v_existing); end if;
    end if;
    if v_date > v_today then raise exception 'The receiving date can''t be in the future.' using errcode = '22023'; end if;
    if v_store.opening_date is not null and v_date < v_store.opening_date then
      raise exception 'The receiving date is before the store went live (%).', v_store.opening_date using errcode = '22023';
    end if;
    if v_sup_id is not null then
      select name into v_sup_name from public.suppliers where id = v_sup_id and deleted_at is null;
      if not found then raise exception 'Supplier not found.' using errcode = 'P0002'; end if;
    end if;
    if v_sup_name is null then raise exception 'Select the supplier.' using errcode = '22023'; end if;
    if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
      raise exception 'Add at least one item.' using errcode = '22023';
    end if;

    -- The same supplier, date and items already saved: refuse unless confirmed.
    select string_agg((x->>'itemId') || ':' || (x->>'packages'), ',' order by (x->>'itemId'), (x->>'packages'))
      into v_sig from jsonb_array_elements(v_lines) x;
    if not coalesce((p_input->>'confirmDuplicate')::boolean, false) then
      select rc.receipt_no into v_dup from public.store_receipts rc
       where lower(rc.supplier_name) = lower(v_sup_name) and rc.receipt_date = v_date
         and (select string_agg(b.item_id::text || ':' || b.packages::text, ',' order by b.item_id::text, b.packages::text)
                from public.store_batches b where b.receipt_id = rc.id) = v_sig
       limit 1;
      if v_dup is not null then
        raise exception 'DUPLICATE_RECEIPT:%', v_dup using errcode = 'P0001';
      end if;
    end if;

    -- Lock every item on the receipt, in one order, before reading anything.
    perform 1 from public.store_items
     where id in (select (x->>'itemId')::uuid from jsonb_array_elements(v_lines) x)
     order by id for update;

    insert into public.store_receipts (store_id, receipt_date, supplier_id, supplier_name, invoice_no, remarks, client_request_id, received_by, received_by_name)
    values (v_store.id, v_date, v_sup_id, v_sup_name, nullif(btrim(coalesce(p_input->>'invoiceNo', '')), ''),
            nullif(btrim(coalesce(p_input->>'remarks', '')), ''), v_req, p_actor_id, p_actor_name)
    returning * into v_receipt;

    for r in select x.value as l, x.ordinality as n from jsonb_array_elements(v_lines) with ordinality x loop
      select * into v_item from public.store_items where id = nullif(r.l->>'itemId', '')::uuid;
      if not found then raise exception 'Line %: select an item.', r.n using errcode = '22023'; end if;
      if v_item.status <> 'active' then raise exception '% is inactive and can''t be received.', v_item.name using errcode = 'P0001'; end if;
      if nullif(r.l->>'priceId', '') is not null then
        select * into v_price from public.store_item_prices where id = (r.l->>'priceId')::uuid and item_id = v_item.id;
        if not found then raise exception '%: select the package delivered.', v_item.name using errcode = '22023'; end if;
        if app.store_price_state(v_price, v_date) <> 'active' then
          raise exception '%: price % is not current on %. Reload and pick the package again.', v_item.name, v_price.price_no, v_date using errcode = 'P0001';
        end if;
        v_pkg := v_price.package_name;
        v_pkg_qty := v_price.package_qty;
      else
        -- Any package on the list, with what it holds typed on the receipt.
        if nullif(btrim(coalesce(r.l->>'packageName', '')), '') is null then
          raise exception '%: select the package delivered.', v_item.name using errcode = '22023';
        end if;
        v_pkg := app.store_assert_lookup('purchase_unit', r.l->>'packageName', 'Purchase package');
        v_pkg_qty := nullif(r.l->>'packageQty', '')::numeric;
        if v_pkg_qty is null or v_pkg_qty <= 0 then
          raise exception '%: enter how much one % holds.', v_item.name, v_pkg using errcode = '22023';
        end if;
        if not app.store_unit_allows_fraction(v_item.base_unit) and v_pkg_qty <> trunc(v_pkg_qty) then
          raise exception '%: one % must hold a whole number of %.', v_item.name, v_pkg, v_item.base_unit using errcode = '22023';
        end if;
        -- Price Control may already price this very package; then it is that one.
        -- Otherwise v_price is empty and the price must be typed.
        select * into v_price from public.store_item_prices p
         where p.item_id = v_item.id and p.package_name = v_pkg and p.package_qty = v_pkg_qty
           and app.store_price_state(p, v_date) = 'active' limit 1;
      end if;
      if (v_item.id::text || v_pkg || v_pkg_qty::text) = any (v_seen) then
        raise exception '% (%) appears twice. Combine them into one line.', v_item.name, v_pkg using errcode = '22023';
      end if;
      v_seen := v_seen || (v_item.id::text || v_pkg || v_pkg_qty::text);
      v_pkgs := nullif(r.l->>'packages', '')::numeric;
      if v_pkgs is null or v_pkgs < 1 or v_pkgs <> trunc(v_pkgs) then
        raise exception '%: number of packages must be a whole number, 1 or more.', v_item.name using errcode = '22023';
      end if;
      v_ovr := nullif(r.l->>'overridePrice', '')::numeric;
      if v_ovr is not null then
        if p_actor_role not in ('super_admin', 'store_user') then
          raise exception 'Only the Store and Admin can change a price on a receipt.' using errcode = 'P0001';
        end if;
        v_ovr := round(v_ovr, 2);
        if v_ovr <= 0 then raise exception '%: the price must be above 0.', v_item.name using errcode = '22023'; end if;
        -- Typing the Price Control price back in is not a change.
        if v_ovr = v_price.price then v_ovr := null; end if;
      elsif v_price.id is null then
        raise exception '%: enter the price of one %. It is not in Price Control.', v_item.name, v_pkg using errcode = '22023';
      end if;
      v_expiry := nullif(r.l->>'expiryDate', '')::date;
      if v_expiry is not null and v_expiry <= v_date then
        raise exception '%: expiry must be after the receiving date.', v_item.name using errcode = '22023';
      end if;
      v_ppp := coalesce(v_ovr, v_price.price);
      v_qty := v_pkgs * v_pkg_qty;
      v_amt := round(v_pkgs * v_ppp, 2);
      insert into public.store_batches
        (item_id, source, receipt_id, line_no, price_id, package_name, package_qty, packages, list_price, price_per_package,
         override_reason, unit_cost, received_qty, remaining_qty, amount, supplier_batch_no, expiry_date, received_at)
      values
        (v_item.id, 'receipt', v_receipt.id, r.n, v_price.id, v_pkg, v_pkg_qty, v_pkgs::integer, v_price.price, v_ppp,
         case when v_ovr is null then null else coalesce(nullif(btrim(coalesce(r.l->>'overrideReason', '')), ''), case when v_price.id is null then 'Not in Price Control' else 'Price changed on receiving' end) end,
         round(v_ppp / v_pkg_qty, 4), v_qty, v_qty, v_amt,
         nullif(btrim(coalesce(r.l->>'batchNo', '')), ''), v_expiry, v_date)
      returning * into v_batch;
      perform app.store_move(v_item.id, v_qty, 'receipt', v_date, v_receipt.receipt_no,
        format('%s · %s × %s of %s @ Rs. %s%s', v_sup_name, v_pkgs, v_pkg, v_pkg_qty, v_ppp,
               case when v_batch.supplier_batch_no is null then '' else ' · batch ' || v_batch.supplier_batch_no end),
        v_amt, v_receipt.id, v_batch.id, null, null, null, p_actor_id, p_actor_name);
      if v_price.id is null then
        perform app.store_audit('receipt', v_receipt.id, v_receipt.receipt_no, 'price typed',
          format('%s · %s of %s %s · Rs. %s on %s (not in Price Control)', v_item.name, v_pkg, v_pkg_qty, v_item.base_unit, v_ppp, v_date),
          p_actor_id, p_actor_name, null, null, p_actor_role);
      elsif v_ovr is not null then
        perform app.store_audit('receipt', v_receipt.id, v_receipt.receipt_no, 'price changed',
          format('%s · %s of %s %s · Rs. %s on %s (Price Control Rs. %s, %s) · %s', v_item.name, v_pkg, v_pkg_qty,
                 v_item.base_unit, v_ppp, v_date, v_price.price, v_price.price_no, v_batch.override_reason),
          p_actor_id, p_actor_name, null, null, p_actor_role);
      end if;
      v_total := v_total + v_amt;
    end loop;

    update public.store_receipts set total_amount = v_total where id = v_receipt.id;
    return app.store_receipt_json(v_receipt.id);
  end;
  $$;
