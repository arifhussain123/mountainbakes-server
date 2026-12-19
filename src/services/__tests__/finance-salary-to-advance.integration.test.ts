import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { setPrisma } from '../../db/prisma';
import { usePglite } from '../../db/testing';
import { PrismaClient } from '../../generated/prisma/client';
import { signAccessToken } from '../auth/tokens';
import { businessDateStr, SYSTEM_LEDGER_HEAD_CODES } from '../../shared';

/**
 * Payroll → "Convert to Advance", end to end against the real schema: the
 * finance tables, the posting function and the Help Desk's soft delete (with
 * its remove-or-reverse voucher rule) lifted from the migrations, and the real
 * payroll router mounted. Every payslip is raised and approved through the
 * same endpoints the app uses.
 */

const PRISMA = join(__dirname, '../../../prisma/migrations');
const BASELINE = readFileSync(join(PRISMA, '0_baseline/migration.sql'), 'utf8');
const RESIGNATIONS = readFileSync(join(PRISMA, '20261011000001_salary_ledger_resignations/migration.sql'), 'utf8');
const MONTH_IGNORES_DELETED = readFileSync(join(PRISMA, '20261111000004_salary_month_ignores_deleted/migration.sql'), 'utf8');
const CLOSED_DAY = readFileSync(join(PRISMA, '20261106000002_closed_day_delete_reverses/migration.sql'), 'utf8');
const SOFT_DELETE_SRC = readFileSync(join(PRISMA, '20261111000005_query_delete_ledger_payroll_only/migration.sql'), 'utf8');
const AUTH = readFileSync(join(__dirname, '../../../db/history/migrations/20261009000149_custom_auth.sql'), 'utf8');

function liftFrom(src: string, head: string, tail: string): string {
  const start = src.indexOf(head);
  assert.ok(start >= 0, `not found: ${head}`);
  const end = src.indexOf(tail, start);
  assert.ok(end > start, `no end found for: ${head}`);
  return `${src.slice(start, end + tail.length)}\n`;
}
const lift = (head: string, tail: string) => liftFrom(BASELINE, head, tail);
const type = (name: string) => lift(`CREATE TYPE public.${name} AS ENUM (`, ');');
const table = (name: string) => lift(`CREATE TABLE public.${name} (`, '\n);');

const FINANCE_TABLES = [
  'finance_settings',
  'finance_day_closings',
  'finance_audit_logs',
  'ledger_heads',
  'ledger_entries',
  'finance_employees',
  'salary_revisions',
  'salary_payments',
  'employee_advances',
  'finance_partners',
  'partner_expenses',
  'attachments',
];

const STUBS = `
  create role anon; create role authenticated; create role service_role;
  create schema app;
  create function app.touch_updated_at() returns trigger language plpgsql as $$
    begin new.updated_at := now(); return new; end $$;
  create function app.is_super_admin() returns boolean language sql as $$ select false $$;
  create function app.jwt_branch_id() returns uuid language sql as $$ select null::uuid $$;
  create table counters (id text primary key, count bigint not null);
  create table login_sessions (id uuid primary key default gen_random_uuid(), auth_session_id uuid, revoked_at timestamptz);
  create table business_day_closures (business_date date primary key, status text not null);
  create table branches (id uuid primary key default gen_random_uuid(), name text, company_share_pct numeric);
  create type user_role as enum ('super_admin', 'branch_manager', 'production_user', 'finance_admin', 'finance_manager', 'accountant', 'finance_auditor');
  create type user_status as enum ('active', 'inactive', 'suspended');
  create table users (
    id uuid primary key default gen_random_uuid(), email text, display_name text, username text,
    role user_role, branch_id uuid, branch_name text,
    status user_status not null default 'active', must_change_password boolean default false);
`;

let db: PGlite;
let server: Server;
let base: string;

const ACTORS: Record<string, { id: string; email: string; role: string }> = {
  admin: { id: '40000000-0000-4000-8000-000000000001', email: 'fadmin@mb.test', role: 'finance_admin' },
  manager: { id: '40000000-0000-4000-8000-000000000002', email: 'fmanager@mb.test', role: 'finance_manager' },
  accountant: { id: '40000000-0000-4000-8000-000000000003', email: 'accountant@mb.test', role: 'accountant' },
  auditor: { id: '40000000-0000-4000-8000-000000000004', email: 'auditor@mb.test', role: 'finance_auditor' },
};
const TOKENS: Record<string, string> = {};

const TODAY = businessDateStr();
const PAST = Number(TODAY.slice(0, 4)) - 1;
const ym = (month: number) => `${PAST}-${String(month).padStart(2, '0')}`;
const PAYROLL = '/api/finance/payroll';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(as: string, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKENS[as]}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
}

async function photo(as: string, entity: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into attachments (entity, storage_path, mime_type, size_bytes, uploaded_by)
     values ($1, $2, 'image/webp', 1, $3) returning id`,
    [entity, `${entity}/${Math.random().toString(36).slice(2)}.webp`, ACTORS[as]!.id],
  );
  return rows[0]!.id;
}

const scalar = async <T = number>(sql: string, params: unknown[] = []) =>
  (await db.query<{ v: T }>(sql, params)).rows[0]!.v;

async function employee(name: string): Promise<Json> {
  const res = await call('admin', 'POST', `${PAYROLL}/employees`, {
    name, department: 'Production', designation: 'Baker', baseSalary: 30000, joinedOn: `${PAST}-01-01`,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.employee;
}

async function payslip(employeeId: string, salaryMonth: string, grossSalary: number, extra: Json = {}) {
  const res = await call('accountant', 'POST', `${PAYROLL}/salaries`, {
    employeeId, salaryMonth, grossSalary, bonus: 0, deductions: 0,
    paymentMethod: 'cash', account: 'cash',
    attachmentIds: [await photo('accountant', 'salary_payment')],
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.salary as Json;
}

async function paid(employeeId: string, salaryMonth: string, grossSalary: number, extra: Json = {}): Promise<Json> {
  const created = await payslip(employeeId, salaryMonth, grossSalary, extra);
  const approved = await call('manager', 'POST', `${PAYROLL}/salaries/${created.id}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body.salary;
}

async function advance(employeeId: string, businessDate: string, advanceAmount: number, bonusAmount = 0): Promise<Json> {
  const created = await call('accountant', 'POST', `${PAYROLL}/advances`, {
    employeeId, businessDate, advanceAmount, bonusAmount, loanAmount: 0,
    paymentMethod: 'cash', account: 'cash',
    attachmentIds: [await photo('accountant', 'employee_advance')],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const approved = await call('manager', 'POST', `${PAYROLL}/advances/${created.body.advance.id}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  return approved.body.advance;
}

const convert = (as: string, salaryId: string, reason = 'Paid before month end, it was an advance') =>
  call(as, 'POST', `${PAYROLL}/salaries/${salaryId}/convert-to-advance`, { reason });

/** Live (not deleted, not reversed-away) credit on the Salaries head. */
const liveSalaryCredit = () =>
  scalar<number>(`select coalesce(sum(credit - debit), 0)::float as v from ledger_entries where deleted_at is null`);

before(async () => {
  process.env['JWT_SECRET'] = 'salary-to-advance-test-secret-that-is-long-enough';
  process.env['FILES_S3_BUCKET'] = 'test-bucket';
  process.env['PUBLIC_API_URL'] = 'https://api.test';

  db = new PGlite();
  await db.exec(STUBS);
  for (const t of ['finance_doc_status', 'finance_account', 'ledger_entry_status', 'ledger_head_type', 'finance_ledger_source', 'attachment_entity']) {
    await db.exec(type(t));
  }
  await db.exec(lift('CREATE FUNCTION app.next_finance_number(', '$$;'));
  await db.exec(lift('CREATE FUNCTION app.karachi_business_date()', '$$;'));
  for (const t of FINANCE_TABLES) await db.exec(table(t));
  await db.exec(`
    ${FINANCE_TABLES.filter((t) => !['finance_settings', 'finance_day_closings'].includes(t))
      .map((t) => `alter table public.${t} add primary key (id);`).join('\n')}
    create sequence public.ledger_entries_seq_seq;
    alter table public.ledger_entries alter column seq set default nextval('public.ledger_entries_seq_seq');
    alter table public.finance_partners add constraint finance_partners_name_key unique (name);
  `);
  await db.exec(lift('CREATE UNIQUE INDEX salary_payments_employee_month_idx', ';'));
  await db.exec(lift('CREATE FUNCTION public.recompute_finance_ledger_balances()', '$$;'));
  await db.exec(lift('CREATE FUNCTION public.post_finance_ledger_entry(', '$$;'));
  await db.exec(`begin;${AUTH}commit;`);
  await db.exec(`
    insert into counters (id, count) values
      ('finance_employee', 0), ('finance_salary', 0), ('finance_advance', 0), ('finance_partner', 0),
      ('finance_receipt_voucher', 0), ('finance_payment_voucher', 0);
    insert into finance_settings default values;
    insert into ledger_heads (code, name, type, is_system) values
      ('${SYSTEM_LEDGER_HEAD_CODES.SALARIES}', 'Salaries', 'expense', true);
  `);
  await db.exec(`begin;${RESIGNATIONS}commit;`);
  await db.exec(`begin;${MONTH_IGNORES_DELETED}commit;`);
  await db.exec(liftFrom(CLOSED_DAY, 'create function app.ledger_date_is_signed_off(', '$$;'));
  await db.exec(liftFrom(CLOSED_DAY, 'create function app.remove_or_reverse_ledger_entry(', '$$;'));
  await db.exec(liftFrom(SOFT_DELETE_SRC, 'create or replace function public.soft_delete_finance_record(', '$$;'));

  await usePglite(db);
  const prisma = new PrismaClient({ adapter: new PrismaPGlite(db) });
  setPrisma(prisma);
  for (const [name, a] of Object.entries(ACTORS)) {
    await db.query(`insert into users (id, email, role) values ($1, $2, $3)`, [a.id, a.email, a.role]);
    const session = await prisma.auth_sessions.create({
      data: { user_id: a.id, client: 'web', expires_at: new Date(Date.now() + 3_600_000) },
      select: { id: true },
    });
    TOKENS[name] = signAccessToken(a.id, session.id).token;
  }

  const { setFileStore } = await import('../file-store');
  setFileStore({
    upload: async () => undefined,
    remove: async () => undefined,
    signUrls: async (_bucket, paths) => new Map(paths.map((path) => [path, `https://signed.test/${path}`])),
    publicUrl: (_bucket, path) => `https://api.test/api/public/branding/${path}`,
  });

  const express = (await import('express')).default;
  const { router: payroll } = await import('../../routes/finance-payroll.routes');
  const { errorHandler } = await import('../../middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use(PAYROLL, payroll);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await db?.close();
});

describe('Convert a payslip into an employee advance', () => {
  test('a pending payslip becomes a pending advance for its net amount; the month is free again', async () => {
    const ali = await employee('Ali Raza');
    const slip = await payslip(ali.id, ym(1), 30000, { bonus: 2000, deductions: 500, paymentDate: `${PAST}-01-28` });

    const r = await convert('manager', slip.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.salaryNo, slip.salaryNo);
    const adv = r.body.advance;
    assert.match(adv.advanceNo, /^ADV-/);
    assert.equal(adv.status, 'pending_approval');
    assert.equal(adv.employeeId, ali.id);
    assert.equal(adv.advanceAmount, 31500);
    assert.equal(adv.totalAmount, 31500);
    assert.equal(adv.businessDate, `${PAST}-01-28`);
    assert.match(adv.notes, new RegExp(`Converted from salary ${slip.salaryNo}`));
    assert.equal(r.body.ledgerEntry, null);
    assert.equal(await scalar(`select count(*)::int as v from ledger_entries`), 0, 'nothing was posted');

    // The payslip is stamped, not destroyed, and says why.
    const reason = await scalar<string>(`select delete_reason as v from salary_payments where id = $1 and deleted_at is not null`, [slip.id]);
    assert.match(reason, new RegExp(`Converted to advance ${adv.advanceNo}`));
    // Its photo now evidences the advance.
    assert.equal(adv.attachments.length, 1);
    // And the employee can be paid for that month after all.
    await payslip(ali.id, ym(1), 30000);
  });

  test('a paid payslip becomes a POSTED advance; its voucher leaves the book and the cash total is unchanged', async () => {
    const sana = await employee('Sana Bibi');
    const slip = await paid(sana.id, ym(2), 28000, { paymentDate: `${PAST}-02-25` });
    const before = await liveSalaryCredit();
    const salaryVoucher = await scalar<string>(`select voucher_no as v from ledger_entries where id = $1`, [slip.ledgerEntryId]);

    const r = await convert('manager', slip.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.advance.status, 'posted');
    assert.equal(r.body.advance.businessDate, `${PAST}-02-25`);
    assert.equal(r.body.ledgerRemoved, salaryVoucher);
    assert.equal(r.body.ledgerReversed, null);
    assert.equal(r.body.postingError, null);
    assert.match(r.body.ledgerEntry.voucherNo, /^PV-/);
    assert.equal(r.body.ledgerEntry.entryDate, `${PAST}-02-25`);

    assert.ok(await scalar<boolean>(`select deleted_at is not null as v from ledger_entries where id = $1`, [slip.ledgerEntryId]));
    assert.equal(await liveSalaryCredit(), before, 'same cash out, only the label changed');
    assert.equal(
      await scalar<string>(`select source_type::text as v from ledger_entries where id = $1`, [r.body.ledgerEntry.id]),
      'employee_advance',
    );

    // It is now outstanding: the next payslip recovers it.
    const summary = await call('auditor', 'GET', `${PAYROLL}/employees/${sana.id}/advance-summary`);
    assert.equal(summary.body.summary.outstanding, 28000);
  });

  test('advances the payslip had recovered are owed again', async () => {
    const kamran = await employee('Kamran Ali');
    const early = await advance(kamran.id, `${PAST}-03-10`, 5000);
    const slip = await paid(kamran.id, ym(3), 30000, {
      deductions: 5000, recoverAdvanceIds: [early.id], paymentDate: `${PAST}-03-31`,
    });
    assert.equal((await call('auditor', 'GET', `${PAYROLL}/employees/${kamran.id}/advance-summary`)).body.summary.outstanding, 0);

    const r = await convert('admin', slip.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.releasedAdvanceNos, [early.advanceNo]);
    assert.equal(r.body.advance.advanceAmount, 25000);

    const summary = (await call('auditor', 'GET', `${PAYROLL}/employees/${kamran.id}/advance-summary`)).body.summary;
    assert.equal(summary.outstanding, 30000, 'the old 5,000 plus the 25,000 handed over');
    assert.deepEqual(summary.advances.map((a: Json) => a.advanceNo).sort(), [early.advanceNo, r.body.advance.advanceNo].sort());

    // And a new payslip can recover both.
    const next = await payslip(kamran.id, ym(4), 30000, {
      deductions: 30000 - 1, recoverAdvanceIds: summary.advances.map((a: Json) => a.id),
    });
    assert.equal(next.netSalary, 1);
  });

  test('on a signed-off day the voucher is reversed today and the advance posts today', async () => {
    const zara = await employee('Zara Khan');
    const slip = await paid(zara.id, ym(5), 26000, { paymentDate: `${PAST}-05-30` });
    // Finance signed off 1 June, which signs off every day before it too.
    await db.query(
      `insert into finance_day_closings (business_date, opening_balance, opening_cash, opening_bank, total_income,
         total_expenses, net_balance, cash_in_hand, bank_balance, closing_balance, closed_by)
       values ($1, 0, 0, 0, 0, 0, 0, 0, 0, 0, $2)`,
      [`${PAST}-06-01`, ACTORS['admin']!.id],
    );
    const before = await liveSalaryCredit();

    const r = await convert('manager', slip.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.ledgerReversed, /^PV-\d+ → RV-\d+$/);
    assert.equal(r.body.ledgerRemoved, null);
    assert.equal(r.body.advance.businessDate, TODAY);
    assert.equal(r.body.advance.status, 'posted');
    assert.equal(r.body.ledgerEntry.entryDate, TODAY);
    // Original PV stays, an RV reverses it today, the advance PV posts today: net the same.
    assert.equal(await liveSalaryCredit(), before);
  });

  test('guards: role, reason, an approved-not-posted payslip, and a second conversion', async () => {
    const omar = await employee('Omar Farooq');
    const slip = await payslip(omar.id, ym(6), 30000);

    assert.equal((await convert('accountant', slip.id)).status, 403, 'an accountant may not convert');
    assert.equal((await convert('auditor', slip.id)).status, 403);
    assert.equal((await convert('manager', slip.id, '')).status, 400, 'a reason is required');

    await db.query(`update salary_payments set status = 'approved' where id = $1`, [slip.id]);
    const stuck = await convert('manager', slip.id);
    assert.equal(stuck.status, 409);
    assert.match(stuck.body.error, /approved but not posted/);
    assert.equal(await scalar(`select count(*)::int as v from employee_advances where employee_id = $1`, [omar.id]), 0);

    await db.query(`update salary_payments set status = 'pending_approval' where id = $1`, [slip.id]);
    assert.equal((await convert('manager', slip.id)).status, 200);
    assert.equal((await convert('manager', slip.id)).status, 404, 'already converted');
    assert.equal(await scalar(`select count(*)::int as v from employee_advances where employee_id = $1`, [omar.id]), 1);
  });
});

describe('An advance held by a payslip that no longer stands can be recovered again', () => {
  const summaryOf = async (id: string) =>
    (await call('auditor', 'GET', `${PAYROLL}/employees/${id}/advance-summary`)).body.summary as Json;
  const holder = (advanceId: string) =>
    scalar<string | null>(`select recovered_by_salary_id as v from employee_advances where id = $1`, [advanceId]);
  const tryPayslip = async (employeeId: string, salaryMonth: string, advanceId: string) =>
    call('accountant', 'POST', `${PAYROLL}/salaries`, {
      employeeId, salaryMonth, grossSalary: 17000, bonus: 0, deductions: 6000,
      paymentMethod: 'cash', account: 'cash', recoverAdvanceIds: [advanceId],
      attachmentIds: [await photo('accountant', 'salary_payment')],
    });
  /** The Help Desk's and Admin Support's delete: the payslip is stamped, its claim is left behind. */
  const deletePayslip = async (id: string) => {
    const { rows } = await db.query<{ r: Json }>(
      `select soft_delete_finance_record('salary_payment', $1::uuid, 'Wrong entry', $2::uuid, 'admin@mb.test', null, 'Q-1') as r`,
      [id, ACTORS['admin']!.id],
    );
    assert.equal(rows[0]!.r.deleted, true, JSON.stringify(rows[0]!.r));
  };

  test('held by a DELETED paid payslip: the form offers it and the new payslip takes it', async () => {
    const rahim = await employee('Rahim Test');
    const adv = await advance(rahim.id, `${PAST}-10-16`, 6000);
    const old = await paid(rahim.id, ym(11), 17000, {
      deductions: 6000, recoverAdvanceIds: [adv.id], paymentDate: `${PAST}-11-30`,
    });
    await deletePayslip(old.id);
    assert.equal(await holder(adv.id), old.id, 'the delete leaves the claim behind');
    assert.equal((await summaryOf(rahim.id)).outstanding, 6000, 'the form offers it');

    const res = await tryPayslip(rahim.id, ym(11), adv.id);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.salary.netSalary, 11000);
    assert.equal(await holder(adv.id), res.body.salary.id);
    // Not recovered until THIS payslip posts: the old payslip's stamp is gone.
    assert.equal(await scalar(`select recovered_at as v from employee_advances where id = $1`, [adv.id]), null);

    const approved = await call('manager', 'POST', `${PAYROLL}/salaries/${res.body.salary.id}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.notEqual(await scalar(`select recovered_at as v from employee_advances where id = $1`, [adv.id]), null);
    assert.equal((await summaryOf(rahim.id)).outstanding, 0);
  });

  test('held by a REJECTED payslip, then that payslip is deleted too', async () => {
    const e = await employee('Rejected Then Deleted');
    const adv = await advance(e.id, `${PAST}-10-16`, 6000);
    const old = await payslip(e.id, ym(11), 17000, { deductions: 6000, recoverAdvanceIds: [adv.id] });
    assert.equal((await call('manager', 'POST', `${PAYROLL}/salaries/${old.id}/reject`, { reason: 'Wrong month' })).status, 200);
    await deletePayslip(old.id);
    const res = await tryPayslip(e.id, ym(11), adv.id);
    assert.equal(res.status, 201, JSON.stringify(res.body));
  });

  test('held by a LIVE payslip, pending or paid: still refused, and nothing is left behind', async () => {
    const e = await employee('Still Held');
    const adv = await advance(e.id, `${PAST}-10-16`, 6000);
    const live = await payslip(e.id, ym(11), 17000, { deductions: 6000, recoverAdvanceIds: [adv.id] });
    for (const step of ['pending', 'paid']) {
      if (step === 'paid') {
        assert.equal((await call('manager', 'POST', `${PAYROLL}/salaries/${live.id}/approve`, {})).status, 200);
      }
      const res = await tryPayslip(e.id, ym(12), adv.id);
      assert.equal(res.status, 409, step);
      assert.match(res.body.error, /recovered by another payslip/);
      assert.equal(await holder(adv.id), live.id, step);
      assert.equal(await scalar(`select count(*)::int as v from salary_payments where employee_id = $1`, [e.id]), 1, step);
    }
  });
});
