import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

/**
 * Migration 20261213000001: a branch verifying a demand moves the stock in the
 * SAME transaction — out of Production Stock (transfer_out) and into the
 * branch (production) — so a demand can never be verified while its units
 * stay in Production Stock.
 *
 * The functions are the real ones: verify_production_order and the two
 * movement functions are lifted from the baseline, then the migration is
 * applied over stub tables.
 */

const MIGRATIONS = join(__dirname, '../../../prisma/migrations');
const BASELINE = readFileSync(join(MIGRATIONS, '0_baseline/migration.sql'), 'utf8');
const MIGRATION = readFileSync(join(MIGRATIONS, '20261213000001_verify_moves_stock_atomically/migration.sql'), 'utf8');

function lift(head: string, tail = '\n$$;\n'): string {
  const start = BASELINE.indexOf(head);
  assert.ok(start >= 0, `not in the baseline: ${head}`);
  const end = BASELINE.indexOf(tail, start);
  assert.ok(end > start, `no end found for: ${head}`);
  return `${BASELINE.slice(start, end + tail.length)}\n`;
}

const BRANCH = '60000000-0000-4000-8000-000000000001';
const PUFF = '60000000-0000-4000-8000-0000000000a1';
const BUN = '60000000-0000-4000-8000-0000000000a2';
const ACTOR = '60000000-0000-4000-8000-0000000000f1';

let db: PGlite;

before(async () => {
  db = new PGlite();
  await db.exec(`
    create schema app;
    create type public.production_stock_movement_type as enum
      ('prepare', 'transfer_out', 'return_in', 'sale', 'adjustment', 'return_transfer');
    create type public.stock_movement_type as enum ('sale', 'production', 'return', 'adjustment');

    create table production_orders (
      id uuid primary key default gen_random_uuid(), branch_id uuid not null, branch_name text,
      status text not null default 'awaiting_verification',
      verified_by uuid, verified_by_name text, verified_at timestamptz);
    create table production_order_items (
      id uuid primary key default gen_random_uuid(), production_order_id uuid not null,
      product_id uuid, product_name text not null, qty numeric not null, remarks text,
      previous_balance_qty numeric default 0, total_required_qty numeric default 0,
      approved_qty numeric, remaining_balance_qty numeric default 0, line_no integer not null,
      added_by_production boolean not null default false);
    create table production_stock (product_id uuid primary key, product_name text, balance numeric not null default 0);
    create table production_stock_history (
      id uuid primary key default gen_random_uuid(), product_id uuid not null, product_name text not null,
      type production_stock_movement_type not null, delta numeric not null, balance_after numeric not null,
      ref_id text not null, business_date date not null, branch_id uuid, created_by uuid, created_by_name text,
      reason text, production_order_id uuid, remarks text,
      unique (ref_id, product_id, type));
    create table stock (branch_id uuid not null, product_id uuid not null, product_name text,
      balance numeric not null default 0, primary key (branch_id, product_id));
    create table stock_history (
      id uuid primary key default gen_random_uuid(), branch_id uuid not null, product_id uuid not null,
      product_name text not null, type stock_movement_type not null, delta numeric not null,
      balance_after numeric not null, ref_id text not null, business_date date not null,
      unique (ref_id, product_id, type));

    create function public.production_demand_shortfalls(p_quantities jsonb, p_exclude_order_id uuid default null)
      returns jsonb language sql as $$ select '[]'::jsonb $$;

    insert into production_stock values ('${PUFF}', 'Cream Puff', 100), ('${BUN}', 'Bun', 50);
  `);
  await db.exec(lift('CREATE FUNCTION app.karachi_business_date()'));
  await db.exec(lift('CREATE FUNCTION public.verify_production_order(p_order_id uuid'));
  await db.exec(lift('CREATE FUNCTION public.apply_production_stock_movement('));
  await db.exec(lift('CREATE FUNCTION public.apply_stock_movement('));
  await db.exec(MIGRATION);
});

after(async () => {
  await db?.close();
});

/** A demand awaiting verification with the given lines; returns its id. */
async function demand(lines: { productId: string; name: string; qty: number }[]): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into production_orders (branch_id, branch_name) values ($1, 'Saddar') returning id`, [BRANCH]);
  const id = rows[0]!.id;
  let n = 0;
  for (const l of lines) {
    await db.query(
      `insert into production_order_items (production_order_id, product_id, product_name, qty, approved_qty, line_no)
       values ($1, $2, $3, $4, $4, $5)`, [id, l.productId, l.name, l.qty, ++n]);
  }
  return id;
}

async function verify(id: string, items: { productId: string; verifiedQty: number }[], enforce = false) {
  const { rows } = await db.query<{ r: { status: string } }>(
    `select public.verify_production_order_checked($1, $2::jsonb, '[]'::jsonb, $3, 'branch@mb.test', $4) as r`,
    [id, JSON.stringify(items), ACTOR, enforce]);
  return rows[0]!.r;
}

const pool = async (p: string) =>
  Number((await db.query<{ b: string }>('select balance as b from production_stock where product_id = $1', [p])).rows[0]?.b ?? 0);
const branch = async (p: string) =>
  Number((await db.query<{ b: string }>('select balance as b from stock where branch_id = $1 and product_id = $2', [BRANCH, p])).rows[0]?.b ?? 0);

test('verifying a demand takes the counted units out of Production Stock and into the branch', async () => {
  const id = await demand([{ productId: PUFF, name: 'Cream Puff', qty: 12 }, { productId: BUN, name: 'Bun', qty: 5 }]);
  const r = await verify(id, [{ productId: PUFF, verifiedQty: 10 }, { productId: BUN, verifiedQty: 5 }]);
  assert.equal(r.status, 'ok');

  assert.equal(await pool(PUFF), 90);
  assert.equal(await pool(BUN), 45);
  assert.equal(await branch(PUFF), 10);
  assert.equal(await branch(BUN), 5);

  const { rows } = await db.query<{ type: string; delta: string; branch_id: string; production_order_id: string; created_by_name: string }>(
    `select type::text, delta, branch_id, production_order_id, created_by_name from production_stock_history
      where ref_id = $1 and product_id = $2`, [id, PUFF]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.type, 'transfer_out');
  assert.equal(Number(rows[0]!.delta), -10);
  assert.equal(rows[0]!.branch_id, BRANCH);
  assert.equal(rows[0]!.production_order_id, id);
});

test("the API's own follow-up movement under the same key moves nothing a second time", async () => {
  const id = await demand([{ productId: PUFF, name: 'Cream Puff', qty: 4 }]);
  await verify(id, [{ productId: PUFF, verifiedQty: 4 }]);
  const after = await pool(PUFF);
  // What transferOutOnApproval / applyProductionToStock send after the RPC returns.
  await db.query(`select public.apply_production_stock_movement($1, 'Cream Puff', -4, 'transfer_out', $2, current_date)`, [PUFF, id]);
  await db.query(`select public.apply_stock_movement($1, $2, 'Cream Puff', 4, 'production', $3, current_date)`, [BRANCH, PUFF, id]);
  assert.equal(await pool(PUFF), after);
  assert.equal(await branch(PUFF), 10 + 4);
});

test('a product on two lines is moved once, for both lines together', async () => {
  const id = await demand([{ productId: BUN, name: 'Bun', qty: 3 }, { productId: BUN, name: 'Bun', qty: 2 }]);
  const before = await pool(BUN);
  // verify_production_order sets approved_qty on the FIRST matching line only;
  // the second keeps its own approved figure.
  await verify(id, [{ productId: BUN, verifiedQty: 3 }]);
  assert.equal(await pool(BUN), before - 5);
});

test('a demand already verified moves nothing', async () => {
  const id = await demand([{ productId: PUFF, name: 'Cream Puff', qty: 6 }]);
  await verify(id, [{ productId: PUFF, verifiedQty: 6 }]);
  const after = await pool(PUFF);
  const again = await verify(id, [{ productId: PUFF, verifiedQty: 6 }]);
  assert.equal(again.status, 'already_reviewed');
  assert.equal(await pool(PUFF), after);
});

// Last: it replaces apply_stock_movement with one that fails.
test('if a stock movement fails, the verification is rolled back with it', async () => {
  const id = await demand([{ productId: PUFF, name: 'Cream Puff', qty: 7 }]);
  const before = await pool(PUFF);
  await db.exec(`
    create or replace function public.apply_stock_movement(p_branch_id uuid, p_product_id uuid, p_product_name text,
      p_delta numeric, p_type public.stock_movement_type, p_ref_id text, p_business_date date)
    returns numeric language plpgsql as $$ begin raise exception 'branch stock unavailable'; end $$;
  `);
  await assert.rejects(verify(id, [{ productId: PUFF, verifiedQty: 7 }]), /branch stock unavailable/);

  const { rows } = await db.query<{ status: string }>('select status from production_orders where id = $1', [id]);
  assert.equal(rows[0]!.status, 'awaiting_verification');
  assert.equal(await pool(PUFF), before);
  const { rows: moved } = await db.query('select 1 from production_stock_history where ref_id = $1', [id]);
  assert.equal(moved.length, 0);
});
