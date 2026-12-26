-- The Finance Help Desk takes loan register entries (LN-), owner 2026-12-17:
-- "on Loan LN-000001 add in query, and delete or edit, same as the others".
--
-- A query can now be raised against a Refundable & Receivable Loans entry, and
-- the Help Desk admin can, from that query:
--   * EDIT it — amount, description, note (amend_finance_record). Debit or
--     credit follows the amount on the entry's fixed side; every balance is
--     computed on read, so nothing else is restated.
--   * DELETE it — which CANCELS it (soft_delete_finance_record), the register's
--     own rule since 20261031000001: the row stays, struck through, with the
--     reason and the query number, and leaves every balance.
-- Neither touches ledger_entries: a loan entry was never in the book.
--
-- Changes: the finance_tickets reference-type CHECK gains 'loan_entry', and the
-- two functions are re-created from their latest definitions (the baseline's
-- amend_finance_record, 20261111000005's soft_delete_finance_record) with one
-- new `when 'loan_entry'` arm each. Same signatures; every other arm unchanged.
-- ---------------------------------------------------------------------------

alter table public.finance_tickets drop constraint finance_tickets_reference_type_check;
alter table public.finance_tickets add constraint finance_tickets_reference_type_check check (
  reference_type = any (array[
    'ledger_entry', 'income_approval', 'finance_transaction', 'salary_payment', 'employee_advance',
    'partner_expense', 'branch_share_payment', 'order', 'cash_transfer', 'loan_entry'
  ]::text[])
);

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
      -- loan_entry (migration 20261217000001) — a Refundable & Receivable
      -- Loans register entry, LN-000001. Never in ledger_entries: the register
      -- computes every balance when it is read (finance_loan_ledger), so
      -- restating the amount restates every running balance after it with no
      -- second write. The side is fixed by the entry type, so debit / credit
      -- follow the amount in the same UPDATE and the table's CHECK holds them.
      -- A cancelled entry is final: it already left every balance.
      -- -------------------------------------------------------------------
      when 'loan_entry' then
        select voucher_no, status into v_ref, v_status
          from finance_loan_entries where id = p_reference_id for update;
        if v_ref is null then raise exception 'loan entry not found'; end if;
        if v_status = 'cancelled' then
          raise exception 'loan entry % is cancelled and cannot be amended. Post a new entry instead.', v_ref;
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

      -- A loan register entry (migration 20261217000001) is CANCELLED, by the
      -- register's own rule: never removed, struck through, out of every
      -- balance. It has no voucher in ledger_entries, so v_entry stays null and
      -- nothing in the book moves. Already cancelled → "already deleted".
      when 'loan_entry' then
        update finance_loan_entries
           set status            = 'cancelled',
               cancel_reason     = btrim(p_reason) || coalesce(' (query ' || p_query_no || ')', ''),
               cancelled_by      = p_actor_id,
               cancelled_by_name = p_actor_name,
               cancelled_at      = now()
         where id = p_reference_id and status = 'posted'
        returning voucher_no into v_ref;

      else
        raise exception 'unknown finance reference type "%"', p_reference_type;
    end case;

    if v_ref is null then
      return jsonb_build_object('deleted', false, 'reason', 'already deleted, or no longer present');
    end if;

    -- A payslip's or advance's voucher follows it out of the book by the same
    -- rule as a deleted RV / PV: removed on an open day, reversed today on a
    -- signed-off one. Skipped when Finance Admin has already reversed the
    -- voucher — its reversing entry already cancels it. Only those two set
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
