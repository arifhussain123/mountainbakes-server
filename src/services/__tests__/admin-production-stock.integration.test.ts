import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { setPrisma } from '../../db/prisma';
import { usePglite } from '../../db/testing';
import { PrismaClient } from '../../generated/prisma/client';
import { signAccessToken } from '../auth/tokens';
import { businessDateStr } from '../../shared';

/**
 * Admin → Production Stock over HTTP, on the real stock functions from the
 * baseline: who may use it, that every change is a movement with a reason, that
 * the balances add up, and that sending a save twice books it once.
 */

const ROOT = join(__dirname, '../../..');
const BASELINE = readFileSync(join(ROOT, 'prisma/migrations/0_baseline/migration.sql'), 'utf8');
const AUTH = readFileSync(join(ROOT, 'db/history/migrations/20261009000149_custom_auth.sql'), 'utf8');
function lift(head: string, tail: string): string {
  const start = BASELINE.indexOf(head);
  assert.ok(start >= 0, `not in the baseline: ${head}`);
  const end = BASELINE.indexOf(tail, start);
  assert.ok(end > start, `no end found for: ${head}`);
  return `${BASELINE.slice(start, end + tail.length)}\n`;
}

const BUN = '50000000-0000-4000-8000-000000000001';
const RUSK = '50000000-0000-4000-8000-000000000002';
const OLD = '50000000-0000-4000-8000-000000000003';
const TODAY = businessDateStr();
const dayFrom = (n: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const YESTERDAY = dayFrom(-1);

const ACTORS = {
  admin: { id: '10000000-0000-4000-8000-000000000001', email: 'admin@mb.test', role: 'super_admin' },
  production: { id: '10000000-0000-4000-8000-000000000002', email: 'prod@mb.test', role: 'production_user' },
  branch: { id: '10000000-0000-4000-8000-000000000003', email: 'branch@mb.test', role: 'branch_manager' },
};
const TOKENS: Record<string, string> = {};
let db: PGlite;
let server: Server;
let base: string;

async function call(as: keyof typeof ACTORS, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api/production-stock${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKENS[as]}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, body: (await res.json()) as any };
}
async function rowOf(id: string, date = TODAY) {
  const { body } = await call('admin', 'GET', `/admin?date=${date}`);
  return body.rows.find((r: { productId: string }) => r.productId === id);
}
async function movements(id: string) {
  return (await db.query<{ type: string; delta: string; reason: string | null; created_by_name: string | null; business_date: string }>(
    `select type::text, delta::text, reason, created_by_name, business_date::text from production_stock_history where product_id = $1 order by created_at, transaction_no`,
    [id],
  )).rows;
}

before(async () => {
  process.env['JWT_SECRET'] = 'admin-production-stock-test-secret-long-enough-to-sign';
  db = new PGlite();
  await db.exec(`
    create schema app;
    create role anon; create role authenticated; create role service_role;
    create function app.is_super_admin() returns boolean language sql as $$ select false $$;
    create function app.jwt_branch_id() returns uuid language sql as $$ select null::uuid $$;
    create table login_sessions (id uuid primary key default gen_random_uuid(), auth_session_id uuid, revoked_at timestamptz);
    create table branches (id uuid primary key default gen_random_uuid(), name text not null, is_active boolean not null default true);
    create type user_role as enum ('super_admin', 'branch_manager', 'production_user', 'finance_admin', 'finance_manager', 'accountant', 'finance_auditor');
    create type user_status as enum ('active', 'inactive', 'suspended');
    create table users (
      id uuid primary key default gen_random_uuid(), email text, display_name text, username text,
      role user_role, branch_id uuid, branch_name text,
      status user_status not null default 'active', must_change_password boolean default false);
    create type branch_production_order_status as enum ('pending', 'awaiting_verification', 'verified', 'approved', 'rejected', 'cancelled');
    create table products (id uuid primary key, name text not null, stock_code text, is_active boolean default true, is_special boolean not null default false, category_id uuid, category_name text);
    create table production_orders (id uuid primary key default gen_random_uuid(), status branch_production_order_status not null, business_date date);
    create table production_order_items (
      id uuid primary key default gen_random_uuid(), production_order_id uuid not null references production_orders(id), product_id uuid,
      qty numeric(14,3) not null, approved_qty numeric(14,3));
  `);
  await db.exec(`begin;${AUTH}commit;`);
  await db.exec([
    lift('CREATE TYPE public.production_stock_movement_type AS ENUM (', ');'),
    lift('CREATE TABLE public.production_stock (', ');'),
    lift('CREATE TABLE public.production_stock_history (', ');'),
    'alter table production_stock add primary key (product_id);',
    'alter table production_stock_history add primary key (id), add unique (ref_id, product_id, type);',
    'create sequence public.production_stock_txn_seq;',
    lift('CREATE FUNCTION app.next_production_stock_txn_no(', '$$;'),
    lift('CREATE FUNCTION app.stamp_production_stock_txn_no(', '$$;'),
    lift('CREATE TRIGGER production_stock_history_txn_no', ';'),
    lift('CREATE FUNCTION public.apply_production_stock_movement(', '$$;'),
    lift('CREATE FUNCTION public.apply_production_stock_adjustment(', '$$;'),
    lift('CREATE FUNCTION public.apply_production_stock_correction(', '$$;'),
    lift('CREATE FUNCTION app.data_engine_literal(', '$$;'),
    lift('CREATE FUNCTION app.data_engine_condition(', '$$;'),
    lift('CREATE FUNCTION public.data_engine_aggregate(', '$$;'),
  ].join('\n'));
  await db.query(
    `insert into products (id, name, stock_code, is_active) values ($1, 'Bun', 'STK-1', true), ($2, 'Rusk', 'STK-2', true), ($3, 'Old', 'STK-3', false)`,
    [BUN, RUSK, OLD],
  );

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

  const express = (await import('express')).default;
  const { router } = await import('../../routes/production-stock.routes');
  const { errorHandler } = await import('../../middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/api/production-stock', router);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await db?.close();
});

describe('Admin → Production Stock', () => {
  test('only a super admin may read or save it', async () => {
    for (const who of ['production', 'branch'] as const) {
      assert.equal((await call(who, 'GET', '/admin')).status, 403);
      assert.equal((await call(who, 'PATCH', '/admin', { rows: [{ productId: BUN, preparedToday: 5 }], reason: 'x' })).status, 403);
    }
    assert.equal((await movements(BUN)).length, 0);
  });

  test('every active product is listed, even one that never moved', async () => {
    const { status, body } = await call('admin', 'GET', '/admin');
    assert.equal(status, 200);
    assert.deepEqual(body.rows.map((r: { productName: string }) => r.productName), ['Bun', 'Rusk']);
    assert.equal(body.rows[0].status, 'out');
  });

  test("a Special Order item is the branch's own and is never listed", async () => {
    const id = '00000000-0000-4000-8000-0000000005ec';
    await db.query(`insert into products (id, name, stock_code, is_special) values ($1, 'Birthday cake', 'STK-SPEC', true)`, [id]);
    const { status, body } = await call('admin', 'GET', '/admin');
    assert.equal(status, 200);
    assert.ok(body.rows.length > 0);
    assert.equal(body.rows.some((r: { productId: string }) => r.productId === id), false);
    await db.query('delete from products where id = $1', [id]);
  });

  test('stock added on an earlier day becomes today\'s opening; sent twice it counts once', async () => {
    const entry = { items: [{ productId: BUN, qty: 30 }], date: YESTERDAY, remarks: 'Opening count', requestId: randomUUID() };
    assert.equal((await call('admin', 'POST', '/prepare', entry)).status, 201);
    assert.equal((await call('admin', 'POST', '/prepare', entry)).status, 201);
    assert.deepEqual(await movements(BUN), [
      { type: 'prepare', delta: '30.000', reason: 'Opening count', created_by_name: 'admin@mb.test', business_date: YESTERDAY },
    ]);
    const today = await rowOf(BUN);
    assert.deepEqual([today.openingStock, today.preparedToday, today.balance], [30, 0, 30]);
    assert.ok(today.updatedAt);
  });

  test('Production still books today only; nobody books the future', async () => {
    const items = [{ productId: RUSK, qty: 5 }];
    assert.equal((await call('production', 'POST', '/prepare', { items, date: YESTERDAY })).status, 403);
    assert.equal((await call('admin', 'POST', '/prepare', { items, date: dayFrom(1) })).status, 400);
    assert.equal((await call('production', 'POST', '/prepare', { items })).status, 201);
    assert.equal((await rowOf(RUSK)).preparedToday, 5);
  });

  test('an edit sets the figures, labels each movement, and adds up', async () => {
    const edit = {
      date: TODAY, reason: 'Recount', requestId: randomUUID(),
      rows: [{ productId: BUN, preparedToday: 20, demandFulfilled: 8, soldToday: 2, adjustment: -3 }],
    };
    const first = await call('admin', 'PATCH', '/admin', edit);
    assert.equal(first.status, 200);
    assert.deepEqual([first.body.changedCount, first.body.saved[0].before.balance, first.body.saved[0].after.balance], [1, 30, 37]);
    const r = await rowOf(BUN);
    assert.deepEqual([r.openingStock, r.preparedToday, r.issued, r.returnedIn, r.adjustment, r.balance], [30, 20, 10, 0, -3, 37]);
    assert.equal(r.openingStock + r.preparedToday - r.issued + r.returnedIn + r.adjustment, r.balance);

    const booked = (await movements(BUN)).filter((m) => m.business_date === TODAY);
    assert.equal(booked.length, 4);
    assert.ok(booked.every((m) => m.reason === 'Recount' && m.created_by_name === 'admin@mb.test'));

    const again = await call('admin', 'PATCH', '/admin', { ...edit, requestId: randomUUID() });
    assert.equal(again.body.changedCount, 0);
    assert.equal((await movements(BUN)).length, 5);
    const { rows: [pool] } = await db.query<{ balance: string }>(`select balance::text from production_stock where product_id = $1`, [BUN]);
    assert.equal(Number(pool!.balance), 37);
  });

  test('editing an earlier day leaves today\'s own movements alone', async () => {
    const res = await call('admin', 'PATCH', '/admin', { date: YESTERDAY, reason: 'Short count', rows: [{ productId: BUN, adjustment: -4 }] });
    assert.equal(res.status, 200);
    assert.equal((await rowOf(BUN, YESTERDAY)).balance, 26);
    const today = await rowOf(BUN);
    assert.deepEqual([today.openingStock, today.preparedToday, today.adjustment, today.balance], [26, 20, -3, 33]);
  });

  test('an adjustment sent twice counts once; no reason, no change', async () => {
    const adj = { productId: BUN, adjustmentType: 'damage', qty: -3, reason: 'Dropped', date: TODAY, requestId: randomUUID() };
    assert.equal((await call('admin', 'POST', '/adjustment', adj)).body.after, 30);
    assert.equal((await call('admin', 'POST', '/adjustment', adj)).body.duplicate, true);
    assert.equal((await call('admin', 'POST', '/adjustment', { ...adj, reason: ' ' })).status, 400);
    assert.equal((await call('admin', 'PATCH', '/admin', { rows: [{ productId: BUN, preparedToday: 1 }] })).status, 400);
    assert.equal((await rowOf(BUN)).balance, 30);
  });

  test('an opening edit lands on the day before and carries into today', async () => {
    const res = await call('admin', 'PATCH', '/admin', { date: TODAY, reason: 'Opening recount', rows: [{ productId: BUN, openingStock: 40 }] });
    assert.equal(res.status, 200);
    const today = await rowOf(BUN);
    assert.deepEqual([today.openingStock, today.adjustment, today.balance], [40, -6, 44]);
    assert.equal((await rowOf(BUN, YESTERDAY)).balance, 40);
    assert.equal((await movements(BUN)).at(-1)!.business_date, YESTERDAY);
  });

  test('a row that would go below zero is refused by name; the others are saved', async () => {
    const count = (await movements(BUN)).length;
    const res = await call('admin', 'PATCH', '/admin', {
      date: TODAY, reason: 'Count', rows: [{ productId: BUN, soldToday: 500 }, { productId: RUSK, preparedToday: 9 }],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.failed.map((f: { productName: string }) => f.productName), ['Bun']);
    assert.equal(res.body.changedCount, 1);
    assert.equal((await movements(BUN)).length, count);
    assert.equal((await rowOf(RUSK)).balance, 9);
    assert.equal((await call('admin', 'PATCH', '/admin', { reason: 'x', rows: [{ productId: BUN, soldToday: 500 }] })).status, 409);
  });
});
