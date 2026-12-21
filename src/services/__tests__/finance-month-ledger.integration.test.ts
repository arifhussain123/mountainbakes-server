import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import ExcelJS from 'exceljs';
import { setPrisma } from '../../db/prisma';
import { usePglite } from '../../db/testing';
import { PrismaClient } from '../../generated/prisma/client';
import { signAccessToken } from '../auth/tokens';
import { businessDateStr } from '../../shared';

/**
 * Monthly Ledger Management (migration 20261214000001), end to end: the real
 * ledger table, its immutability trigger and posting function lifted from the
 * baseline, the migration applied on top, and the real router mounted.
 *
 * The scenario is the spec's §12, on last year's July and August (both over,
 * so both may be frozen).
 */

const PRISMA = join(__dirname, '../../../prisma/migrations');
const BASELINE = readFileSync(join(PRISMA, '0_baseline/migration.sql'), 'utf8');
const MIGRATION = readFileSync(join(PRISMA, '20261214000001_finance_month_ledger/migration.sql'), 'utf8');
const NO_OPENING = readFileSync(join(PRISMA, '20261214000002_freeze_month_without_opening/migration.sql'), 'utf8');
const SOFT_DELETE_SRC = readFileSync(join(PRISMA, '20261111000005_query_delete_ledger_payroll_only/migration.sql'), 'utf8');
const SOFT_DELETE = SOFT_DELETE_SRC.slice(
  SOFT_DELETE_SRC.indexOf('create or replace function public.soft_delete_finance_record('),
  SOFT_DELETE_SRC.indexOf('$$;', SOFT_DELETE_SRC.indexOf('create or replace function public.soft_delete_finance_record(')) + 3,
);
const AUTH = readFileSync(join(__dirname, '../../../db/history/migrations/20261009000149_custom_auth.sql'), 'utf8');

function lift(head: string, tail: string): string {
  const start = BASELINE.indexOf(head);
  assert.ok(start >= 0, `not in the baseline: ${head}`);
  const end = BASELINE.indexOf(tail, start);
  assert.ok(end > start, `no end found for: ${head}`);
  return `${BASELINE.slice(start, end + tail.length)}\n`;
}
const type = (name: string) => lift(`CREATE TYPE public.${name} AS ENUM (`, ');');
const table = (name: string) => lift(`CREATE TABLE public.${name} (`, '\n);');

const TABLES = [
  'finance_settings', 'finance_day_closings', 'finance_audit_logs', 'ledger_heads', 'ledger_entries',
  'finance_transactions', 'partner_expenses', 'employee_advances', 'finance_income_approvals', 'salary_payments',
];

const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema app;
  create function app.touch_updated_at() returns trigger language plpgsql as $$
    begin new.updated_at := now(); return new; end $$;
  create table counters (id text primary key, count bigint not null);
  create table login_sessions (id uuid primary key default gen_random_uuid(), auth_session_id uuid, revoked_at timestamptz);
  create table branches (id uuid primary key default gen_random_uuid(), name text);
  create type user_role as enum ('super_admin', 'branch_manager', 'production_user', 'finance_admin',
    'finance_manager', 'accountant', 'finance_auditor', 'store_user');
  create type user_status as enum ('active', 'inactive', 'suspended');
  create table users (
    id uuid primary key default gen_random_uuid(), email text, display_name text, username text,
    role user_role, branch_id uuid, branch_name text,
    status user_status not null default 'active', must_change_password boolean default false);
  -- What Pending Approvals reads of the loan register (its own migrations are tested elsewhere).
  create table finance_loan_clients (id uuid primary key default gen_random_uuid(), client_name text);
  create table finance_loan_entries (
    id uuid primary key default gen_random_uuid(), voucher_no text, client_id uuid references finance_loan_clients (id),
    description text, amount numeric, business_date date, status text, created_by_name text, branch_id uuid);
`;

const ACTORS = {
  owner: { id: '30000000-0000-4000-8000-000000000001', email: 'owner@mb.test', role: 'super_admin' },
  fadmin: { id: '30000000-0000-4000-8000-000000000002', email: 'fadmin@mb.test', role: 'finance_admin' },
  manager: { id: '30000000-0000-4000-8000-000000000003', email: 'fmanager@mb.test', role: 'finance_manager' },
  accountant: { id: '30000000-0000-4000-8000-000000000004', email: 'accountant@mb.test', role: 'accountant' },
  auditor: { id: '30000000-0000-4000-8000-000000000005', email: 'auditor@mb.test', role: 'finance_auditor' },
  branch: { id: '30000000-0000-4000-8000-000000000006', email: 'branch@mb.test', role: 'branch_manager' },
  production: { id: '30000000-0000-4000-8000-000000000007', email: 'prod@mb.test', role: 'production_user' },
  store: { id: '30000000-0000-4000-8000-000000000008', email: 'store@mb.test', role: 'store_user' },
} as const;
type Who = keyof typeof ACTORS;
const TOKENS: Partial<Record<Who, string>> = {};

const PAST = Number(businessDateStr().slice(0, 4)) - 1;
const JULY = `${PAST}-07`;
const AUGUST = `${PAST}-08`;
const JUNE = `${PAST}-06`;
const SEPTEMBER = `${PAST}-09`;
const OCTOBER = `${PAST}-10`;
const THIS_MONTH = businessDateStr().slice(0, 7);
const URL_BASE = '/api/finance/monthly-ledger';

let db: PGlite;
let server: Server;
let base: string;
let INCOME_HEAD = '';
let EXPENSE_HEAD = '';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(as: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${URL_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKENS[as]}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const isXlsx = (res.headers.get('content-type') ?? '').includes('spreadsheetml');
  return {
    status: res.status,
    headers: res.headers,
    body: (isXlsx ? null : await res.json().catch(() => ({}))) as Json,
    buffer: isXlsx ? Buffer.from(await res.arrayBuffer()) : null,
  };
}

/** Post one voucher through the real posting function: debit → RV, credit → PV. */
async function post(date: string, kind: 'income' | 'expense', amount: number, description: string): Promise<string> {
  const { rows } = await db.query<{ id: string; voucher_no: string }>(
    `select id, voucher_no from public.post_finance_ledger_entry($1, $2, $3, $4, $5, 'cash', 'manual')`,
    [date, kind === 'income' ? INCOME_HEAD : EXPENSE_HEAD, description,
     kind === 'income' ? amount : 0, kind === 'expense' ? amount : 0],
  );
  return rows[0]!.id;
}

before(async () => {
  process.env['JWT_SECRET'] = 'finance-month-ledger-test-secret-that-is-long-enough';
  db = new PGlite();
  await db.exec(STUBS);
  for (const t of ['finance_doc_status', 'finance_account', 'ledger_entry_status', 'ledger_head_type',
    'finance_ledger_source', 'finance_income_status']) {
    await db.exec(type(t));
  }
  await db.exec(lift('CREATE FUNCTION app.next_finance_number(', '$$;'));
  await db.exec(lift('CREATE FUNCTION app.karachi_business_date()', '$$;'));
  for (const t of TABLES) await db.exec(table(t));
  await db.exec(`
    alter table public.ledger_heads add primary key (id);
    alter table public.ledger_entries add primary key (id);
    create sequence public.ledger_entries_seq_seq;
    alter table public.ledger_entries alter column seq set default nextval('public.ledger_entries_seq_seq');
  `);
  await db.exec(lift('CREATE FUNCTION app.finance_ledger_immutable()', '$$;'));
  await db.exec(lift('CREATE TRIGGER ledger_entries_immutable', ';'));
  await db.exec(lift('CREATE FUNCTION public.recompute_finance_ledger_balances()', '$$;'));
  await db.exec(lift('CREATE FUNCTION public.post_finance_ledger_entry(', '$$;'));
  await db.exec(`begin;${AUTH}commit;`);
  await db.exec(`
    insert into counters (id, count) values ('finance_receipt_voucher', 0), ('finance_payment_voucher', 0), ('finance_income', 0), ('finance_txn', 0);
    insert into finance_settings default values;
  `);
  const heads = await db.query<{ id: string; type: string }>(`
    insert into ledger_heads (code, name, type) values ('INC-SALES', 'Branch Sales', 'income'), ('EXP-RENT', 'Rent', 'expense')
    returning id, type::text`);
  INCOME_HEAD = heads.rows.find((h) => h.type === 'income')!.id;
  EXPENSE_HEAD = heads.rows.find((h) => h.type === 'expense')!.id;

  await db.exec(`begin;${MIGRATION}commit;`);
  await db.exec(`begin;${NO_OPENING}commit;`);
  await db.exec(SOFT_DELETE);

  await usePglite(db);
  const prisma = new PrismaClient({ adapter: new PrismaPGlite(db) });
  setPrisma(prisma);
  for (const [name, a] of Object.entries(ACTORS) as [Who, (typeof ACTORS)[Who]][]) {
    await db.query(`insert into users (id, email, role) values ($1, $2, $3)`, [a.id, a.email, a.role]);
    const session = await prisma.auth_sessions.create({
      data: { user_id: a.id, client: 'web', expires_at: new Date(Date.now() + 3_600_000) },
      select: { id: true },
    });
    TOKENS[name] = signAccessToken(a.id, session.id).token;
  }

  const express = (await import('express')).default;
  const { router } = await import('../../routes/finance-month-ledger.routes');
  const { errorHandler } = await import('../../middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use(URL_BASE, router);
  const { router: finance } = await import('../../routes/finance.routes');
  app.use('/api/finance', finance);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await db?.close();
});

describe('Monthly Ledger Management', () => {
  let julyIncomeId = '';

  test('July: Admin sets the opening; income and expense come from the RV / PV vouchers', async () => {
    const set = await call('fadmin', 'POST', '/opening', { month: JULY, amount: 50000, remarks: 'Cash in hand on 1 July', approve: true });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    assert.equal(set.body.record.openingStatus, 'approved');

    julyIncomeId = await post(`${JULY}-03`, 'income', 120000.5, 'Saddar deposit');
    await post(`${JULY}-15`, 'income', 30000, 'Event order');
    await post(`${JULY}-10`, 'expense', 40000.25, 'July rent');
    // A deleted voucher and the old settings opening posting are not in the month.
    const gone = await post(`${JULY}-20`, 'expense', 999, 'keyed twice');
    await db.query(`update ledger_entries set deleted_at = now() where id = $1`, [gone]);
    await db.query(`select public.post_finance_ledger_entry($1, $2, 'Opening balance', 7777, 0, 'cash', 'opening')`, [`${JULY}-01`, INCOME_HEAD]);
    // August, to prove July is read on its own.
    await post(`${AUGUST}-02`, 'income', 5000, 'August sale');

    const r = await call('auditor', 'GET', `/?month=${JULY}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const l = r.body.ledger;
    assert.equal(l.openingBalance, 50000);
    assert.equal(l.totalIncome, 150000.5);
    assert.equal(l.totalExpense, 40000.25);
    assert.equal(l.closingBalance, 50000 + 150000.5 - 40000.25);
    assert.equal(l.result, 'profit');
    assert.equal(l.status, 'open');
    assert.equal(l.ended, true);
  });

  test('Income Details lists only RV vouchers, Expense Details only PV, with their totals', async () => {
    const inc = (await call('accountant', 'GET', `/entries?month=${JULY}&type=income`)).body.statement;
    assert.deepEqual(inc.entries.map((e: Json) => e.voucherNo.slice(0, 2)), ['RV', 'RV']);
    assert.deepEqual(inc.entries.map((e: Json) => e.date), [`${JULY}-03`, `${JULY}-15`]);
    assert.equal(inc.total, 150000.5);
    const desc = (await call('accountant', 'GET', `/entries?month=${JULY}&type=income&sort=desc`)).body.statement;
    assert.deepEqual(desc.entries.map((e: Json) => e.date), [`${JULY}-15`, `${JULY}-03`]);

    const exp = (await call('manager', 'GET', `/entries?month=${JULY}&type=expense`)).body.statement;
    assert.equal(exp.entries.length, 1);
    assert.match(exp.entries[0].voucherNo, /^PV/);
    assert.match(exp.entries[0].detail, /July rent/);
    assert.equal(exp.total, 40000.25);
  });

  test('the Excel export carries the heading, the vouchers and the same total', async () => {
    const x = await call('auditor', 'GET', `/entries/export?month=${JULY}&type=income`);
    assert.equal(x.status, 200);
    assert.match(x.headers.get('content-disposition') ?? '', new RegExp(`Mountain_Bakes_Income_July_${PAST}\\.xlsx`));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.buffer! as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    const values: unknown[][] = [];
    ws.eachRow((row) => values.push((row.values as unknown[]).slice(1)));
    assert.equal(values[0]![0], 'MOUNTAIN BAKES');
    assert.ok(values.some((v) => v[0] === 'Financial Month' && v[1] === 'July'));
    assert.ok(values.some((v) => v[0] === 'Date' && v[1] === 'RV / Income Detail' && v[2] === 'Amount'));
    const total = values.find((v) => v[0] === 'Total Income');
    assert.equal(total?.[2], 150000.5);
  });

  test('a month cannot be frozen while it has not ended', async () => {
    const future = await call('fadmin', 'POST', '/freeze', { month: THIS_MONTH });
    assert.equal(future.status, 409);
    assert.match(future.body.error, /has not ended/);
    await call('fadmin', 'POST', '/opening', { month: AUGUST, amount: 1000, approve: false });
  });

  test('a month with no approved opening freezes with an opening of Rs. 0 (migration 20261214000002)', async () => {
    // No opening at all.
    await post(`${SEPTEMBER}-04`, 'income', 900, 'September sale');
    await post(`${SEPTEMBER}-09`, 'expense', 250, 'September gas');
    const none = await call('fadmin', 'POST', '/freeze', { month: SEPTEMBER });
    assert.equal(none.status, 200, JSON.stringify(none.body));
    assert.equal(none.body.record.closingBalance, 650);
    assert.equal(none.body.record.openingBalance, null);
    const sep = (await call('auditor', 'GET', `/?month=${SEPTEMBER}`)).body.ledger;
    assert.deepEqual([sep.status, sep.openingBalance, sep.closingBalance], ['frozen', 0, 650]);

    // A DRAFT opening is not approved, so it counts as 0 too — and stays a draft.
    await call('fadmin', 'POST', '/opening', { month: OCTOBER, amount: 500, approve: false });
    await post(`${OCTOBER}-02`, 'income', 100, 'October sale');
    const draft = await call('fadmin', 'POST', '/freeze', { month: OCTOBER });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    assert.equal(draft.body.record.closingBalance, 100);
    assert.equal(draft.body.record.openingStatus, 'draft');
    const ev = (await call('owner', 'GET', `/events?month=${OCTOBER}`)).body.events.find((e: Json) => e.action === 'month_frozen');
    assert.equal(ev.newValues.openingBalance, 0);
    assert.equal(ev.newValues.openingApproved, false);
  });

  test('Freeze & Close July snapshots the closing and records who froze it', async () => {
    const r = await call('owner', 'POST', '/freeze', { month: JULY });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.record.status, 'frozen');
    assert.equal(r.body.record.closingBalance, 160000.25);
    assert.equal(r.body.record.totalIncome, 150000.5);
    assert.equal(r.body.record.closedByName, 'owner@mb.test');
    assert.ok(r.body.record.closedAt);
    assert.equal(r.body.record.entryCount, 3);

    const again = await call('owner', 'POST', '/freeze', { month: JULY });
    assert.equal(again.status, 409);
  });

  test('a frozen month cannot be posted to, edited, deleted, re-dated or reversed', async () => {
    await assert.rejects(post(`${JULY}-28`, 'income', 10, 'late'), /frozen/);
    await assert.rejects(
      db.exec(`begin; set local app.allow_ledger_edit = 'on'; update ledger_entries set description = 'changed' where id = '${julyIncomeId}'; commit;`),
      /frozen/,
    );
    await db.query('rollback').catch(() => undefined);
    await assert.rejects(db.query(`update ledger_entries set deleted_at = now() where id = $1`, [julyIncomeId]), /frozen/);
    await assert.rejects(db.query(`update ledger_entries set status = 'reversed' where id = $1`, [julyIncomeId]), /frozen/);
    await assert.rejects(
      db.exec(`begin; set local app.allow_ledger_redate = 'on'; update ledger_entries set entry_date = '${AUGUST}-05' where id = '${julyIncomeId}'; commit;`),
      /frozen/,
    );
    await db.query('rollback').catch(() => undefined);
    // Its opening is locked too.
    const opening = await call('fadmin', 'POST', '/opening', { month: JULY, amount: 1, reason: 'try', approve: true });
    assert.equal(opening.status, 409);
    // The running-balance repair still runs over it.
    await db.query('select public.recompute_finance_ledger_balances()');
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from ledger_entries where entry_date between '${JULY}-01' and '${JULY}-31' and deleted_at is null`);
    assert.equal(rows[0]!.n, 4); // 3 vouchers + the old opening posting, untouched
  });

  test("August's opening is its own: July's closing is shown beside it, never added", async () => {
    const r = (await call('auditor', 'GET', `/?month=${AUGUST}`)).body.ledger;
    assert.equal(r.previousMonthClosing, 160000.25);
    // The opening is the draft 1000 — not approved, so not yet used — and not July's closing.
    assert.equal(r.openingApproved, false);
    assert.equal(r.openingBalance, 0);
    assert.equal(r.closingBalance, 5000);

    const changed = await call('fadmin', 'POST', '/opening', { month: AUGUST, amount: 2500, remarks: 'Counted cash', approve: true });
    assert.equal(changed.status, 201);
    const a = (await call('auditor', 'GET', `/?month=${AUGUST}`)).body.ledger;
    assert.equal(a.openingBalance, 2500);
    assert.equal(a.closingBalance, 7500);

    // Changing an approved opening needs a reason.
    const noReason = await call('fadmin', 'POST', '/opening', { month: AUGUST, amount: 3000, approve: true });
    assert.equal(noReason.status, 409);
    assert.match(noReason.body.error, /reason/);
    const withReason = await call('fadmin', 'POST', '/opening', { month: AUGUST, amount: 3000, reason: 'Bank figure confirmed', approve: true });
    assert.equal(withReason.status, 201);
  });

  test('reopening needs a reason; a re-freeze records the recalculated closing', async () => {
    const noReason = await call('fadmin', 'POST', '/reopen', { month: JULY, reason: '' });
    assert.equal(noReason.status, 400);
    const open = await call('fadmin', 'POST', '/reopen', { month: JULY, reason: 'Missed a deposit receipt' });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal(open.body.record.status, 'open');
    assert.equal(open.body.record.reopenReason, 'Missed a deposit receipt');

    await post(`${JULY}-31`, 'income', 1000, 'Late deposit');
    const refreeze = await call('fadmin', 'POST', '/freeze', { month: JULY });
    assert.equal(refreeze.body.record.closingBalance, 161000.25);

    const events = (await call('owner', 'GET', `/events?month=${JULY}`)).body.events.map((e: Json) => e.action);
    for (const a of ['opening_created', 'opening_approved', 'month_frozen', 'month_reopened', 'closing_recalculated']) {
      assert.ok(events.includes(a), `missing ${a} in ${events.join(', ')}`);
    }
    // The event log and the finance audit trail are append-only and filled.
    await assert.rejects(db.query(`delete from finance_month_ledger_events`), /append-only/);
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from finance_audit_logs where entity = 'month_closing'`);
    assert.ok(rows[0]!.n >= 6);

    const history = (await call('auditor', 'GET', '/history')).body.months.map((m: Json) => [m.month, m.status]);
    assert.deepEqual(history, [[OCTOBER, 'frozen'], [SEPTEMBER, 'frozen'], [AUGUST, 'open'], [JULY, 'frozen']]);
  });

  test('a pending item dated in an old month blocks its freeze and is listed under that month', async () => {
    // An accountant's draft and a branch income approval, both dated in June.
    await db.query(`insert into finance_transactions (txn_no, txn_type, ledger_head_id, ledger_head_name, description, amount, payment_method, account, business_date, status)
      values ('TXN-OLD-1', 'expense', $1, 'Rent', 'June rent, never sent', 1200, 'cash', 'cash', $2, 'draft')`, [EXPENSE_HEAD, `${JUNE}-20`]);
    await db.query(`insert into finance_income_approvals (branch_id, branch_name, business_date, total_amount, company_share_pct, branch_share_pct, status)
      values (gen_random_uuid(), 'Saddar', $1, 5000, 50, 50, 'pending_verification')`, [`${JUNE}-21`]);
    // And a loan payment nobody approved; one already approved does not count.
    await db.query(`with c as (insert into finance_loan_clients (client_name) values ('Tariq') returning id)
      insert into finance_loan_entries (voucher_no, client_id, description, amount, business_date, status)
      select v.no, c.id, 'Return', 700, $1::date, v.st from c, (values ('LN-1', 'pending_approval'), ('LN-2', 'posted')) as v(no, st)`, [`${JUNE}-22`]);

    const refused = await call('fadmin', 'POST', '/freeze', { month: JUNE });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /3 items in June .* awaiting approval/);
    assert.equal((await call('auditor', 'GET', `/?month=${JUNE}`)).body.ledger.pendingCount, 3);

    // The same three, and only those, for June's dates.
    const res = await fetch(`${base}/api/finance/pending-approvals?from=${JUNE}-01&to=${JUNE}-30`, { headers: { Authorization: `Bearer ${TOKENS.auditor}` } });
    const items = ((await res.json()) as Json).items;
    assert.deepEqual(items.map((i: Json) => [i.kind, i.date, i.status]).sort(), [
      ['branch_income', `${JUNE}-21`, 'pending_verification'], ['loan_payment', `${JUNE}-22`, 'pending_approval'], ['transaction', `${JUNE}-20`, 'draft'],
    ]);
    // Undated (the Daily Ledger / mobile list): no branch_income kind.
    const all = ((await (await fetch(`${base}/api/finance/pending-approvals`, { headers: { Authorization: `Bearer ${TOKENS.auditor}` } })).json()) as Json).items;
    assert.ok(all.every((i: Json) => i.kind !== 'branch_income'));
    // ?all=1 (Pending Approvals): every kind, whatever the date — branch income too.
    const every = ((await (await fetch(`${base}/api/finance/pending-approvals?all=1`, { headers: { Authorization: `Bearer ${TOKENS.auditor}` } })).json()) as Json).items;
    assert.ok(every.some((i: Json) => i.kind === 'branch_income' && i.date === `${JUNE}-21`));
    assert.equal(every.length, all.length + every.filter((i: Json) => i.kind === 'branch_income').length);
  });

  test('Admin can soft-delete a pending branch income approval; the record stays, stamped', async () => {
    const res0 = await fetch(`${base}/api/finance/pending-approvals?from=${JUNE}-01&to=${JUNE}-30`, { headers: { Authorization: `Bearer ${TOKENS.auditor}` } });
    const income = ((await res0.json()) as Json).items.find((i: Json) => i.kind === 'branch_income');
    assert.ok(income, 'the June branch income approval is listed');

    const del = (who: Who, body: unknown) => fetch(`${base}/api/finance/pending-approvals/branch-income/delete`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKENS[who]}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await del('auditor', { ids: [income.id], reason: 'stale approval' })).status, 403);
    assert.equal((await del('fadmin', { ids: [income.id], reason: '' })).status, 400);
    const ok = await del('fadmin', { ids: [income.id], reason: 'Old approval, superseded by cash transfers' });
    assert.equal(ok.status, 200);
    const result = (await ok.json()) as Json;
    assert.equal(result.deleted.length, 1);

    // Gone from the list and from June's count; still in the table, stamped.
    assert.equal((await call('auditor', 'GET', `/?month=${JUNE}`)).body.ledger.pendingCount, 2);
    const { rows } = await db.query<{ deleted_by_name: string; delete_reason: string }>(
      'select deleted_by_name, delete_reason from finance_income_approvals where id = $1', [income.id]);
    assert.deepEqual(rows[0], { deleted_by_name: 'fadmin@mb.test', delete_reason: 'Old approval, superseded by cash transfers' });
    // A second delete skips it rather than stamping again.
    assert.deepEqual(((await (await del('fadmin', { ids: [income.id], reason: 'again please' })).json()) as Json).skipped, [income.id]);
  });

  test('roles: Finance IDs view and export; only Admin / Finance Admin change; Branch, Production and Store get nothing', async () => {
    for (const who of ['manager', 'accountant', 'auditor'] as Who[]) {
      assert.equal((await call(who, 'GET', `/?month=${JULY}`)).status, 200, who);
      assert.equal((await call(who, 'GET', `/entries/export?month=${JULY}&type=expense`)).status, 200, who);
      assert.equal((await call(who, 'POST', '/reopen', { month: JULY, reason: 'not allowed' })).status, 403, who);
      assert.equal((await call(who, 'POST', '/opening', { month: AUGUST, amount: 1, approve: true })).status, 403, who);
      assert.equal((await call(who, 'GET', `/events?month=${JULY}`)).status, 403, who);
    }
    for (const who of ['branch', 'production', 'store'] as Who[]) {
      for (const [m, p, b] of [
        ['GET', `/?month=${JULY}`], ['GET', '/history'], ['GET', `/entries?month=${JULY}&type=income`],
        ['GET', `/entries/export?month=${JULY}&type=income`], ['GET', `/events?month=${JULY}`],
        ['POST', '/freeze', { month: AUGUST }], ['POST', '/reopen', { month: JULY, reason: 'no access' }],
        ['POST', '/opening', { month: AUGUST, amount: 1, approve: true }],
      ] as [string, string, unknown?][]) {
        assert.equal((await call(who, m, p, b)).status, 403, `${who} ${m} ${p}`);
      }
    }
  });
});
