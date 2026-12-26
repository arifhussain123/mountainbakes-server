import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { FINANCE_TICKET_PREFIX_MAP, FINANCE_TICKET_REFERENCES, isFinanceRecordAmendable } from '../../shared';

/**
 * Migration 20261217000001: the Finance Help Desk takes loan register entries
 * (LN-). Run against the real loans migration and the real Help Desk functions
 * as the migration re-creates them: a query may name an LN- entry, an admin's
 * edit restates it, and a delete cancels it — never touching ledger_entries.
 */

const PRISMA = join(__dirname, '../../../prisma/migrations');
const BASELINE = readFileSync(join(PRISMA, '0_baseline/migration.sql'), 'utf8');
const LOANS = readFileSync(join(PRISMA, '20261031000001_finance_loans/migration.sql'), 'utf8');
const MIGRATION = readFileSync(join(PRISMA, '20261217000001_help_desk_loan_entries/migration.sql'), 'utf8');

function lift(head: string, tail: string): string {
  const start = BASELINE.indexOf(head);
  assert.ok(start >= 0, `not in the baseline: ${head}`);
  const end = BASELINE.indexOf(tail, start);
  assert.ok(end > start, `no end found for: ${head}`);
  return `${BASELINE.slice(start, end + tail.length)}\n`;
}

const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema app;
  create function app.touch_updated_at() returns trigger language plpgsql as $$
    begin new.updated_at := now(); return new; end $$;
  create function app.next_finance_query_no() returns text language sql as $$ select 'Q-' || floor(random() * 1e9)::text $$;
  create table counters (id text primary key, count bigint not null);
  insert into counters (id, count) values ('finance_ticket', 0);
  create table users (id uuid primary key default gen_random_uuid(), email text);
  create table branches (id uuid primary key default gen_random_uuid(), name text);
`;

const ACTOR = '50000000-0000-4000-8000-000000000001';
let db: PGlite;
let CLIENT = '';
let HEAD_EXP = '';
let HEAD_INC = '';

const one = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;

async function entry(entryType: string, amount: number, head: string): Promise<{ id: string; voucher_no: string }> {
  return one(
    `select id, voucher_no from post_finance_loan_entry(
       p_client_id => $1::uuid, p_entry_type => $2, p_ledger_head_id => $3::uuid, p_branch_id => null,
       p_business_date => '2026-12-01'::date, p_amount => $4::numeric,
       p_payment_method => case when $2 = 'paid_payment' then 'cash' end,
       p_description => 'Loan to Hamid', p_note => 'first', p_request_id => $5::uuid,
       p_actor_id => $6::uuid, p_actor_name => 'admin@mb.test')`,
    [CLIENT, entryType, head, amount, randomUUID(), ACTOR],
  );
}

const amend = (id: string, field: string, value: string) =>
  one<{ r: Record<string, unknown> }>(
    `select amend_finance_record('loan_entry', $1::uuid, $2, $3, 'Keyed wrong', $4::uuid, 'admin@mb.test') as r`,
    [id, field, value, ACTOR],
  ).then((x) => x.r);

before(async () => {
  db = new PGlite();
  await db.exec(STUBS);
  for (const t of ['finance_account', 'ledger_entry_status', 'ledger_head_type', 'finance_ledger_source', 'attachment_entity']) {
    await db.exec(lift(`CREATE TYPE public.${t} AS ENUM (`, ');'));
  }
  await db.exec(lift('CREATE FUNCTION app.next_finance_number(', '$$;'));
  await db.exec(lift('CREATE FUNCTION app.karachi_business_date()', '$$;'));
  for (const t of ['ledger_heads', 'ledger_entries', 'finance_tickets']) {
    await db.exec(lift(`CREATE TABLE public.${t} (`, '\n);'));
  }
  await db.exec(`alter table public.ledger_heads add primary key (id);`);
  await db.exec(`begin;${LOANS}commit;`);
  await db.exec(`begin;${MIGRATION}commit;`);

  await db.query(`insert into users (id, email) values ($1, 'admin@mb.test')`, [ACTOR]);
  HEAD_EXP = (await one<{ id: string }>(
    `insert into ledger_heads (code, name, type, is_active) values ('EXP-LOAN', 'Loan Refundable', 'expense', true) returning id`,
  )).id;
  HEAD_INC = (await one<{ id: string }>(
    `insert into ledger_heads (code, name, type, is_active) values ('INC-LOAN', 'Loan Receivable', 'income', true) returning id`,
  )).id;
  CLIENT = (await one<{ id: string }>(`insert into finance_loan_clients (client_name) values ('Hamid Traders') returning id`)).id;
});

after(async () => {
  await db?.close();
});

describe('Help Desk: loan register entries (LN-)', () => {
  test('LN- resolves to the loan register and is amendable from the desk', () => {
    assert.equal(FINANCE_TICKET_PREFIX_MAP['LN'], 'loan_entry');
    assert.equal(FINANCE_TICKET_REFERENCES.loan_entry.table, 'finance_loan_entries');
    assert.equal(FINANCE_TICKET_REFERENCES.loan_entry.refColumn, 'voucher_no');
    assert.equal(isFinanceRecordAmendable('loan_entry'), true);
  });

  test('a query can name a loan entry', async () => {
    const ln = await entry('refundable_loan', 5000, HEAD_EXP);
    assert.match(ln.voucher_no, /^LN-\d{6}$/);
    await db.query(
      `insert into finance_tickets (subject, message, query_type, reference_type, reference_id, reference_no, raised_by, status, submitted_at)
       values ('Loan Entry ' || $2, 'Amount keyed wrong', 'payment', 'loan_entry', $1::uuid, $2, $3::uuid, 'open', now())`,
      [ln.id, ln.voucher_no, ACTOR],
    );
    assert.equal((await one<{ n: number }>(`select count(*)::int as n from finance_tickets where reference_type = 'loan_entry'`)).n, 1);
    // A type the desk does not know is still refused.
    await assert.rejects(
      db.query(`insert into finance_tickets (subject, message, query_type, reference_type, raised_by, status, submitted_at)
                values ('x', 'y', 'payment', 'loan_client', $1::uuid, 'open', now())`, [ACTOR]),
      /finance_tickets_reference_type_check/,
    );
  });

  test('edit: the amount restates debit on a loan and credit on a payment', async () => {
    const loan = await entry('refundable_loan', 5000, HEAD_EXP);
    const r = await amend(loan.id, 'amount', '7500');
    assert.equal(r['referenceNo'], loan.voucher_no);
    assert.equal(Number(r['originalValue']), 5000);
    assert.equal(Number(r['newValue']), 7500);
    assert.equal(Number(r['difference']), 2500);
    const row = await one<{ amount: string; debit: string; credit: string }>(
      `select amount, debit, credit from finance_loan_entries where id = $1`, [loan.id]);
    assert.deepEqual([Number(row.amount), Number(row.debit), Number(row.credit)], [7500, 7500, 0]);

    const pay = await entry('paid_payment', 2000, HEAD_EXP);
    await amend(pay.id, 'amount', '1800.5');
    const p = await one<{ debit: string; credit: string }>(`select debit, credit from finance_loan_entries where id = $1`, [pay.id]);
    assert.deepEqual([Number(p.debit), Number(p.credit)], [0, 1800.5]);

    // The register's balance is computed on read, so it follows at once.
    const balances = await one<{ b: Array<{ clientId: string; balance: number }> }>(
      `select finance_loan_client_balances(null, null) as b`);
    const mine = balances.b.find((x) => x.clientId === CLIENT);
    assert.equal(Number(mine?.balance), 5000 + 7500 - 1800.5, 'the 5,000 loan from the query test, this 7,500 loan, less 1,800.50 paid');
  });

  test('edit: description and note; anything else and a zero amount are refused', async () => {
    const ln = await entry('receivable_loan', 900, HEAD_INC);
    assert.equal((await amend(ln.id, 'description', 'Loan to Hamid Traders'))['originalValue'], 'Loan to Hamid');
    assert.equal((await amend(ln.id, 'note', ''))['originalValue'], 'first');
    const row = await one<{ description: string; note: string | null }>(
      `select description, note from finance_loan_entries where id = $1`, [ln.id]);
    assert.deepEqual(row, { description: 'Loan to Hamid Traders', note: null });

    await assert.rejects(amend(ln.id, 'amount', '0'), /greater than zero/);
    await assert.rejects(amend(ln.id, 'description', '  '), /needs a description/);
    await assert.rejects(amend(ln.id, 'businessDate', '2026-12-02'), /not a valid amount|not amendable/);
  });

  test('delete: the entry is cancelled with the reason and query no; the book is untouched; twice is refused', async () => {
    const ln = await entry('refundable_loan', 3000, HEAD_EXP);
    const ledgerBefore = (await one<{ n: number }>(`select count(*)::int as n from ledger_entries`)).n;

    const del = await one<{ r: Record<string, unknown> }>(
      `select soft_delete_finance_record('loan_entry', $1::uuid, 'Duplicate entry', $2::uuid, 'admin@mb.test', null, 'Q-77') as r`,
      [ln.id, ACTOR],
    );
    assert.equal(del.r['deleted'], true);
    assert.equal(del.r['referenceNo'], ln.voucher_no);
    assert.equal(del.r['ledgerRemoved'] ?? null, null);

    const row = await one<{ status: string; cancel_reason: string; cancelled_by_name: string }>(
      `select status, cancel_reason, cancelled_by_name from finance_loan_entries where id = $1`, [ln.id]);
    assert.equal(row.status, 'cancelled');
    assert.equal(row.cancel_reason, 'Duplicate entry (query Q-77)');
    assert.equal(row.cancelled_by_name, 'admin@mb.test');
    assert.equal((await one<{ n: number }>(`select count(*)::int as n from ledger_entries`)).n, ledgerBefore);

    const again = await one<{ r: Record<string, unknown> }>(
      `select soft_delete_finance_record('loan_entry', $1::uuid, 'again', $2::uuid, 'admin@mb.test', null, null) as r`,
      [ln.id, ACTOR],
    );
    assert.equal(again.r['deleted'], false);

    await assert.rejects(amend(ln.id, 'amount', '10'), /is cancelled/);
  });
});
