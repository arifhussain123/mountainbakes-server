-- A loan payment goes through the finance ledger.
--
--   Paid Payment against a REFUNDABLE loan (we owe it)     → money out → PV-
--   Paid Payment against a RECEIVABLE loan (owed to us)    → money in  → RV-
--
-- Until now the loan register never touched ledger_entries, so cash that was
-- really paid or received against a loan was missing from the Daily Ledger. The
-- loans themselves stay as they were: recording a loan posts no voucher.
--
-- THE RULES (owner, 2026-12-17):
--
--   * A payment is saved as pending_approval. It has no voucher and reduces no
--     balance until a Finance approver approves it.
--   * Approving is one transaction (approve_finance_loan_payment): the voucher,
--     its number and the entry's `posted` status are saved together or not at all.
--   * `settles` says which kind of loan the payment is for, and so which series
--     and side it posts to. It defaults from the client's own loans; a client
--     with both kinds, or none yet, must be told explicitly.
--   * Rejected is final, with a reason: the row stays, in no total.
--   * The entry and its voucher never part. Cancelling or deleting the LN- takes
--     the voucher out of the book (or reverses it, on a closed day); editing,
--     deleting or reversing the voucher in the Daily Ledger does the same to the
--     LN- (trigger ledger_entries_loan_payment_in_step).
--   * Payments already in the register are added to the ledger on their own
--     business dates (last section).
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 1. The register's new columns
-- ---------------------------------------------------------------------------

alter table public.finance_loan_entries
  add column settles          text check (settles in ('refundable_loan', 'receivable_loan')),
  add column ledger_entry_id  uuid unique references public.ledger_entries (id) on delete restrict,
  add column approved_by      uuid references public.users (id) on delete set null,
  add column approved_by_name text,
  add column approved_at      timestamptz;

comment on column public.finance_loan_entries.settles is
  'Paid Payment only: the kind of loan it pays. refundable_loan → PV- (money out), receivable_loan → RV- (money in).';
comment on column public.finance_loan_entries.ledger_entry_id is
  'Paid Payment only: its PV-/RV- voucher, set when it is approved.';
comment on column public.finance_loan_entries.cancel_reason is
  'Why the entry was cancelled, or why a payment was rejected. cancelled_by / cancelled_at are who decided and when.';

alter table public.finance_loan_entries drop constraint finance_loan_entries_status_check;
alter table public.finance_loan_entries add constraint finance_loan_entries_status_check check (
  status in ('pending_approval', 'posted', 'cancelled', 'rejected')
  -- Only a payment goes through approval.
  and (entry_type = 'paid_payment' or status in ('posted', 'cancelled'))
);
alter table public.finance_loan_entries drop constraint finance_loan_entries_cancelled;
alter table public.finance_loan_entries add constraint finance_loan_entries_cancelled check (
  (status in ('cancelled', 'rejected')) = (cancelled_at is not null and coalesce(btrim(cancel_reason), '') <> '')
);

comment on table public.finance_loan_entries is
  'Refundable & Receivable Loans register. Loans debit, payments credit; balances are computed by finance_loan_ledger from posted rows. A payment posts a PV-/RV- to ledger_entries when it is approved; a loan never does.';

-- ---------------------------------------------------------------------------
-- 2. Which kind of loan does this client have?
-- ---------------------------------------------------------------------------

create function app.loan_client_kind(p_client_id uuid) returns text
  language sql stable as $$
    select case
             when bool_or(entry_type = 'refundable_loan') and bool_or(entry_type = 'receivable_loan') then 'both'
             when bool_or(entry_type = 'refundable_loan') then 'refundable_loan'
             when bool_or(entry_type = 'receivable_loan') then 'receivable_loan'
           end
      from public.finance_loan_entries
     where client_id = p_client_id and status = 'posted' and entry_type <> 'paid_payment'
  $$;

comment on function app.loan_client_kind(uuid) is
  'refundable_loan | receivable_loan | both, from the client''s posted loans. Null when there are none.';

-- ---------------------------------------------------------------------------
-- 3. Posting: a payment waits for approval
-- ---------------------------------------------------------------------------

-- Dropped, not replaced: p_settles is a new argument, and two overloads would
-- make the call ambiguous. It is last and optional, so the API version that is
-- live while this runs keeps working.
drop function public.post_finance_loan_entry(uuid, uuid, text, uuid, uuid, date, numeric, text, text, text, uuid, text);

create function public.post_finance_loan_entry(
  p_request_id     uuid,
  p_client_id      uuid,
  p_entry_type     text,
  p_ledger_head_id uuid,
  p_branch_id      uuid,
  p_business_date  date,
  p_amount         numeric,
  p_payment_method text,
  p_description    text,
  p_note           text,
  p_actor_id       uuid,
  p_actor_name     text,
  p_settles        text default null
) returns public.finance_loan_entries
language plpgsql as $$
declare
  v_row    public.finance_loan_entries;
  v_client public.finance_loan_clients;
  v_head   public.ledger_heads;
  v_branch text;
  v_want   text;
  v_kind   text;
  v_settles text;
begin
  -- A retried request (double-clicked Save, a network retry) is the same entry.
  select * into v_row from finance_loan_entries where request_id = p_request_id;
  if v_row.id is not null then
    return v_row;
  end if;

  if p_entry_type not in ('paid_payment', 'refundable_loan', 'receivable_loan') then
    raise exception 'Unknown entry type "%"', p_entry_type using errcode = 'P0001';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Amount must be greater than zero' using errcode = 'P0001';
  end if;
  if p_business_date is null or p_business_date > app.karachi_business_date() then
    raise exception 'That business date has not happened yet' using errcode = 'P0001';
  end if;
  if coalesce(btrim(p_description), '') = '' then
    raise exception 'Description is required' using errcode = 'P0001';
  end if;
  if p_entry_type = 'paid_payment' and coalesce(btrim(p_payment_method), '') = '' then
    raise exception 'Select a payment method' using errcode = 'P0001';
  end if;

  select * into v_client from finance_loan_clients where id = p_client_id;
  if v_client.id is null then
    raise exception 'Client not found' using errcode = 'P0001';
  end if;
  if not v_client.is_active then
    raise exception 'Client % is inactive. Activate the client before recording an entry.', v_client.client_name
      using errcode = 'P0001';
  end if;

  -- A payment must know which kind of loan it pays: that decides PV or RV.
  if p_entry_type = 'paid_payment' then
    v_kind := app.loan_client_kind(p_client_id);
    v_settles := coalesce(nullif(btrim(coalesce(p_settles, '')), ''), nullif(v_kind, 'both'));
    if v_settles is null then
      raise exception 'Choose whether this payment is for a Refundable Loan (PV, money out) or a Receivable Loan (RV, money in)'
        using errcode = 'P0001';
    end if;
    if v_settles not in ('refundable_loan', 'receivable_loan') then
      raise exception 'Unknown loan type "%"', v_settles using errcode = 'P0001';
    end if;
    if v_kind in ('refundable_loan', 'receivable_loan') and v_kind <> v_settles then
      raise exception '% has only a %. Record this payment as %.', v_client.client_name,
        case v_kind when 'refundable_loan' then 'Refundable Loan' else 'Receivable Loan' end,
        case v_kind when 'refundable_loan' then 'PV — money paid out' else 'RV — money received' end
        using errcode = 'P0001';
    end if;
  end if;

  -- Money coming in is classified under an Income head, money going out under an
  -- Expense head; the loans keep the lists they had (Receivable → Income). The
  -- head never decides the side — the type does.
  v_want := case when p_entry_type = 'receivable_loan' or v_settles = 'receivable_loan' then 'income' else 'expense' end;
  select * into v_head from ledger_heads where id = p_ledger_head_id;
  if v_head.id is null then
    raise exception 'Ledger head not found' using errcode = 'P0001';
  end if;
  if not v_head.is_active then
    raise exception 'Ledger head % is inactive', v_head.name using errcode = 'P0001';
  end if;
  if v_head.type::text <> v_want then
    raise exception 'Select an % ledger head for this entry', v_want using errcode = 'P0001';
  end if;

  if p_branch_id is not null then
    select name into v_branch from branches where id = p_branch_id;
    if v_branch is null then
      raise exception 'Branch not found' using errcode = 'P0001';
    end if;
  end if;

  insert into finance_loan_entries (
    voucher_no, client_id, entry_type, ledger_head_id, ledger_head_name, branch_id, branch_name,
    business_date, amount, debit, credit, payment_method, description, note, request_id,
    created_by, created_by_name, settles, status
  ) values (
    app.next_finance_number('finance_loan_voucher', 'LN'), p_client_id, p_entry_type, v_head.id, v_head.name,
    p_branch_id, v_branch, p_business_date, round(p_amount, 2),
    case when p_entry_type = 'paid_payment' then 0 else round(p_amount, 2) end,
    case when p_entry_type = 'paid_payment' then round(p_amount, 2) else 0 end,
    case when p_entry_type = 'paid_payment' then btrim(p_payment_method) end,
    btrim(p_description), nullif(btrim(coalesce(p_note, '')), ''), p_request_id,
    p_actor_id, p_actor_name, v_settles,
    case when p_entry_type = 'paid_payment' then 'pending_approval' else 'posted' end
  )
  -- Two concurrent requests with one request_id: the loser returns the winner.
  on conflict (request_id) do nothing
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from finance_loan_entries where request_id = p_request_id;
  end if;
  return v_row;
end;
$$;

comment on function public.post_finance_loan_entry(uuid, uuid, text, uuid, uuid, date, numeric, text, text, text, uuid, text, text) is
  'Save one loan register entry atomically with its LN- voucher. A loan is posted at once; a payment is saved pending_approval. Replays by request_id. P0001 on any refused rule.';

-- ---------------------------------------------------------------------------
-- 4. Approve = post the PV-/RV-, atomically
-- ---------------------------------------------------------------------------

-- The one place a loan payment becomes a voucher. Cash moves Cash in Hand;
-- every other method reaches the bank account.
create function app.book_loan_payment(
  p_row              public.finance_loan_entries,
  p_approved_by      uuid,
  p_approved_by_name text
) returns public.ledger_entries
  language plpgsql as $$
  declare
    v_client text;
    v_in     boolean := p_row.settles = 'receivable_loan';
    v_entry  public.ledger_entries;
  begin
    select client_name into v_client from public.finance_loan_clients where id = p_row.client_id;
    v_entry := public.post_finance_ledger_entry(
      p_entry_date       => p_row.business_date,
      p_ledger_head_id   => p_row.ledger_head_id,
      p_description      => case when v_in then 'Loan received from ' else 'Loan paid to ' end
                            || v_client || ' — ' || p_row.description || ' (' || p_row.voucher_no || ')',
      p_debit            => case when v_in then p_row.amount else 0 end,
      p_credit           => case when v_in then 0 else p_row.amount end,
      p_account          => (case when p_row.payment_method = 'cash' then 'cash' else 'bank' end)::public.finance_account,
      p_source_type      => 'loan_payment',
      p_source_id        => p_row.id,
      p_branch_id        => p_row.branch_id,
      p_branch_name      => p_row.branch_name,
      p_payment_method   => p_row.payment_method,
      p_approved_by      => p_approved_by,
      p_approved_by_name => p_approved_by_name,
      p_created_by       => p_row.created_by,
      p_created_by_name  => p_row.created_by_name
    );
    return v_entry;
  end;
  $$;

create function public.approve_finance_loan_payment(
  p_id         uuid,
  p_actor_id   uuid,
  p_actor_name text
) returns public.finance_loan_entries
  language plpgsql as $$
  declare
    v_row   public.finance_loan_entries;
    v_head  public.ledger_heads;
    v_entry public.ledger_entries;
  begin
    -- Two approvers at once: the second waits here, then finds it posted.
    select * into v_row from public.finance_loan_entries where id = p_id for update;
    if v_row.id is null then
      raise exception 'Loan entry not found' using errcode = 'P0002';
    end if;
    if v_row.entry_type <> 'paid_payment' then
      raise exception '% is a loan, not a payment. Only a payment is approved.', v_row.voucher_no using errcode = 'P0001';
    end if;
    if v_row.status <> 'pending_approval' then
      raise exception '% is already %', v_row.voucher_no,
        case v_row.status when 'posted' then 'approved' else v_row.status end using errcode = 'P0001';
    end if;
    if exists (select 1 from public.finance_day_closings where business_date = v_row.business_date) then
      raise exception 'The finance day % is closed, so % cannot be posted on it. Reject it and enter it again on an open date.',
        to_char(v_row.business_date, 'DD-Mon-YYYY'), v_row.voucher_no using errcode = 'P0001';
    end if;
    select * into v_head from public.ledger_heads where id = v_row.ledger_head_id;
    if not v_head.is_active then
      raise exception 'Ledger head % is inactive. Activate it, or reject % and enter it again under another head.',
        v_head.name, v_row.voucher_no using errcode = 'P0001';
    end if;

    v_entry := app.book_loan_payment(v_row, p_actor_id, p_actor_name);

    update public.finance_loan_entries
       set status = 'posted', ledger_entry_id = v_entry.id,
           approved_by = p_actor_id, approved_by_name = p_actor_name, approved_at = now()
     where id = p_id
    returning * into v_row;
    return v_row;
  end;
  $$;

comment on function public.approve_finance_loan_payment(uuid, uuid, text) is
  'Approve a pending loan payment: posts its PV- (refundable loan, money out) or RV- (receivable loan, money in) and marks it posted, in one transaction. P0001 if not pending, or the day, month or head is closed to it; P0002 if missing.';

create function public.reject_finance_loan_payment(
  p_id         uuid,
  p_reason     text,
  p_actor_id   uuid,
  p_actor_name text
) returns public.finance_loan_entries
  language plpgsql as $$
  declare
    v_row public.finance_loan_entries;
  begin
    select * into v_row from public.finance_loan_entries where id = p_id for update;
    if v_row.id is null then
      raise exception 'Loan entry not found' using errcode = 'P0002';
    end if;
    if v_row.status <> 'pending_approval' then
      raise exception '% is %. Only a payment waiting for approval can be rejected.', v_row.voucher_no,
        case v_row.status when 'posted' then 'already approved' else v_row.status end using errcode = 'P0001';
    end if;
    if coalesce(btrim(p_reason), '') = '' then
      raise exception 'Say why this payment is being rejected' using errcode = 'P0001';
    end if;

    update public.finance_loan_entries
       set status = 'rejected', cancel_reason = btrim(p_reason),
           cancelled_by = p_actor_id, cancelled_by_name = p_actor_name, cancelled_at = now()
     where id = p_id
    returning * into v_row;
    return v_row;
  end;
  $$;

comment on function public.reject_finance_loan_payment(uuid, text, uuid, text) is
  'Reject a pending loan payment with a reason. No voucher was posted; the row is kept, in no total. P0001 if not pending; P0002 if missing.';

-- ---------------------------------------------------------------------------
-- 5. Cancelling takes the voucher with it
-- ---------------------------------------------------------------------------

create or replace function public.cancel_finance_loan_entry(
  p_id         uuid,
  p_reason     text,
  p_actor_id   uuid,
  p_actor_name text
) returns public.finance_loan_entries
language plpgsql as $$
declare
  v_row public.finance_loan_entries;
begin
  select * into v_row from finance_loan_entries where id = p_id for update;
  if v_row.id is null then
    raise exception 'Loan entry not found' using errcode = 'P0002';
  end if;
  if v_row.status not in ('posted', 'pending_approval') then
    raise exception 'Voucher % is already %', v_row.voucher_no, v_row.status using errcode = 'P0001';
  end if;
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'Say why this entry is being cancelled' using errcode = 'P0001';
  end if;

  update finance_loan_entries set
    status = 'cancelled', cancel_reason = btrim(p_reason),
    cancelled_by = p_actor_id, cancelled_by_name = p_actor_name, cancelled_at = now()
   where id = p_id
  returning * into v_row;

  -- An approved payment's PV-/RV-: removed on an open day, reversed today on a
  -- closed one. In a frozen month the guard refuses, and the cancel with it.
  if v_row.ledger_entry_id is not null then
    perform app.remove_or_reverse_ledger_entry(
      v_row.ledger_entry_id, btrim(p_reason) || ' (' || v_row.voucher_no || ' cancelled)', p_actor_id, p_actor_name, null, null);
  end if;
  return v_row;
end;
$$;

comment on function public.cancel_finance_loan_entry(uuid, text, uuid, text) is
  'Cancel a loan entry (posted, or a payment still pending) with a reason. The row is kept and leaves every balance; an approved payment''s PV-/RV- is removed, or reversed today on a closed day. P0001 if already cancelled or rejected; P0002 if missing.';

-- From the voucher's side: the Daily Ledger and the Help Desk can correct or
-- remove a PV-/RV- directly. The payment follows, so the client's balance and
-- the cash book cannot say different things.
create function app.loan_payment_follow_voucher() returns trigger
  language plpgsql as $$
  begin
    if (new.deleted_at is not null and old.deleted_at is null)
       or (new.status = 'reversed' and old.status <> 'reversed') then
      update public.finance_loan_entries
         set status            = 'cancelled',
             cancel_reason     = 'Voucher ' || new.voucher_no || case when new.deleted_at is not null then ' was deleted' else ' was reversed' end
                                 || coalesce(': ' || nullif(btrim(new.delete_reason), ''), ''),
             cancelled_by      = new.deleted_by,
             cancelled_by_name = new.deleted_by_name,
             cancelled_at      = now()
       where ledger_entry_id = new.id and status = 'posted';
    else
      update public.finance_loan_entries
         set amount           = greatest(new.debit, new.credit),
             credit           = greatest(new.debit, new.credit),
             business_date    = new.entry_date,
             ledger_head_id   = new.ledger_head_id,
             ledger_head_name = new.ledger_head_name,
             branch_id        = new.branch_id,
             branch_name      = new.branch_name,
             payment_method   = coalesce(new.payment_method, payment_method)
       where ledger_entry_id = new.id and status = 'posted';
    end if;
    return null;
  end;
  $$;

create trigger ledger_entries_loan_payment_in_step
  after update on public.ledger_entries
  for each row
  when (old.source_type = 'loan_payment'
        and (old.debit, old.credit, old.status, old.deleted_at, old.entry_date, old.ledger_head_id, old.branch_id, old.payment_method)
            is distinct from
            (new.debit, new.credit, new.status, new.deleted_at, new.entry_date, new.ledger_head_id, new.branch_id, new.payment_method))
  execute function app.loan_payment_follow_voucher();

-- ---------------------------------------------------------------------------
-- 6. Reading: the voucher, who approved it, and what is still waiting
-- ---------------------------------------------------------------------------

create or replace function public.finance_loan_ledger(
  p_from           date,
  p_to             date,
  p_client_id      uuid default null,
  p_branch_id      uuid default null,
  p_entry_type     text default null,
  p_ledger_head_id uuid default null,
  p_payment_method text default null,
  p_status         text default null,
  p_search         text default null,
  p_limit          integer default 50,
  p_offset         integer default 0
) returns jsonb
language plpgsql stable as $$
declare
  v_q      text := nullif(lower(btrim(coalesce(p_search, ''))), '');
  v_limit  int := least(greatest(coalesce(p_limit, 50), 1), 1000);
  v_offset int := greatest(coalesce(p_offset, 0), 0);
  v_out    jsonb;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'invalid date range' using errcode = '22023';
  end if;

  with f as (
    select e.*, c.client_code, c.client_name, c.company_name, l.voucher_no as ledger_voucher_no,
           sum(case when e.status = 'posted' then e.debit - e.credit else 0 end)
             over (order by e.business_date, e.seq rows between unbounded preceding and current row) as balance
      from finance_loan_entries e
      join finance_loan_clients c on c.id = e.client_id
      left join ledger_entries l on l.id = e.ledger_entry_id
     where e.business_date <= p_to
       and (p_client_id is null or e.client_id = p_client_id)
       and (p_branch_id is null or e.branch_id = p_branch_id)
       and (p_entry_type is null or e.entry_type = p_entry_type)
       and (p_ledger_head_id is null or e.ledger_head_id = p_ledger_head_id)
       and (p_payment_method is null or e.payment_method = p_payment_method)
       and (v_q is null
            or lower(e.voucher_no) like '%' || v_q || '%'
            or lower(coalesce(l.voucher_no, '')) like '%' || v_q || '%'
            or lower(c.client_name) like '%' || v_q || '%'
            or lower(coalesce(c.company_name, '')) like '%' || v_q || '%'
            or lower(c.client_code) like '%' || v_q || '%'
            or lower(e.description) like '%' || v_q || '%'
            or lower(e.ledger_head_name) like '%' || v_q || '%'
            or lower(coalesce(e.branch_name, '')) like '%' || v_q || '%'
            or e.id::text = v_q)
  ),
  w as (
    select * from f
     where business_date >= p_from
       and (p_status is null or status = p_status)
  ),
  opening as (
    select coalesce(sum(debit - credit), 0) as v
      from f where business_date < p_from and status = 'posted'
  ),
  totals as (
    select count(*) as n,
           coalesce(sum(debit) filter (where status = 'posted'), 0) as debit,
           coalesce(sum(credit) filter (where status = 'posted'), 0) as credit,
           count(*) filter (where status = 'pending_approval') as pending_count,
           coalesce(sum(amount) filter (where status = 'pending_approval'), 0) as pending_amount
      from w
  ),
  page as (
    select * from w order by business_date, seq limit v_limit offset v_offset
  )
  select jsonb_build_object(
    'openingBalance', (select v from opening),
    'totalDebit',     (select debit from totals),
    'totalCredit',    (select credit from totals),
    'closingBalance', (select v from opening) + (select debit - credit from totals),
    'count',          (select n from totals),
    'pendingCount',   (select pending_count from totals),
    'pendingAmount',  (select pending_amount from totals),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'voucherNo', p.voucher_no, 'seq', p.seq,
        'clientId', p.client_id, 'clientCode', p.client_code, 'clientName', p.client_name,
        'companyName', p.company_name, 'entryType', p.entry_type,
        'ledgerHeadId', p.ledger_head_id, 'ledgerHeadName', p.ledger_head_name,
        'branchId', p.branch_id, 'branchName', p.branch_name,
        'businessDate', p.business_date, 'amount', p.amount, 'debit', p.debit, 'credit', p.credit,
        'balance', p.balance, 'paymentMethod', p.payment_method,
        'description', p.description, 'note', p.note, 'status', p.status,
        'settles', p.settles, 'ledgerEntryId', p.ledger_entry_id, 'ledgerVoucherNo', p.ledger_voucher_no,
        'approvedByName', p.approved_by_name, 'approvedAt', p.approved_at,
        'cancelReason', p.cancel_reason, 'cancelledByName', p.cancelled_by_name, 'cancelledAt', p.cancelled_at,
        'createdByName', p.created_by_name, 'createdAt', p.created_at
      ) order by p.business_date, p.seq)
      from page p
    ), '[]'::jsonb)
  ) into v_out;

  return v_out;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Help Desk: amend and delete move the voucher too
-- ---------------------------------------------------------------------------
-- Re-created from 20261217000001 with the loan_entry arm changed; every other
-- arm is the same.

create or replace function public.amend_finance_record(p_reference_type text, p_reference_id uuid, p_field text, p_new_value text, p_reason text, p_actor_id uuid, p_actor_name text, p_entry_date date DEFAULT NULL::date) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'app'
    AS $_$
  declare
    v_date     date := coalesce(p_entry_date, (timezone('Asia/Karachi', now()))::date);
    v_old      text;
    v_new      text := btrim(coalesce(p_new_value, ''));
    v_num      numeric;
    v_ref      text;
    v_ledger   jsonb := jsonb_build_object('ledgerAmended', false);
    v_entry    uuid;
    v_status   text;
  begin
    if p_reference_id is null then
      raise exception 'nothing to amend: the query names no finance record';
    end if;
    if length(btrim(coalesce(p_reason, ''))) = 0 then
      raise exception 'an amendment must carry a reason';
    end if;

    -- Numeric fields are parsed once, here, so a malformed figure fails before
    -- anything is written rather than half-way through a multi-column update.
    -- Migration 120: `note` and `paymentMethod` (cash transfers) are text too.
    if p_field not in ('description', 'notes', 'note', 'paymentMethod') then
      begin
        v_num := round(v_new::numeric, 2);
      exception when others then
        raise exception '"%" is not a valid amount for field %', p_new_value, p_field;
      end;
      if v_num < 0 then
        raise exception 'a finance amount cannot be negative (got %)', v_num;
      end if;
    end if;

    case p_reference_type

      -- -------------------------------------------------------------------
      -- ledger_entry — the book itself. There is no in-place edit here at any
      -- price: migration 52's trigger refuses one, and this function does not
      -- open the window that would let it through. An amendment IS the
      -- reversal-and-repost, which is why this branch does nothing else.
      -- -------------------------------------------------------------------
      when 'ledger_entry' then
        select voucher_no,
               case when debit > 0 then debit else credit end::text,
               status
          into v_ref, v_old, v_status
          from ledger_entries where id = p_reference_id and deleted_at is null;
        if v_ref is null then
          raise exception 'ledger entry not found, or it has already been deleted';
        end if;
        if p_field <> 'amount' then
          raise exception
            'a posted voucher may only be amended by amount. Its description, date and head '
            'are part of the entry and cannot be rewritten — post a corrected entry instead.';
        end if;
        v_ledger := app.amend_document_ledger(p_reference_id, v_num, p_reason, p_actor_id, p_actor_name, v_date);

      -- -------------------------------------------------------------------
      when 'finance_transaction' then
        select txn_no, status::text, ledger_entry_id into v_ref, v_status, v_entry
          from finance_transactions where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'transaction not found, or already deleted'; end if;

        case p_field
          when 'amount' then
            select amount::text into v_old from finance_transactions where id = p_reference_id;
            update finance_transactions set amount = v_num where id = p_reference_id;
            if v_status in ('posted', 'locked') then
              v_ledger := app.amend_document_ledger(v_entry, v_num, p_reason, p_actor_id, p_actor_name, v_date);
              update finance_transactions
                 set ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
               where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
            end if;
          when 'description' then
            select description into v_old from finance_transactions where id = p_reference_id;
            update finance_transactions set description = v_new where id = p_reference_id;
          else
            raise exception 'field "%" is not amendable on a transaction (amount, description)', p_field;
        end case;

      -- -------------------------------------------------------------------
      -- salary_payment — net_salary is gross + bonus − deductions, so a
      -- component change restates it. The ledger carries the NET.
      -- -------------------------------------------------------------------
      when 'salary_payment' then
        select salary_no, status::text, ledger_entry_id into v_ref, v_status, v_entry
          from salary_payments where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'salary payment not found, or already deleted'; end if;

        case p_field
          when 'grossSalary' then
            select gross_salary::text into v_old from salary_payments where id = p_reference_id;
            update salary_payments
               set gross_salary = v_num, net_salary = v_num + bonus - deductions
             where id = p_reference_id;
          when 'bonus' then
            select bonus::text into v_old from salary_payments where id = p_reference_id;
            update salary_payments
               set bonus = v_num, net_salary = gross_salary + v_num - deductions
             where id = p_reference_id;
          when 'deductions' then
            select deductions::text into v_old from salary_payments where id = p_reference_id;
            update salary_payments
               set deductions = v_num, net_salary = gross_salary + bonus - v_num
             where id = p_reference_id;
          else
            raise exception
              'field "%" is not amendable on a salary payment (grossSalary, bonus, deductions). '
              'netSalary is derived from the three and cannot be set directly.', p_field;
        end case;

        if v_status in ('posted', 'locked') then
          v_ledger := app.amend_document_ledger(
            v_entry, (select net_salary from salary_payments where id = p_reference_id),
            p_reason, p_actor_id, p_actor_name, v_date);
          update salary_payments
             set ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
           where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
        end if;

      -- -------------------------------------------------------------------
      -- employee_advance — total_amount = advance + bonus + loan, enforced by
      -- employee_advances_total_matches, so every component restates it.
      -- -------------------------------------------------------------------
      when 'employee_advance' then
        select advance_no, status::text, ledger_entry_id into v_ref, v_status, v_entry
          from employee_advances where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'employee advance not found, or already deleted'; end if;

        case p_field
          when 'advanceAmount' then
            select advance_amount::text into v_old from employee_advances where id = p_reference_id;
            update employee_advances
               set advance_amount = v_num, total_amount = v_num + bonus_amount + loan_amount
             where id = p_reference_id;
          when 'bonusAmount' then
            select bonus_amount::text into v_old from employee_advances where id = p_reference_id;
            update employee_advances
               set bonus_amount = v_num, total_amount = advance_amount + v_num + loan_amount
             where id = p_reference_id;
          when 'loanAmount' then
            select loan_amount::text into v_old from employee_advances where id = p_reference_id;
            update employee_advances
               set loan_amount = v_num, total_amount = advance_amount + bonus_amount + v_num
             where id = p_reference_id;
          else
            raise exception
              'field "%" is not amendable on an employee advance (advanceAmount, bonusAmount, loanAmount). '
              'totalAmount is their sum and is enforced by a CHECK.', p_field;
        end case;

        if v_status in ('posted', 'locked') then
          v_ledger := app.amend_document_ledger(
            v_entry, (select total_amount from employee_advances where id = p_reference_id),
            p_reason, p_actor_id, p_actor_name, v_date);
          update employee_advances
             set ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
           where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
        end if;

      -- -------------------------------------------------------------------
      when 'partner_expense' then
        select expense_no, status::text, ledger_entry_id into v_ref, v_status, v_entry
          from partner_expenses where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'partner expense not found, or already deleted'; end if;

        case p_field
          when 'amount' then
            select amount::text into v_old from partner_expenses where id = p_reference_id;
            update partner_expenses set amount = v_num where id = p_reference_id;
            if v_status in ('posted', 'locked') then
              v_ledger := app.amend_document_ledger(v_entry, v_num, p_reason, p_actor_id, p_actor_name, v_date);
              update partner_expenses
                 set ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
               where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
            end if;
          when 'description' then
            select description into v_old from partner_expenses where id = p_reference_id;
            update partner_expenses set description = v_new where id = p_reference_id;
          else
            raise exception 'field "%" is not amendable on a partner expense (amount, description)', p_field;
        end case;

      -- -------------------------------------------------------------------
      -- branch_share_payment — two money columns posting to two DIFFERENT
      -- vouchers (the share and the bonus), so each amends its own.
      -- -------------------------------------------------------------------
      when 'branch_share_payment' then
        select payment_no, status::text into v_ref, v_status
          from branch_share_payments where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'branch share payment not found, or already deleted'; end if;

        case p_field
          when 'amount' then
            select amount::text, ledger_entry_id into v_old, v_entry
              from branch_share_payments where id = p_reference_id;
            update branch_share_payments set amount = v_num where id = p_reference_id;
            if v_status in ('posted', 'locked') then
              v_ledger := app.amend_document_ledger(v_entry, v_num, p_reason, p_actor_id, p_actor_name, v_date);
              update branch_share_payments
                 set ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
               where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
            end if;
          when 'bonus' then
            select bonus::text, bonus_ledger_entry_id into v_old, v_entry
              from branch_share_payments where id = p_reference_id;
            update branch_share_payments set bonus = v_num where id = p_reference_id;
            if v_status in ('posted', 'locked') then
              v_ledger := app.amend_document_ledger(v_entry, v_num, p_reason, p_actor_id, p_actor_name, v_date);
              update branch_share_payments
                 set bonus_ledger_entry_id = (v_ledger ->> 'correctedEntryId')::uuid
               where id = p_reference_id and (v_ledger ->> 'ledgerAmended')::boolean;
            end if;
          else
            raise exception 'field "%" is not amendable on a branch share payment (amount, bonus)', p_field;
        end case;

      -- -------------------------------------------------------------------
      -- income_approval — the one type with no `ledger_entry_id`. Approving a
      -- branch's day posts SEVERAL vouchers (the company share, the branch
      -- share) and the row keeps no handle on them, so there is nothing here to
      -- reverse-and-repost against. Amending a POSTED day would therefore
      -- restate the approval while leaving the book untouched — the exact
      -- disagreement this function exists to prevent.
      --
      -- So it is refused, with the correction that does work: amend the
      -- vouchers themselves, which the raiser can cite by their RV-/PV- numbers.
      -- -------------------------------------------------------------------
      when 'income_approval' then
        select reference_no, status::text into v_ref, v_status
          from finance_income_approvals where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'branch income record not found, or already deleted'; end if;
        -- NOT 'posted': finance_income_status has no such value. Its states are
        -- pending_verification / pending_approval / approved / rejected, and
        -- APPROVAL is the posting step — approveIncome stamps posted_at and
        -- writes the company- and branch-share vouchers in the same breath.
        -- Guarding on 'posted' here would be a condition that never fires, and
        -- an approved day would be quietly restated behind the ledger's back.
        if v_status = 'approved' then
          raise exception
            'branch income % is approved and already posted to the ledger. Its figures cannot be '
            'amended here, because the row keeps no link to the vouchers it produced — amend those '
            'vouchers directly by their RV-/PV- numbers so the book and the approval stay in step.', v_ref;
        end if;

        case p_field
          when 'totalAmount' then
            select total_amount::text into v_old from finance_income_approvals where id = p_reference_id;
            update finance_income_approvals
               set total_amount  = v_num,
                   net_amount    = v_num - branch_expenses,
                   company_share = round((v_num - branch_expenses) * company_share_pct / 100, 2),
                   branch_share  = round((v_num - branch_expenses) * branch_share_pct  / 100, 2)
             where id = p_reference_id;
          when 'branchExpenses' then
            select branch_expenses::text into v_old from finance_income_approvals where id = p_reference_id;
            update finance_income_approvals
               set branch_expenses = v_num,
                   net_amount      = total_amount - v_num,
                   company_share   = round((total_amount - v_num) * company_share_pct / 100, 2),
                   branch_share    = round((total_amount - v_num) * branch_share_pct  / 100, 2)
             where id = p_reference_id;
          else
            raise exception
              'field "%" is not amendable on branch income (totalAmount, branchExpenses). '
              'The net and the two shares are derived from them.', p_field;
        end case;

      -- -------------------------------------------------------------------
      -- cash_transfer (migrations 120, 121) — a branch deposit, CT-000001.
      --
      -- Since 121 the figures are the three channels and Fuel Charges. The
      -- Total (`amount`) is never keyed: it is recomputed from the channels in
      -- the same UPDATE, and the table's CHECK holds it there. A changed figure
      -- on an APPROVED deposit reverses the voucher of the slice that changed
      -- and posts its replacement (app.repost_cash_transfer_ledger),
      -- so the book never keeps a stale amount. A rejected deposit is final; a
      -- pending one is edited in place and Finance approves the corrected row.
      -- -------------------------------------------------------------------
      when 'cash_transfer' then
        select transfer_no, status::text, ledger_entry_id
          into v_ref, v_status, v_entry
          from cash_transfers where id = p_reference_id and deleted_at is null;
        if v_ref is null then raise exception 'cash transfer not found, or already deleted'; end if;
        if v_status = 'rejected' then
          raise exception
            'cash transfer % was rejected and is final. Nothing was booked for it; the branch '
            'records a new transfer instead.', v_ref;
        end if;

        case p_field
          when 'cashAmount', 'easypaisaAmount', 'bankAmount', 'fuelCharges' then
            select (case p_field
                      when 'cashAmount'      then cash_amount
                      when 'easypaisaAmount' then easypaisa_amount
                      when 'bankAmount'      then bank_amount
                      else fuel_charges
                    end)::text
              into v_old from cash_transfers where id = p_reference_id;

            update cash_transfers
               set cash_amount      = case when p_field = 'cashAmount'      then v_num else cash_amount end,
                   easypaisa_amount = case when p_field = 'easypaisaAmount' then v_num else easypaisa_amount end,
                   bank_amount      = case when p_field = 'bankAmount'      then v_num else bank_amount end,
                   fuel_charges     = case when p_field = 'fuelCharges'     then v_num else fuel_charges end,
                   amount           = (case when p_field = 'cashAmount'      then v_num else cash_amount end)
                                    + (case when p_field = 'easypaisaAmount' then v_num else easypaisa_amount end)
                                    + (case when p_field = 'bankAmount'      then v_num else bank_amount end),
                   -- The single legacy method no longer describes a re-split row.
                   payment_method   = null,
                   updated_by       = p_actor_id,
                   updated_by_name  = p_actor_name
             where id = p_reference_id
               and (case when p_field = 'cashAmount'      then v_num else cash_amount end)
                 + (case when p_field = 'easypaisaAmount' then v_num else easypaisa_amount end)
                 + (case when p_field = 'bankAmount'      then v_num else bank_amount end)
                 + (case when p_field = 'fuelCharges'     then v_num else fuel_charges end) > 0;
            if not found then
              raise exception
                'cash deposit % would have every amount at 0. Delete the record instead.', v_ref;
            end if;

            if v_status = 'approved' and v_old::numeric <> v_num then
              v_ledger := app.repost_cash_transfer_ledger(p_reference_id, p_reason, p_actor_id, p_actor_name, v_date);
            end if;

          when 'note' then
            select coalesce(note, '') into v_old from cash_transfers where id = p_reference_id;
            update cash_transfers
               set note = nullif(v_new, ''), updated_by = p_actor_id, updated_by_name = p_actor_name
             where id = p_reference_id;

          when 'amount', 'paymentMethod' then
            raise exception
              'since migration 121 a cash deposit is corrected by its Cash, Easypaisa, Bank and Fuel '
              'Charges figures — the Total follows from them and there is no single method to change';

          else
            raise exception
              'field "%" is not amendable on a cash transfer (cashAmount, easypaisaAmount, bankAmount, fuelCharges, note)',
              p_field;
        end case;

      -- -------------------------------------------------------------------
      -- loan_entry — a Refundable & Receivable Loans register entry, LN-000001.
      -- The register computes every balance when it is read
      -- (finance_loan_ledger), so restating the amount restates every running
      -- balance after it. An APPROVED payment also has a PV-/RV- in the finance
      -- ledger (migration 20261217000003): its amount is corrected in the same
      -- transaction, or — on a closed day or frozen month — nothing is saved.
      -- A cancelled or rejected entry is final.
      -- -------------------------------------------------------------------
      when 'loan_entry' then
        select voucher_no, status, ledger_entry_id into v_ref, v_status, v_entry
          from finance_loan_entries where id = p_reference_id for update;
        if v_ref is null then raise exception 'loan entry not found'; end if;
        if v_status in ('cancelled', 'rejected') then
          raise exception 'loan entry % is % and cannot be amended. Post a new entry instead.', v_ref, v_status;
        end if;

        case p_field
          when 'amount' then
            if v_num <= 0 then
              raise exception 'a loan entry amount must be greater than zero';
            end if;
            select amount::text into v_old from finance_loan_entries where id = p_reference_id;
            update finance_loan_entries
               set amount = v_num,
                   debit  = case when entry_type = 'paid_payment' then 0 else v_num end,
                   credit = case when entry_type = 'paid_payment' then v_num else 0 end
             where id = p_reference_id;
            if v_status = 'posted' and v_entry is not null then
              v_ledger := app.amend_document_ledger(v_entry, v_num, p_reason, p_actor_id, p_actor_name, v_date);
            end if;
          when 'description' then
            if v_new = '' then
              raise exception 'a loan entry needs a description';
            end if;
            select description into v_old from finance_loan_entries where id = p_reference_id;
            update finance_loan_entries set description = v_new where id = p_reference_id;
          when 'note' then
            select coalesce(note, '') into v_old from finance_loan_entries where id = p_reference_id;
            update finance_loan_entries set note = nullif(v_new, '') where id = p_reference_id;
          else
            raise exception
              'field "%" is not amendable on a loan entry (amount, description, note). A wrong client, '
              'type, head or date is a different entry: delete this one and post the right one.', p_field;
        end case;

      else
        raise exception 'unknown finance reference type "%"', p_reference_type;
    end case;

    return jsonb_build_object(
      'referenceType',  p_reference_type,
      'referenceNo',    v_ref,
      'field',          p_field,
      'originalValue',  v_old,
      'newValue',       coalesce(v_num::text, v_new),
      -- Null when either side is not a number — a description change has no
      -- difference, and reporting 0 there would read as "nothing moved".
      'difference',     case when v_num is not null and v_old ~ '^-?[0-9]+(\.[0-9]+)?$'
                             then v_num - v_old::numeric end,
      'ledger',         v_ledger
    );
  end;
  $_$;

create or replace function public.soft_delete_finance_record(p_reference_type text, p_reference_id uuid, p_reason text, p_actor_id uuid, p_actor_name text, p_query_id uuid, p_query_no text)
  returns jsonb
  language plpgsql security definer
  set search_path to 'public', 'app'
  as $$
  declare
    v_ref       text;
    v_recompute jsonb;
    v_ct_ledger jsonb;
    v_out       jsonb;
    v_reversed  text;
    v_entry     uuid;
    v_bonus     uuid;
    v_eid       uuid;
    v_removed   text[] := '{}';
    v_rev_list  text[] := '{}';
  begin
    if p_reference_id is null then
      return jsonb_build_object('deleted', false, 'reason', 'the query names no finance record');
    end if;
    if length(btrim(coalesce(p_reason, ''))) = 0 then
      raise exception 'a deletion must carry a reason';
    end if;

    case p_reference_type

      -- An RV / PV: removed on an open day, reversed today on a signed-off one.
      when 'ledger_entry' then
        v_out := app.remove_or_reverse_ledger_entry(
          p_reference_id, p_reason, p_actor_id, p_actor_name, p_query_id, p_query_no);
        case v_out ->> 'action'
          when 'deleted' then
            v_ref := v_out ->> 'voucherNo';
            v_recompute := v_out -> 'recompute';
          when 'reversed' then
            v_ref := v_out ->> 'voucherNo';
            v_reversed := (v_out ->> 'voucherNo') || ' → ' || (v_out ->> 'reversalVoucherNo');
          when 'kept' then
            return jsonb_build_object('deleted', false, 'reason',
              (v_out ->> 'voucherNo') || ' is already reversed on a closed day and stays as it is');
          else
            v_ref := null;
        end case;

      when 'income_approval' then
        update finance_income_approvals
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning reference_no into v_ref;

      when 'finance_transaction' then
        update finance_transactions
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning txn_no into v_ref;

      when 'salary_payment' then
        update salary_payments
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning salary_no, ledger_entry_id into v_ref, v_entry;

      when 'employee_advance' then
        update employee_advances
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning advance_no, ledger_entry_id into v_ref, v_entry;

      when 'partner_expense' then
        update partner_expenses
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning expense_no into v_ref;

      when 'branch_share_payment' then
        update branch_share_payments
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning payment_no into v_ref;

      -- The deposit is removed; each of its receipts is removed or reversed by
      -- the rule above (app.delete_cash_transfer_entries).
      when 'cash_transfer' then
        update cash_transfers
           set deleted_at = now(), deleted_by = p_actor_id, deleted_by_name = p_actor_name,
               delete_reason = p_reason, deleted_query_id = p_query_id, deleted_query_no = p_query_no
         where id = p_reference_id and deleted_at is null
        returning transfer_no into v_ref;

        if v_ref is not null then
          v_ct_ledger := app.delete_cash_transfer_entries(
            p_reference_id, p_reason, p_actor_id, p_actor_name, p_query_id, p_query_no
          );
          v_recompute := v_ct_ledger -> 'recompute';
          v_reversed := v_ct_ledger ->> 'reversed';
        end if;

      -- A loan register entry is CANCELLED, by the register's own rule: never
      -- removed, struck through, out of every balance. An approved payment's
      -- PV-/RV- leaves the book with it, by the v_entry rule below; a loan, or a
      -- payment still waiting for approval, has no voucher. Already cancelled or
      -- rejected → "already deleted".
      when 'loan_entry' then
        update finance_loan_entries
           set status            = 'cancelled',
               cancel_reason     = btrim(p_reason) || coalesce(' (query ' || p_query_no || ')', ''),
               cancelled_by      = p_actor_id,
               cancelled_by_name = p_actor_name,
               cancelled_at      = now()
         where id = p_reference_id and status in ('posted', 'pending_approval')
        returning voucher_no, ledger_entry_id into v_ref, v_entry;

      else
        raise exception 'unknown finance reference type "%"', p_reference_type;
    end case;

    if v_ref is null then
      return jsonb_build_object('deleted', false, 'reason', 'already deleted, or no longer present');
    end if;

    -- A payslip's, advance's or loan payment's voucher follows it out of the book by the same
    -- rule as a deleted RV / PV: removed on an open day, reversed today on a
    -- signed-off one. Skipped when Finance Admin has already reversed the
    -- voucher — its reversing entry already cancels it. Only those set
    -- v_entry; every other document keeps its voucher (owner, 2026-11-11).
    if v_entry is not null or v_bonus is not null then
      for v_eid in
        select le.id from ledger_entries le
         where le.id in (v_entry, v_bonus)
           and le.deleted_at is null and le.status <> 'reversed'
         order by le.seq
      loop
        v_out := app.remove_or_reverse_ledger_entry(
          v_eid, p_reason, p_actor_id, p_actor_name, p_query_id, p_query_no);
        case v_out ->> 'action'
          when 'deleted' then
            v_removed := v_removed || (v_out ->> 'voucherNo');
            v_recompute := v_out -> 'recompute';
          when 'reversed' then
            v_rev_list := v_rev_list || ((v_out ->> 'voucherNo') || ' → ' || (v_out ->> 'reversalVoucherNo'));
          else
            null;
        end case;
      end loop;
      if cardinality(v_removed) > 0 then
        v_ct_ledger := jsonb_build_object('voucherNos', array_to_string(v_removed, ', '));
      end if;
      if cardinality(v_rev_list) > 0 then
        v_reversed := array_to_string(v_rev_list, ', ');
      end if;
    end if;

    return jsonb_build_object(
      'deleted',           true,
      'referenceType',     p_reference_type,
      'referenceNo',       v_ref,
      'ledgerRemoved',     v_ct_ledger ->> 'voucherNos',
      -- "RV-000239 → PV-000756": vouchers on a closed day, reversed today instead of removed.
      'ledgerReversed',    v_reversed,
      'balancesRewritten', coalesce((v_recompute -> 'updated')::int, 0),
      'closingBalance',    v_recompute -> 'closingAfter'
    );
  end;
  $$;

-- ---------------------------------------------------------------------------
-- 8. Payments already in the register
-- ---------------------------------------------------------------------------
-- They were posted before payments had vouchers. Each gets its PV-/RV- on its
-- own business date, in date order. An income head is required for money in: a
-- receivable payment recorded under an expense head moves to LOAN-01
-- ("Refundable loan Received"), or to the head its loan was recorded under.

update public.finance_loan_entries e
   set settles = case app.loan_client_kind(e.client_id)
                   when 'receivable_loan' then 'receivable_loan'
                   else 'refundable_loan'
                 end
 where e.entry_type = 'paid_payment';

do $$
declare
  v_row   public.finance_loan_entries;
  v_head  public.ledger_heads;
  v_entry public.ledger_entries;
begin
  for v_row in
    select * from public.finance_loan_entries
     where entry_type = 'paid_payment' and status = 'posted' and ledger_entry_id is null
     order by business_date, seq
  loop
    -- PV or RV cannot be guessed for a client with both kinds, or none.
    if coalesce(app.loan_client_kind(v_row.client_id), 'none') in ('both', 'none') then
      raise exception '% cannot be added to the ledger: its client has both kinds of loan, or none', v_row.voucher_no;
    end if;

    if v_row.settles = 'receivable_loan'
       and (select type from public.ledger_heads where id = v_row.ledger_head_id) <> 'income' then
      select h.* into v_head from public.ledger_heads h
       where h.type = 'income' and h.is_active
         and (h.code = 'LOAN-01' or h.id in (
               select ledger_head_id from public.finance_loan_entries
                where client_id = v_row.client_id and entry_type = 'receivable_loan' and status = 'posted'))
       order by (h.code = 'LOAN-01') desc, h.code limit 1;
      if v_head.id is null then
        raise exception '% needs an active income ledger head', v_row.voucher_no;
      end if;
      update public.finance_loan_entries
         set ledger_head_id = v_head.id, ledger_head_name = v_head.name
       where id = v_row.id
      returning * into v_row;
    end if;

    v_entry := app.book_loan_payment(v_row, null, 'Added to the ledger (payment recorded before vouchers)');
    update public.finance_loan_entries
       set ledger_entry_id = v_entry.id,
           approved_by_name = v_entry.approved_by_name, approved_at = now()
     where id = v_row.id;
  end loop;
end;
$$;

-- From here on the table itself holds the rules.
alter table public.finance_loan_entries
  add constraint finance_loan_entries_settles check ((entry_type = 'paid_payment') = (settles is not null)),
  add constraint finance_loan_entries_voucher check (
    case
      when entry_type <> 'paid_payment'              then ledger_entry_id is null
      when status = 'posted'                         then ledger_entry_id is not null
      when status in ('pending_approval', 'rejected') then ledger_entry_id is null
      else true
    end
  );
