-- Freeze a month without an approved opening balance (owner's decision,
-- 2026-12-14). Before this, finance_freeze_month refused a month whose opening
-- was not approved. Now such a month freezes with an opening of Rs. 0 (a draft
-- opening is not approved, so it also counts as 0). The opening fields are left
-- untouched, and the freeze event records `openingApproved: false` beside the
-- 0 used. Every other rule (month ended, not already frozen, the snapshot, the
-- history, closing_recalculated after a reopen) is unchanged.

create or replace function public.finance_freeze_month(
  p_month date, p_actor_id uuid, p_actor_name text, p_actor_role text)
  returns jsonb language plpgsql as $$
declare
  v_row     public.finance_month_ledgers%rowtype;
  v_month   date := date_trunc('month', p_month)::date;
  v_today   date := app.karachi_business_date();
  v_t       record;
  v_closing numeric(14,2);
  v_prev    jsonb;
  v_new     jsonb;
  v_opening numeric(14,2);
begin
  if (v_month + interval '1 month')::date > v_today then
    raise exception 'The finance month % has not ended yet. A month can be frozen from the 1st of the next month.',
      to_char(v_month, 'FMMonth YYYY');
  end if;
  v_row := app.finance_month_row(v_month);
  if v_row.status = 'frozen' then
    raise exception 'The finance month % is already frozen.', to_char(v_month, 'FMMonth YYYY');
  end if;
  -- No approved opening: the month is frozen with an opening of Rs. 0. A draft
  -- is not approved, so it counts as 0 too. The opening fields themselves are
  -- left as they are; the snapshot and the event record the 0 that was used.
  v_opening := case when v_row.opening_status = 'approved' then coalesce(v_row.opening_balance, 0) else 0 end;

  -- Serialise against postings, so no voucher lands between the sum and the freeze.
  perform pg_advisory_xact_lock(hashtext('finance_ledger_post'));
  select * into v_t from public.finance_month_totals(v_month);
  v_closing := v_opening + v_t.total_income - v_t.total_expense;

  -- A month that was frozen before keeps its old snapshot in the history.
  v_prev := case when v_row.closed_at is null then null else jsonb_build_object(
    'totalIncome', v_row.total_income, 'totalExpense', v_row.total_expense,
    'closingBalance', v_row.closing_balance, 'entryCount', v_row.entry_count,
    'closedAt', v_row.closed_at, 'closedBy', v_row.closed_by_name) end;

  update public.finance_month_ledgers set
    status = 'frozen',
    total_income = v_t.total_income,
    total_expense = v_t.total_expense,
    closing_balance = v_closing,
    entry_count = (v_t.income_count + v_t.expense_count)::integer,
    closed_at = now(),
    closed_by = p_actor_id,
    closed_by_name = p_actor_name,
    updated_at = now()
  where id = v_row.id
  returning * into v_row;

  v_new := jsonb_build_object('openingBalance', v_opening,
    'openingApproved', v_row.opening_status = 'approved',
    'totalIncome', v_row.total_income, 'totalExpense', v_row.total_expense,
    'closingBalance', v_row.closing_balance, 'entryCount', v_row.entry_count);

  insert into public.finance_month_ledger_events
    (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
  values (v_month, 'month_frozen', null, v_new, null, p_actor_id, p_actor_name, p_actor_role);
  if v_prev is not null then
    insert into public.finance_month_ledger_events
      (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
    values (v_month, 'closing_recalculated', v_prev, v_new, v_row.reopen_reason,
            p_actor_id, p_actor_name, p_actor_role);
  end if;
  return to_jsonb(v_row);
end;
$$;
