import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { PGlite } from '@electric-sql/pglite';
import { usePglite } from '../../db/testing';
import { genericExcelMultiSheet } from '../../services/production-export.service';
import { buildReport } from '../production-reports.routes';

/**
 * Prepared Items (Date-wise) Excel: one row per product, a column for every
 * day of the window holding that day's prepared figure, a Total column and a
 * Total row. The read cap is 3 so the ledger needs several pages.
 */

const P1 = '00000000-0000-0000-0000-0000000000c1';
const P2 = '00000000-0000-0000-0000-0000000000c2';
let savedCap: string | undefined;

before(async () => {
  savedCap = process.env['DB_MAX_ROWS'];
  process.env['DB_MAX_ROWS'] = '3';
  const db = new PGlite();
  await db.exec(`
    create table public.products (id uuid primary key, name text not null, stock_code text, category_name text);
    create table public.production_stock_history (
      id uuid primary key default gen_random_uuid(),
      product_id uuid not null, product_name text not null, type text not null,
      delta numeric(14,3) not null, business_date date not null
    );
    insert into public.products values ('${P1}', 'Cream Puff', 'CP-1', 'Pastry'), ('${P2}', 'Basbusa', 'BB-1', 'Sweets');
    insert into public.production_stock_history (product_id, product_name, type, delta, business_date) values
      ('${P1}', 'Cream Puff', 'prepare', 10, '2026-12-01'),
      ('${P1}', 'Cream Puff', 'prepare',  5, '2026-12-01'),
      ('${P1}', 'Cream Puff', 'prepare', -2, '2026-12-01'),
      ('${P1}', 'Cream Puff', 'prepare',  8, '2026-12-03'),
      ('${P2}', 'Basbusa',    'prepare',  4, '2026-12-02'),
      ('${P2}', 'Basbusa',    'prepare',  6, '2026-12-03'),
      ('${P2}', 'Basbusa',    'prepare',  1, '2026-12-03'),
      ('${P2}', 'Basbusa',    'sale',    -9, '2026-12-03'),
      ('${P1}', 'Cream Puff', 'prepare', 99, '2026-12-05');
  `);
  await usePglite(db);
});

after(() => {
  if (savedCap === undefined) delete process.env['DB_MAX_ROWS'];
  else process.env['DB_MAX_ROWS'] = savedCap;
});

test('the Date-wise sheet has a column per day and totals that match the Total sheet', async () => {
  const r = await buildReport('prepared-detail', 'monthly', { fromStr: '2026-12-01', toStr: '2026-12-03' });
  assert.ok(r.excelSheets, 'Excel sheets are built');
  const [datewise, total] = r.excelSheets;
  assert.equal(datewise!.title, 'Date-wise');
  assert.deepEqual(datewise!.headers, ['Item Code', 'Product', 'Category', '01 Dec', '02 Dec', '03 Dec', 'Total']);
  // Basbusa sorts before Cream Puff; the sale movement and the 5 Dec batch are out.
  assert.deepEqual(datewise!.rows, [
    ['BB-1', 'Basbusa', 'Sweets', 0, 4, 7, 11],
    ['CP-1', 'Cream Puff', 'Pastry', 13, 0, 8, 21],
    ['Total', '', '', 13, 4, 15, 32],
  ]);
  assert.deepEqual(total!.rows, [['BB-1', 'Basbusa', 'Sweets', 11], ['CP-1', 'Cream Puff', 'Pastry', 21], ['Total', '', '', 32]]);
  // The on-screen preview and PDF/CSV keep the totals table.
  assert.deepEqual(r.headers, ['Item Code', 'Product', 'Category', 'Qty Prepared']);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await genericExcelMultiSheet(r.excelSheets) as never);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Date-wise', 'Total']);
});
