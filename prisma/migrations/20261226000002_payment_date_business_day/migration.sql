-- A supplier payment made between midnight and 2 AM.
--
-- The payment date was held against the demand's CALENDAR date, while "today" is
-- the business day (02:00 start). A demand raised at 00:30 could not be paid
-- until 02:00: the business day was "before the demand", the calendar day was
-- "in the future". Both sides now use the business day.
--
-- Same signature. No saved row changes.

create or replace function public.purchase_record_payment(p_demand_id uuid, p_payment jsonb, p_actor_id uuid, p_actor_name text)
returns jsonb
  language plpgsql as $$
  declare
    v         public.purchase_demands%rowtype := app.purchase_lock_demand(p_demand_id);
    v_b       public.purchase_bills%rowtype;
    v_c       public.supplier_credits%rowtype;
    v_amount  numeric(14,2) := round((p_payment ->> 'amount')::numeric, 2);
    v_method  text := p_payment ->> 'method';
    v_paid_on date := coalesce((p_payment ->> 'paidOn')::date, app.karachi_business_date());
    v_direct  numeric(14,2);
    v_credit  numeric(14,2);
    v_used    numeric(14,2);
    v_id      uuid;
  begin
    if nullif(p_payment ->> 'clientRequestId', '') is not null then
      select id into v_id from public.supplier_payments
       where client_request_id = p_payment ->> 'clientRequestId' and demand_id = p_demand_id;
      if found then
        return (select to_jsonb(p) from public.supplier_payments p where p.id = v_id) || jsonb_build_object('replayed', true);
      end if;
    end if;
    perform app.purchase_require_status(v, array['awaiting_delivery', 'partially_received', 'received'], 'record a payment for');
    select * into v_b from public.purchase_bills where id = v.approved_bill_id for update;
    if v_amount is null or v_amount <= 0 then
      raise exception 'Enter an amount above zero.' using errcode = '22023';
    end if;
    -- The voucher is posted on this date, so it must be a real one: not ahead
    -- of today, and not before the demand existed. Both are BUSINESS days (02:00
    -- start): a demand raised at 00:30 belongs to the evening before.
    if v_paid_on > app.karachi_business_date() then
      raise exception 'The payment date cannot be in the future.' using errcode = '22023';
    end if;
    if v_paid_on < ((v.created_at at time zone 'Asia/Karachi') - interval '2 hours')::date then
      raise exception 'The payment date is before demand % was raised.', v.demand_no using errcode = '22023';
    end if;

    if nullif(p_payment ->> 'creditId', '') is null then
      select c.direct, c.credit into v_direct, v_credit from app.purchase_bill_committed(v_b.id) c;
      if v_direct + v_credit + v_amount > v_b.grand_total then
        raise exception 'That would pay Rs. % against bill % of Rs. % (Rs. % already recorded, Rs. % on credit).',
          v_direct + v_amount, v_b.supplier_bill_no, v_b.grand_total, v_direct, v_credit using errcode = 'P0001';
      end if;
    else
      select * into v_c from public.supplier_credits
       where id = (p_payment ->> 'creditId')::uuid and bill_id = v_b.id for update;
      if not found or v_c.status <> 'active' then
        raise exception 'That supplier credit is not active.' using errcode = 'P0001';
      end if;
      select coalesce(sum(amount), 0) into v_used
        from public.supplier_payments where credit_id = v_c.id and status in ('pending_approval', 'posted');
      if v_used + v_amount > v_c.approved_amount then
        raise exception 'That would repay Rs. % against credit % of Rs. % (Rs. % already recorded).',
          v_used + v_amount, v_c.credit_no, v_c.approved_amount, v_used using errcode = 'P0001';
      end if;
    end if;

    insert into public.supplier_payments
      (supplier_id, demand_id, bill_id, credit_id, method, account, amount, reference_no, paid_on, notes,
       recorded_by, recorded_by_name, client_request_id)
    values
      (v.supplier_id, p_demand_id, v_b.id, nullif(p_payment ->> 'creditId', '')::uuid, v_method,
       (case when v_method = 'cash' then 'cash' else 'bank' end)::public.finance_account,
       v_amount, nullif(btrim(coalesce(p_payment ->> 'referenceNo', '')), ''),
       v_paid_on,
       nullif(btrim(coalesce(p_payment ->> 'notes', '')), ''), p_actor_id, p_actor_name,
       nullif(p_payment ->> 'clientRequestId', ''))
    returning id into v_id;

    perform app.purchase_event(p_demand_id, 'payment_recorded', v.status, v.status, 'staff', p_actor_id, p_actor_name,
      p_bill_id => v_b.id, p_details => jsonb_build_object('paymentId', v_id, 'amount', v_amount, 'method', v_method));
    return (select to_jsonb(p) from public.supplier_payments p where p.id = v_id) || jsonb_build_object('replayed', false);
  end;
  $$;
