import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

/**
 * Migration 20261226000001: Admin corrects Opening Stock even when the day
 * before is closed, and a past day is measured by its own figures.
 */
const MIGRATION = readFileSync(
  join(__dirname, '../../../prisma/migrations/20261226000001_admin_corrects_closed_days/migration.sql'), 'utf8');

const BRANCH = '60000000-0000-4000-8000-000000000001';
const BUN = '60000000-0000-4000-8000-0000000000a2';

type Figures = { opening: number; newQty: number; sold: number; returned: number; adjustment: number; balance: number };
type Result = { status: string; applied?: boolean; balance?: number; before: Figures; after: Figures };

let db: PGlite;

before(async () => {
  db = new PGlite();
  await db.exec(`
    create type public.stock_movement_type as enum ('sale', 'production', 'return', 'adjustment');
    create table business_day_closures (business_date date primary key, status text not null);
    create table stock (branch_id uuid not null, product_id uuid not null, product_name text,
      balance numeric not null default 0, primary key (branch_id, product_id));
    create table stock_history (
      id uuid primary key default gen_random_uuid(), branch_id uuid not null, product_id uuid not null,
      product_name text not null, type stock_movement_type not null, delta numeric not null,
      balance_after numeric not null, ref_id text not null, business_date date not null,
      unique (ref_id, product_id, type));
    insert into business_day_closures values ('2026-12-23', 'success'), ('2026-12-24', 'success');
  `);
  await db.exec(MIGRATION);
});

after(async () => { await db?.close(); });

// 24 Dec: 0 + 20 new - 5 sold = 15.  25 Dec: 15 + 10 new - 12 sold = 13.
beforeEach(async () => {
  await db.exec(`
    truncate stock, stock_history;
    insert into stock values ('${BRANCH}', '${BUN}', 'Bun', 13);
    insert into stock_history (branch_id, product_id, product_name, type, delta, balance_after, ref_id, business_date) values
      ('${BRANCH}', '${BUN}', 'Bun', 'production', 20, 20, 'a', '2026-12-24'),
      ('${BRANCH}', '${BUN}', 'Bun', 'sale', -5, 15, 'b', '2026-12-24'),
      ('${BRANCH}', '${BUN}', 'Bun', 'production', 10, 25, 'c', '2026-12-25'),
      ('${BRANCH}', '${BUN}', 'Bun', 'sale', -12, 13, 'd', '2026-12-25');
  `);
});

async function correct(date: string, targets: Partial<Figures>): Promise<Result> {
  const { rows } = await db.query<{ r: Result }>(
    `select public.apply_stock_correction($1, $2, 'Bun', $3::jsonb, 'admin:test', $4::date) as r`,
    [BRANCH, BUN, JSON.stringify(targets), date]);
  return rows[0]!.r;
}
const live = async () =>
  Number((await db.query<{ b: string }>('select balance as b from stock')).rows[0]!.b);
const corrections = async () =>
  (await db.query<{ d: string; delta: string }>(
    `select business_date::text as d, delta from stock_history where ref_id like 'admin:test%' order by business_date`))
    .rows.map((r) => [r.d, Number(r.delta)]);

test('Opening is corrected although the day before is closed', async () => {
  const r = await correct('2026-12-25', { opening: 18, newQty: 10, sold: 12, returned: 0, adjustment: 0 });
  assert.equal(r.status, 'ok');
  assert.equal(r.before.opening, 15);
  assert.deepEqual(r.after, { opening: 18, newQty: 10, sold: 12, returned: 0, adjustment: 0, balance: 16 });
  assert.equal(await live(), 16);
  assert.deepEqual(await corrections(), [['2026-12-24', 3]]);
});

test("a past date saved with that day's own figures changes nothing", async () => {
  const r = await correct('2026-12-24', { opening: 0, newQty: 20, sold: 5, returned: 0, adjustment: 0 });
  assert.equal(r.applied, false);
  assert.equal(r.before.balance, 15);
  assert.equal(await live(), 13);
});

test("a past day's Sold is corrected on that day and carried to today", async () => {
  const r = await correct('2026-12-24', { opening: 0, newQty: 20, sold: 7, returned: 0, adjustment: 0 });
  assert.equal(r.after.balance, 13);
  assert.equal(await live(), 11);
  assert.deepEqual(await corrections(), [['2026-12-24', -2]]);
});

test("a past day's Balance is that day's closing, not today's", async () => {
  const r = await correct('2026-12-24', { balance: 16 });
  assert.equal(r.after.balance, 16);
  assert.equal(await live(), 14);
});

test("a past correction that would leave today's stock below zero is refused", async () => {
  // 24 Dec would close at 1, but two more than that have left since.
  const r = await correct('2026-12-24', { balance: 1 });
  assert.equal(r.status, 'negative_balance');
  assert.equal(Number(r.balance), -1);
  assert.equal(await live(), 13);
  assert.deepEqual(await corrections(), []);
});
