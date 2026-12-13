import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { usePglite } from '../../db/testing';
import { getReturnStockRows } from '../return-stock.service';

/**
 * The Branch Return Stock table must total the WHOLE ledger, however long it is.
 *
 * Every read is capped at DB_MAX_ROWS. The cap is set to 3 here so that a ledger
 * of a dozen rows needs several pages: a single unpaged read would total only
 * the first three rows and report a short opening.
 */

const P1 = '00000000-0000-0000-0000-0000000000a1';
const P2 = '00000000-0000-0000-0000-0000000000a2';

let savedCap: string | undefined;

before(async () => {
  savedCap = process.env['DB_MAX_ROWS'];
  process.env['DB_MAX_ROWS'] = '3';

  const db = new PGlite();
  await db.exec(`
    create table public.products (
      id uuid primary key, name text not null, stock_code text,
      category_id uuid, category_name text
    );
    create table public.return_stock_history (
      id uuid primary key default gen_random_uuid(),
      product_id uuid not null, product_name text not null,
      type text not null, delta numeric(14,3) not null,
      business_date date not null
    );
    insert into public.products values
      ('${P1}', 'Cream Puff', 'CP-1', null, null),
      ('${P2}', 'Basbusa',    'BB-1', null, null);

    -- Before the day: 7 returns of Cream Puff (2 each = 14), 4 of Basbusa (1 each = 4),
    -- and one transfer out of 3 Cream Puff. 12 rows: four pages at a cap of 3.
    insert into public.return_stock_history (product_id, product_name, type, delta, business_date)
    select '${P1}', 'Cream Puff', 'return_in', 2, date '2026-12-01' + g from generate_series(0, 6) g;
    insert into public.return_stock_history (product_id, product_name, type, delta, business_date)
    select '${P2}', 'Basbusa', 'return_in', 1, date '2026-12-01' + g from generate_series(0, 3) g;
    insert into public.return_stock_history (product_id, product_name, type, delta, business_date)
    values ('${P1}', 'Cream Puff', 'transfer_out', -3, '2026-12-09');

    -- The day itself: 4 returns of Cream Puff (5 each = 20), more than one page.
    insert into public.return_stock_history (product_id, product_name, type, delta, business_date)
    select '${P1}', 'Cream Puff', 'return_in', 5, date '2026-12-13' from generate_series(1, 4);
  `);
  await usePglite(db);
});

after(() => {
  if (savedCap === undefined) delete process.env['DB_MAX_ROWS'];
  else process.env['DB_MAX_ROWS'] = savedCap;
});

test('opening and the day are summed over every page of the ledger', async () => {
  const rows = await getReturnStockRows('2026-12-13');
  const puff = rows.find((r) => r.productId === P1);
  const bas = rows.find((r) => r.productId === P2);

  assert.ok(puff && bas, 'both products are listed');
  assert.equal(puff.opening, 14 - 3);
  assert.equal(puff.returnedToday, 20);
  assert.equal(puff.transferredToday, 0);
  assert.equal(puff.balance, 31);

  assert.equal(bas.opening, 4);
  assert.equal(bas.returnedToday, 0);
  assert.equal(bas.balance, 4);
});

test('a day before any movement lists nothing', async () => {
  assert.deepEqual(await getReturnStockRows('2026-11-30'), []);
});
