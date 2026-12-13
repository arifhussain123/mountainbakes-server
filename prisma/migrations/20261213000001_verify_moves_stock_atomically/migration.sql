-- Branch verification moves the stock in the SAME transaction.
--
-- Until now verify_production_order_checked only marked the demand verified;
-- the API then booked the stock in separate calls afterwards (transfer_out out
-- of Production Stock, 'production' into the branch). If anything stopped
-- between the two (a timeout, a restart), the demand stayed verified while its
-- units never left Production Stock, and nothing retried it.
--
-- Now the function books both movements itself, for every final line with a
-- quantity, before it returns. A failure anywhere rolls back the verification
-- with them. Both movements use the same idempotency keys the API already uses
-- (ref = order id, per product and type), so the API's own calls that follow
-- find them done and move nothing a second time.
create or replace function public.verify_production_order_checked(
  p_order_id uuid,
  p_verified_items jsonb,
  p_new_items jsonb,
  p_verified_by uuid,
  p_verified_by_name text,
  p_enforce_stock boolean default true
) returns jsonb
language plpgsql
as $$
declare
  v_shortfalls jsonb;
  v_wanted     jsonb;
  v_result     jsonb;
  v_branch_id  uuid;
  v_today      date := app.karachi_business_date();
  r            record;
begin
  if p_enforce_stock then
    select coalesce(jsonb_agg(jsonb_build_object('productId', product_id, 'qty', qty)), '[]'::jsonb)
      into v_wanted
      from (
        select (o->>'productId')::uuid as product_id, (o->>'verifiedQty')::numeric as qty
          from jsonb_array_elements(coalesce(p_verified_items, '[]'::jsonb)) as o
        union all
        select (o->>'productId')::uuid, (o->>'qty')::numeric
          from jsonb_array_elements(coalesce(p_new_items, '[]'::jsonb)) as o
      ) x
     where product_id is not null;

    v_shortfalls := public.production_demand_shortfalls(v_wanted, p_order_id);
    if jsonb_array_length(v_shortfalls) > 0 then
      return jsonb_build_object('status', 'insufficient_stock', 'shortfalls', v_shortfalls);
    end if;
  end if;

  v_result := public.verify_production_order(
    p_order_id, p_verified_items, p_new_items, p_verified_by, p_verified_by_name
  );
  if v_result->>'status' is distinct from 'ok' then
    return v_result;
  end if;

  v_branch_id := (v_result->>'branchId')::uuid;

  -- One movement per product: a product on two lines is summed, because the
  -- idempotency key is (ref, product, type) and a second line would be dropped.
  for r in
    select (e->>'productId')::uuid     as product_id,
           max(e->>'productName')      as product_name,
           sum((e->>'qty')::numeric)   as qty
      from jsonb_array_elements(coalesce(v_result->'items', '[]'::jsonb)) e
     where e->>'productId' is not null
     group by 1
    having sum((e->>'qty')::numeric) > 0
  loop
    perform public.apply_production_stock_movement(
      r.product_id, r.product_name, -r.qty,
      'transfer_out'::production_stock_movement_type, p_order_id::text, v_today,
      v_branch_id, p_verified_by, p_verified_by_name, null, p_order_id, null
    );
    perform public.apply_stock_movement(
      v_branch_id, r.product_id, r.product_name, r.qty,
      'production'::stock_movement_type, p_order_id::text, v_today
    );
  end loop;

  return v_result;
end;
$$;
