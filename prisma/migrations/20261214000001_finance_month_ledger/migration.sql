-- Monthly Ledger Management (2026-12-14).
--
-- Each finance month is closed and frozen ON ITS OWN:
--
--   closing = opening (set and approved by Admin) + income (RV) − expense (PV)
--
-- A month's closing is NEVER carried into the next month's opening: every
-- month's opening is entered and approved by an Admin, and the previous month's
-- closing is only ever displayed beside it.
--
-- Income and expense are the ledger itself — `ledger_entries` dated in the
-- month, not deleted, excluding the old settings `opening` posting:
--   income  = Σ debit  (the RV vouchers)
--   expense = Σ credit (the PV vouchers)
--
-- Freezing a month snapshots those figures and, through the trigger at the end
-- of this file, refuses every posting, edit, delete, re-date or reversal link on
-- a ledger row dated in that month until an Admin reopens it with a reason.
-- Nothing already in the ledger is changed by a freeze.

-- ── The month record ─────────────────────────────────────────────────────────
create table public.finance_month_ledgers (
  id                     uuid primary key default gen_random_uuid(),
  month                  date not null unique,
  opening_balance        numeric(14,2),
  opening_remarks        text,
  opening_status         text check (opening_status in ('draft', 'approved')),
  opening_created_by     uuid,
  opening_created_by_name text,
  opening_created_at     timestamptz,
  opening_approved_by    uuid,
  opening_approved_by_name text,
  opening_approved_at    timestamptz,
  status                 text not null default 'open' check (status in ('open', 'frozen')),
  is_frozen              boolean generated always as (status = 'frozen') stored,
  total_income           numeric(14,2),
  total_expense          numeric(14,2),
  closing_balance        numeric(14,2),
  entry_count            integer,
  closed_at              timestamptz,
  closed_by              uuid,
  closed_by_name         text,
  reopened_at            timestamptz,
  reopened_by            uuid,
  reopened_by_name       text,
  reopen_reason          text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint finance_month_ledgers_first_of_month check (extract(day from month) = 1),
  -- A frozen month always carries its snapshot and who froze it.
  constraint finance_month_ledgers_frozen_snapshot check (
    status <> 'frozen' or (closing_balance is not null and total_income is not null
      and total_expense is not null and closed_at is not null)),
  -- An opening figure always says whether it is approved.
  constraint finance_month_ledgers_opening_status check (
    (opening_balance is null) = (opening_status is null))
);

comment on table public.finance_month_ledgers is
  'One row per finance month: the Admin-approved opening balance and, once frozen, the month''s income / expense / closing snapshot. A closing is never carried into the next month''s opening.';

-- ── The month's history (append-only) ────────────────────────────────────────
create table public.finance_month_ledger_events (
  id               uuid primary key default gen_random_uuid(),
  month            date not null,
  action           text not null check (action in (
                     'opening_created', 'opening_changed', 'opening_approved',
                     'month_frozen', 'month_reopened', 'closing_recalculated')),
  previous_values  jsonb,
  new_values       jsonb,
  reason           text,
  actor_id         uuid,
  actor_name       text,
  actor_role       text,
  -- clock_timestamp, not now(): several events written by one call (created,
  -- then approved) must still sort in the order they happened.
  created_at       timestamptz not null default clock_timestamp()
);
create index finance_month_ledger_events_month_idx on public.finance_month_ledger_events (month, created_at desc);

create function app.finance_month_events_immutable() returns trigger
  language plpgsql as $$
begin
  raise exception 'finance_month_ledger_events is append-only (% attempted)', tg_op;
end;
$$;

create trigger finance_month_ledger_events_immutable
  before update or delete on public.finance_month_ledger_events
  for each row execute function app.finance_month_events_immutable();

-- ── Totals, from the ledger ──────────────────────────────────────────────────
create function public.finance_month_totals(p_month date)
  returns table (total_income numeric, total_expense numeric, income_count bigint, expense_count bigint)
  language sql stable as $$
  select coalesce(sum(debit), 0)::numeric(14,2),
         coalesce(sum(credit), 0)::numeric(14,2),
         count(*) filter (where debit > 0),
         count(*) filter (where credit > 0)
    from public.ledger_entries
   where deleted_at is null
     and source_type <> 'opening'
     and entry_date >= date_trunc('month', p_month)::date
     and entry_date <  (date_trunc('month', p_month) + interval '1 month')::date;
$$;

-- The month row, created empty on first touch, locked for the caller's transaction.
create function app.finance_month_row(p_month date) returns public.finance_month_ledgers
  language plpgsql as $$
declare
  v_month date := date_trunc('month', p_month)::date;
  v_row   public.finance_month_ledgers%rowtype;
begin
  insert into public.finance_month_ledgers (month) values (v_month)
    on conflict (month) do nothing;
  select * into v_row from public.finance_month_ledgers where month = v_month for update;
  return v_row;
end;
$$;

-- ── Set (and optionally approve) a month's opening balance ───────────────────
create function public.finance_set_month_opening(
  p_month date, p_amount numeric, p_remarks text, p_reason text, p_approve boolean,
  p_actor_id uuid, p_actor_name text, p_actor_role text)
  returns jsonb language plpgsql as $$
declare
  v_row     public.finance_month_ledgers%rowtype;
  v_amount  numeric(14,2) := round(p_amount, 2);
  v_prev    jsonb;
  v_new     jsonb;
  v_reason  text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if p_amount is null then
    raise exception 'Enter the opening balance.';
  end if;
  v_row := app.finance_month_row(p_month);
  if v_row.status = 'frozen' then
    raise exception 'The finance month % is frozen. Reopen it before changing its opening balance.',
      to_char(v_row.month, 'FMMonth YYYY');
  end if;
  if v_row.opening_status = 'approved' and v_reason is null then
    raise exception 'This month''s opening balance is already approved. Give a reason for changing it.';
  end if;

  v_prev := case when v_row.opening_balance is null then null else jsonb_build_object(
    'openingBalance', v_row.opening_balance, 'remarks', v_row.opening_remarks,
    'status', v_row.opening_status) end;

  update public.finance_month_ledgers set
    opening_balance = v_amount,
    opening_remarks = nullif(btrim(coalesce(p_remarks, '')), ''),
    opening_status = case when p_approve then 'approved' else 'draft' end,
    opening_created_by = p_actor_id,
    opening_created_by_name = p_actor_name,
    opening_created_at = now(),
    opening_approved_by = case when p_approve then p_actor_id end,
    opening_approved_by_name = case when p_approve then p_actor_name end,
    opening_approved_at = case when p_approve then now() end,
    updated_at = now()
  where id = v_row.id
  returning * into v_row;

  v_new := jsonb_build_object('openingBalance', v_row.opening_balance,
    'remarks', v_row.opening_remarks, 'status', v_row.opening_status);

  insert into public.finance_month_ledger_events
    (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
  values (v_row.month, case when v_prev is null then 'opening_created' else 'opening_changed' end,
          v_prev, v_new, v_reason, p_actor_id, p_actor_name, p_actor_role);
  if p_approve then
    insert into public.finance_month_ledger_events
      (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
    values (v_row.month, 'opening_approved', null, v_new, null, p_actor_id, p_actor_name, p_actor_role);
  end if;

  return to_jsonb(v_row);
end;
$$;

-- ── Approve a draft opening balance ──────────────────────────────────────────
create function public.finance_approve_month_opening(
  p_month date, p_actor_id uuid, p_actor_name text, p_actor_role text)
  returns jsonb language plpgsql as $$
declare
  v_row public.finance_month_ledgers%rowtype;
begin
  v_row := app.finance_month_row(p_month);
  if v_row.status = 'frozen' then
    raise exception 'The finance month % is frozen.', to_char(v_row.month, 'FMMonth YYYY');
  end if;
  if v_row.opening_balance is null then
    raise exception 'Set this month''s opening balance before approving it.';
  end if;
  if v_row.opening_status = 'approved' then
    raise exception 'This month''s opening balance is already approved.';
  end if;

  update public.finance_month_ledgers set
    opening_status = 'approved',
    opening_approved_by = p_actor_id,
    opening_approved_by_name = p_actor_name,
    opening_approved_at = now(),
    updated_at = now()
  where id = v_row.id
  returning * into v_row;

  insert into public.finance_month_ledger_events
    (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
  values (v_row.month, 'opening_approved', jsonb_build_object('status', 'draft'),
          jsonb_build_object('openingBalance', v_row.opening_balance, 'status', 'approved'),
          null, p_actor_id, p_actor_name, p_actor_role);
  return to_jsonb(v_row);
end;
$$;

-- ── Freeze & close a month ───────────────────────────────────────────────────
create function public.finance_freeze_month(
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
begin
  if (v_month + interval '1 month')::date > v_today then
    raise exception 'The finance month % has not ended yet. A month can be frozen from the 1st of the next month.',
      to_char(v_month, 'FMMonth YYYY');
  end if;
  v_row := app.finance_month_row(v_month);
  if v_row.status = 'frozen' then
    raise exception 'The finance month % is already frozen.', to_char(v_month, 'FMMonth YYYY');
  end if;
  if v_row.opening_status is distinct from 'approved' then
    raise exception 'Approve this month''s opening balance before freezing it (Rs. 0 is allowed).';
  end if;

  -- Serialise against postings, so no voucher lands between the sum and the freeze.
  perform pg_advisory_xact_lock(hashtext('finance_ledger_post'));
  select * into v_t from public.finance_month_totals(v_month);
  v_closing := v_row.opening_balance + v_t.total_income - v_t.total_expense;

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

  v_new := jsonb_build_object('openingBalance', v_row.opening_balance,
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

-- ── Reopen a frozen month (reason mandatory) ─────────────────────────────────
create function public.finance_reopen_month(
  p_month date, p_reason text, p_actor_id uuid, p_actor_name text, p_actor_role text)
  returns jsonb language plpgsql as $$
declare
  v_row    public.finance_month_ledgers%rowtype;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if v_reason is null then
    raise exception 'A reason is required to reopen a frozen month.';
  end if;
  v_row := app.finance_month_row(p_month);
  if v_row.status <> 'frozen' then
    raise exception 'The finance month % is not frozen.', to_char(v_row.month, 'FMMonth YYYY');
  end if;

  update public.finance_month_ledgers set
    status = 'open',
    reopened_at = now(),
    reopened_by = p_actor_id,
    reopened_by_name = p_actor_name,
    reopen_reason = v_reason,
    updated_at = now()
  where id = v_row.id
  returning * into v_row;

  insert into public.finance_month_ledger_events
    (month, action, previous_values, new_values, reason, actor_id, actor_name, actor_role)
  values (v_row.month, 'month_reopened',
          jsonb_build_object('status', 'frozen', 'closingBalance', v_row.closing_balance),
          jsonb_build_object('status', 'open'), v_reason, p_actor_id, p_actor_name, p_actor_role);
  return to_jsonb(v_row);
end;
$$;

-- ── The freeze guard on the ledger ───────────────────────────────────────────
-- Refuses any write to a ledger row dated in a frozen month. The one exception
-- is the running-balance repair (recompute_finance_ledger_balances), which
-- changes `balance` and nothing else: that figure is derived bookkeeping, and a
-- correction in an EARLIER open month must still be able to re-run it.
create function app.finance_month_frozen_guard() returns trigger
  language plpgsql as $$
declare
  v_month date;
begin
  if tg_op = 'UPDATE' and (to_jsonb(new) - 'balance') = (to_jsonb(old) - 'balance') then
    return new;
  end if;

  if tg_op in ('UPDATE', 'DELETE') then
    select month into v_month from public.finance_month_ledgers
     where status = 'frozen' and month = date_trunc('month', old.entry_date)::date;
    if found then
      raise exception 'The finance month % is frozen. Voucher % cannot be changed until an Admin reopens the month.',
        to_char(v_month, 'FMMonth YYYY'), old.voucher_no;
    end if;
  end if;

  if tg_op in ('INSERT', 'UPDATE') then
    select month into v_month from public.finance_month_ledgers
     where status = 'frozen' and month = date_trunc('month', new.entry_date)::date;
    if found then
      raise exception 'The finance month % is frozen. Nothing can be posted to %; post it to an open month or ask an Admin to reopen it.',
        to_char(v_month, 'FMMonth YYYY'), to_char(new.entry_date, 'DD Mon YYYY');
    end if;
    return new;
  end if;
  return old;
end;
$$;

create trigger ledger_entries_month_frozen
  before insert or update or delete on public.ledger_entries
  for each row execute function app.finance_month_frozen_guard();
