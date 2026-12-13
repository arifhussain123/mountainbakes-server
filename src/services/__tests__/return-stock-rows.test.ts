import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { usePglite } from '../../db/testing';
import ExcelJS from 'exceljs';
import { getReturnStockByBranch, getReturnStockRows, returnStockByBranchWorkbook, returnStockMovementsWorkbook } from '../return-stock.service';

/**
 * The Branch Return Stock table must total the WHOLE ledger, however long it is.
 *
 * Every read is capped at DB_MAX_ROWS. The cap is set to 3 here so that a ledger
 * of a dozen rows needs several pages: a single unpaged read would total only
 * the first three rows and report a short opening.
 */

const P1 = '00000000-0000-0000-0000-0000000000a1';
const P2 = '00000000-0000-0000-0000-0000000000a2';
const B1 = '00000000-0000-0000-0000-0000000000b1';
const B2 = '00000000-0000-0000-0000-0000000000b2';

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
    create table public.branches (id uuid primary key, name text not null);
    create table public.return_stock_history (
      id uuid primary key default gen_random_uuid(),
      product_id uuid not null, product_name text not null,
      type text not null, delta numeric(14,3) not null,
      business_date date not null,
      branch_id uuid references public.branches(id), created_by_name text,
      created_at timestamptz not null default now(), balance_after numeric(14,3) not null default 0,
      production_return_id uuid, ref_id text not null default gen_random_uuid()::text, reason text
    );
    insert into public.branches values ('${B1}', 'Saddar'), ('${B2}', 'Clifton');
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

    -- Branches: Cream Puff before the day came from Saddar, 2 of them via the
    -- one-time move; Basbusa from Clifton; the day's returns carry no branch.
    update public.return_stock_history set branch_id = '${B1}'
     where product_id = '${P1}' and type = 'return_in';
    update public.return_stock_history set created_by_name = 'migration 139'
     where id in (select id from public.return_stock_history
                   where product_id = '${P1}' and type = 'return_in' order by business_date limit 2);
    update public.return_stock_history set branch_id = '${B2}' where product_id = '${P2}';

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

test('the branch breakdown adds up to the Return Stock total', async () => {
  const all = await getReturnStockByBranch();
  const saddar = all.rows.find((r) => r.branchId === B1);
  const clifton = all.rows.find((r) => r.branchId === B2);
  const none = all.rows.find((r) => r.branchId === null);

  assert.ok(saddar && clifton && none, 'every source is listed');
  assert.equal(saddar.branchName, 'Saddar');
  assert.equal(saddar.returns, 7);
  assert.equal(saddar.units, 14);
  assert.equal(saddar.movedUnits, 4);
  assert.equal(saddar.lastReturnDate, '2026-12-07');
  assert.equal(clifton.units, 4);
  assert.equal(clifton.products.length, 1);
  assert.equal(none.branchName, 'No branch recorded');
  assert.equal(none.units, 20);

  // Σ branches = returned in; returned in − transferred = on hand (31 + 4).
  assert.equal(all.rows.reduce((s, r) => s + r.units, 0), all.returnedIn);
  assert.equal(all.transferredOut, 3);
  const onHand = (await getReturnStockRows('2026-12-13')).reduce((s, r) => s + r.balance, 0);
  assert.equal(all.returnedIn - all.transferredOut, onHand);
});

test('the branch breakdown honours the date range', async () => {
  const r = await getReturnStockByBranch({ from: '2026-12-02', to: '2026-12-03' });
  assert.equal(r.returnedIn, 2 * 2 + 2 * 1);
  assert.equal(r.transferredOut, 0);
});

test('the by-branch Excel totals match the summary on both sheets', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await returnStockByBranchWorkbook() as never);
  const [summary, detail] = wb.worksheets;
  assert.ok(summary && detail, 'two sheets');

  const rowsOf = (ws: ExcelJS.Worksheet) => {
    const out: unknown[][] = [];
    ws.eachRow((r) => out.push((r.values as unknown[]).slice(1)));
    return out;
  };
  const sum = rowsOf(summary);
  const saddar = sum.find((r) => r[0] === 'Saddar');
  const total = sum.find((r) => r[0] === 'All branches');
  assert.deepEqual(saddar?.slice(1, 3), [7, 14]);
  assert.equal(total?.[2], 38);
  const text = (v: unknown) =>
    v && typeof v === 'object' && 'richText' in v ? (v as { richText: { text: string }[] }).richText.map((t) => t.text).join('') : String(v ?? '');
  assert.ok(sum.some((r) => text(r[0]).includes('= 35 in Return Stock on hand')), 'reconciliation note');

  const det = rowsOf(detail);
  assert.equal(det.find((r) => r[0] === 'All branches')?.[3], 38);
  assert.equal(det.find((r) => r[0] === 'Clifton total')?.[3], 4);
});

test('the All Return Items Excel has every matching row, read over many pages', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await returnStockMovementsWorkbook({}) as never);
  const ws = wb.worksheets[0]!;
  const out: unknown[][] = [];
  ws.eachRow((r) => out.push((r.values as unknown[]).slice(1)));

  // 7 + 4 + 1 + 4 = 16 ledger rows; at a cap of 3 that is six pages.
  const items = out.filter((r) => r[3] === 'Returned' || r[3] === 'Transferred to Production');
  assert.equal(items.length, 16);
  const total = out.find((r) => r[0] === 'Total');
  assert.equal(total?.[1], '16 items');
  assert.equal(total?.[4], 38 - 3);
  assert.ok(items.some((r) => r[6] === 'Moved from Production Stock (3 Oct 2026)'));

  const saddar = new ExcelJS.Workbook();
  await saddar.xlsx.load(await returnStockMovementsWorkbook({ branchId: B1 }) as never);
  const rows: unknown[][] = [];
  saddar.worksheets[0]!.eachRow((r) => rows.push((r.values as unknown[]).slice(1)));
  assert.equal(rows.find((r) => r[0] === 'Total')?.[1], '7 items');
  assert.ok(rows.some((r) => String(r[0] ?? '').includes('Branch: Saddar')));
});
