import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { setPrisma } from '../../db/prisma';
import { usePglite } from '../../db/testing';
import { PrismaClient } from '../../generated/prisma/client';
import { signAccessToken } from '../auth/tokens';

/**
 * Dry Items Store (migrations 20261110000001/2), end to end.
 *
 * pglite runs the whole production schema (0_baseline and every migration
 * after it, in order), then requests go through the real /api/store router:
 * auth, role and account-switch checks, validation, idempotency, the database
 * functions. DB_MAX_ROWS is tiny so anything that forgets to page shows up.
 *
 * Run: node --import tsx --test src/services/__tests__/dry-store.integration.test.ts
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pg_trgm } = require('@electric-sql/pglite/contrib/pg_trgm') as { pg_trgm: import('@electric-sql/pglite').Extension };

const PRISMA = join(__dirname, '../../../prisma/migrations');
const MIGRATIONS = readdirSync(PRISMA).filter((d) => /^\d/.test(d)).sort();

interface Actor { id: string; email: string; role: string }
const ACTORS: Record<string, Actor> = {
  admin: { id: '20000000-0000-4000-8000-000000000001', email: 'admin@mb.test', role: 'super_admin' },
  store: { id: '20000000-0000-4000-8000-000000000002', email: 'store@mb.test', role: 'store_user' },
  prod: { id: '20000000-0000-4000-8000-000000000003', email: 'prod@mb.test', role: 'production_user' },
  prod2: { id: '20000000-0000-4000-8000-000000000004', email: 'prod2@mb.test', role: 'production_user' },
  fin: { id: '20000000-0000-4000-8000-000000000005', email: 'fin@mb.test', role: 'finance_manager' },
  auditor: { id: '20000000-0000-4000-8000-000000000006', email: 'aud@mb.test', role: 'finance_auditor' },
  branch: { id: '20000000-0000-4000-8000-000000000007', email: 'branch@mb.test', role: 'branch_manager' },
};
const TOKENS: Record<string, string> = {};

let db: PGlite;
let server: Server;
let base: string;
let today = '';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(as: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/api/store${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKENS[as]}`, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: Json = text;
  try { parsed = JSON.parse(text); } catch { /* binary */ }
  return { status: res.status, body: parsed, headers: res.headers };
}

const ok = async (as: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
  const r = await call(as, method, path, body, headers);
  assert.ok(r.status >= 200 && r.status < 300, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

const q = async (sql: string, params: unknown[] = []) => (await db.query<Json>(sql, params)).rows;
const num = async (sql: string, params: unknown[] = []) => Number(Object.values((await q(sql, params))[0])[0]);

const item = (code: string, name: string, extra: Record<string, unknown> = {}) => ({
  itemCode: code, name, category: 'Nuts & Dried Fruit', baseUnit: 'KG', purchaseUnit: 'Box', conversionQty: 1, minStock: 5, ...extra,
});

before(async () => {
  process.env['JWT_SECRET'] = 'dry-store-test-secret-long-enough-for-hs256';
  process.env['DB_MAX_ROWS'] = '3';

  db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(`create extension pg_trgm; create schema app;
    create role anon; create role authenticated; create role service_role; create role mb_api;`);
  for (const m of MIGRATIONS) {
    await db.exec(readFileSync(join(PRISMA, m, 'migration.sql'), 'utf8'));
    if (m === '0_baseline') {
      await db.exec('reset search_path');
      await db.exec(`insert into counters (id, count) values
        ('users', 0), ('finance_payment_voucher', 0), ('finance_receipt_voucher', 0) on conflict do nothing`);
    }
  }
  for (const a of Object.values(ACTORS)) {
    await db.query(`insert into users (id, email, display_name, role) values ($1, $2, $2, $3)`, [a.id, a.email, a.role]);
  }
  today = (await q(`select app.karachi_business_date()::text as d`))[0].d;

  await usePglite(db);
  const prisma = new PrismaClient({ adapter: new PrismaPGlite(db) });
  setPrisma(prisma);
  for (const [name, a] of Object.entries(ACTORS)) {
    const session = await prisma.auth_sessions.create({
      data: { user_id: a.id, client: 'web', expires_at: new Date(Date.now() + 3_600_000) },
      select: { id: true },
    });
    TOKENS[name] = signAccessToken(a.id, session.id).token;
  }

  const files = new Map<string, Buffer>();
  (await import('../file-store')).setFileStore({
    upload: async (_b: string, path: string, buf: Buffer) => { files.set(path, buf); },
    remove: async (_b: string, paths: string[]) => { paths.forEach((p) => files.delete(p)); },
    signUrls: async (_b: string, paths: string[]) => new Map(paths.map((p) => [p, `https://files.test/${p}`])),
  } as unknown as import('../file-store').FileStore);

  const express = (await import('express')).default;
  const { router } = await import('../../routes/store.routes');
  const { errorHandler } = await import('../../middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/api/store', router);
  app.use('/api/attachments', (await import('../../routes/attachments.routes')).router);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await db?.close();
});

// Shared through the workflow below.
let almonds: Json;
let cashews: Json;
let almondBox: Json;

describe('accounts and the store id', () => {
  test('the store exists with a generated id; a Store keeper gets default switches', async () => {
    const me = await ok('store', 'GET', '/me');
    assert.match(me.store.storeCode, /^DRY-STORE-\d{3}$/);
    assert.equal(me.role, 'store_user');
    assert.equal(me.can.receive, true);
    assert.equal(me.can['prices.edit'], false);
    assert.equal(me.can.accounts, false);
  });

  test('Admin lists and sets a Store keeper\'s switches; nobody else may', async () => {
    const list = await ok('admin', 'GET', '/accounts');
    assert.equal(list.length, 1);
    assert.equal(list[0].id, null);
    assert.equal((await call('store', 'GET', '/accounts')).status, 403);
    const saved = await ok('admin', 'PUT', `/accounts/${ACTORS.store!.id}`, { canManageItems: true, canEditPrices: false, canAdjustStock: true, canIssue: true });
    assert.ok(saved.id);
  });

  test('a branch account is shut out of the Store entirely', async () => {
    assert.equal((await call('branch', 'GET', '/items')).status, 403);
    assert.equal((await call('branch', 'GET', '/me')).status, 403);
  });
});

describe('items and Price Control', () => {
  test('the Store keeper creates items with backend ids; duplicates are refused', async () => {
    almonds = await ok('store', 'POST', '/items', item('alm-001', 'Almonds'));
    assert.match(almonds.itemNo, /^DRY-\d{3}$/);
    assert.equal(almonds.itemCode, 'ALM-001');
    cashews = await ok('store', 'POST', '/items', item('CSH-001', 'Cashew Nuts'));
    assert.equal((await call('store', 'POST', '/items', item('ALM-002', 'almonds'))).status, 409);
    assert.equal((await call('store', 'POST', '/items', item('ALM-001', 'Other'))).status, 409);
    assert.equal((await call('store', 'POST', '/items', item('X', 'Bad code'))).status, 400);
    assert.equal((await call('store', 'POST', '/items', item('BAD-1', 'Bad unit', { baseUnit: 'Furlong' }))).status, 400);
  });

  test('a Store keeper cannot set prices unless Admin allows it; Finance Manager can', async () => {
    const body = { itemId: almonds.id, packageName: 'Box', packageQty: 1, price: 2000, effectiveFrom: today };
    assert.equal((await call('store', 'POST', '/prices', body)).status, 403);
    assert.equal((await call('auditor', 'POST', '/prices', body)).status, 403);
    almondBox = await ok('fin', 'POST', '/prices', body);
    assert.match(almondBox.priceNo, /^PRC-\d{4}$/);
    assert.equal(almondBox.state, 'active');
    await ok('admin', 'POST', '/prices', { itemId: cashews.id, packageName: 'Box', packageQty: 1, price: 3000, effectiveFrom: today });
  });

  test('a past effective date and a same-day duplicate are refused', async () => {
    assert.equal((await call('admin', 'POST', '/prices', { itemId: almonds.id, packageName: 'Box', packageQty: 1, price: 1, effectiveFrom: '2020-01-01' })).status, 400);
    assert.equal((await call('admin', 'POST', '/prices', { itemId: almonds.id, packageName: 'Box', packageQty: 1, price: 2100, effectiveFrom: today })).status, 409);
  });
});

describe('receiving keeps every batch at its own price', () => {
  test('first batch 50 KG at Rs. 2,000 and second 30 KG at Rs. 2,200 stay separate', async () => {
    const r1 = await ok('store', 'POST', '/receipts', {
      receiptDate: today, supplierName: 'Hashmi Dry Fruits', clientRequestId: randomUUID(),
      lines: [{ itemId: almonds.id, priceId: almondBox.id, packages: 50, batchNo: 'H-1' }],
    });
    assert.match(r1.receiptNo, /^RCV-\d{6}$/);
    assert.equal(r1.totalAmount, 100000);

    // The Store keeper and Admin may type another price; the reason is optional.
    const overrideLine = { itemId: almonds.id, priceId: almondBox.id, packages: 30, overridePrice: 2200, overrideReason: 'New invoice rate' };
    assert.equal((await call('store', 'POST', '/receipts', { receiptDate: today, supplierName: 'Hashmi Dry Fruits', lines: [{ ...overrideLine, overridePrice: 0 }] })).status, 400);
    assert.equal((await call('fin', 'POST', '/receipts', { receiptDate: today, supplierName: 'Hashmi Dry Fruits', lines: [overrideLine] })).status, 403);
    const r2 = await ok('admin', 'POST', '/receipts', { receiptDate: today, supplierName: 'Hashmi Dry Fruits', lines: [overrideLine] });
    assert.equal(r2.totalAmount, 66000);

    const batches = await q(`select received_qty::float q, remaining_qty::float r, unit_cost::float c from store_batches where item_id = $1 order by created_at`, [almonds.id]);
    assert.deepEqual(batches, [{ q: 50, r: 50, c: 2000 }, { q: 30, r: 30, c: 2200 }]);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [almonds.id]), 80);
  });

  test('the same supplier, date and items is flagged until confirmed; a retry with the same request id is not doubled', async () => {
    const body = { receiptDate: today, supplierName: 'Hashmi Dry Fruits', lines: [{ itemId: almonds.id, priceId: almondBox.id, packages: 50 }] };
    const dup = await call('store', 'POST', '/receipts', body);
    assert.equal(dup.status, 409);
    assert.equal(dup.body.details.code, 'duplicate_receipt');
    assert.match(dup.body.details.duplicateOf, /^RCV-/);

    const cashBody = { receiptDate: today, supplierName: 'Metro', clientRequestId: randomUUID(), lines: [{ itemId: cashews.id, priceId: (await q(`select id from store_item_prices where item_id = $1`, [cashews.id]))[0].id, packages: 10 }] };
    const a = await ok('store', 'POST', '/receipts', cashBody);
    const b = await ok('store', 'POST', '/receipts', { ...cashBody, confirmDuplicate: true });
    assert.equal(a.id, b.id);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [cashews.id]), 10);
  });

  test('a new price never changes the price of stock already received', async () => {
    const tomorrow = (await q(`select ($1::date + 1)::text d`, [today]))[0].d;
    await ok('admin', 'POST', '/prices', { itemId: almonds.id, packageName: 'Box', packageQty: 1, price: 2500, effectiveFrom: tomorrow });
    const prices = await ok('admin', 'GET', `/prices?itemId=${almonds.id}&history=true`);
    assert.deepEqual(prices.map((p: Json) => p.state).sort(), ['active', 'scheduled']);
    const costs = await q(`select unit_cost::float c from store_batches where item_id = $1 order by created_at`, [almonds.id]);
    assert.deepEqual(costs.map((c) => c.c), [2000, 2200]);
  });
});

describe('a price typed on a receipt stays on that receipt', () => {
  test('the Store changes it without a reason; Price Control and older receipts do not move', async () => {
    const dates = await ok('store', 'POST', '/items', item('DAT-001', 'Dates'));
    const price = await ok('admin', 'POST', '/prices', { itemId: dates.id, packageName: 'Box', packageQty: 5, price: 1000, effectiveFrom: today });
    const receive = (packages: number, extra: Json = {}) => ok('store', 'POST', '/receipts', {
      receiptDate: today, supplierName: 'Khajoor House', lines: [{ itemId: dates.id, priceId: price.id, packages, ...extra }],
    });
    const before = await receive(2);
    const changed = await receive(3, { overridePrice: 1150.5 });
    const same = await receive(4, { overridePrice: 1000 });
    const next = await receive(5);

    assert.equal(changed.totalAmount, 3451.5);
    assert.equal(changed.lines[0].pricePerPackage, 1150.5);
    assert.equal(changed.lines[0].listPrice, 1000);
    assert.equal(changed.lines[0].unitCost, 230.1);
    assert.equal(changed.lines[0].overrideReason, 'Price changed on receiving');
    assert.equal(same.lines[0].overrideReason, null, 'typing the same price is not a change');
    assert.equal(next.totalAmount, 5000, 'the next receipt starts from Price Control again');
    const old = await ok('store', 'GET', `/receipts/${before.id}`);
    assert.equal(old.totalAmount, 2000);
    assert.equal(old.lines[0].pricePerPackage, 1000);
    const prices = await ok('admin', 'GET', `/prices?itemId=${dates.id}&history=true`);
    assert.deepEqual(prices.map((p: Json) => [p.price, p.state]), [[1000, 'active']]);
    const audit = await q(`select entity_ref, actor_role, detail from store_audit_events where action = 'price changed' and entity_id = $1`, [changed.id]);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_role, 'store_user');
    assert.match(audit[0].detail, /1150\.50 .*Price Control Rs\. 1000\.00/);
  });
});

describe('any package can be received, priced or not', () => {
  let rice: Json;
  const line = (extra: Json) => ({ receiptDate: today, supplierName: 'Rice Mill', confirmDuplicate: true, lines: [{ itemId: rice.id, packages: 2, ...extra }] });

  test('the Store receives an item with no price, typing what the package holds and costs', async () => {
    rice = await ok('store', 'POST', '/items', item('RIC-001', 'Rice'));
    const r = await ok('store', 'POST', '/receipts', line({ packageName: 'bag', packageQty: 25, overridePrice: 5000 }));
    const l = r.lines[0];
    assert.deepEqual([l.packageName, l.packageQty, l.receivedQty, l.pricePerPackage, l.unitCost, l.amount, l.priceId, l.listPrice],
      ['Bag', 25, 50, 5000, 200, 10000, null, null]);
    assert.equal(r.totalAmount, 10000);
    assert.equal((await ok('store', 'GET', `/items/${rice.id}/history`)).item.availableQty, 50);
    assert.deepEqual(await ok('admin', 'GET', `/prices?itemId=${rice.id}&history=true`), [], 'Price Control is not written');
    const audit = await q(`select actor_role, detail from store_audit_events where action = 'price typed' and entity_id = $1`, [r.id]);
    assert.equal(audit.length, 1);
    assert.match(audit[0].detail, /Rice · Bag of 25.000 KG · Rs. 5000.00/);
  });

  test('a typed package that Price Control prices is received at that price', async () => {
    const price = await ok('admin', 'POST', '/prices', { itemId: rice.id, packageName: 'Bag', packageQty: 50, price: 9000, effectiveFrom: today });
    const r = await ok('store', 'POST', '/receipts', line({ packageName: 'Bag', packageQty: 50 }));
    assert.deepEqual([r.lines[0].priceId, r.lines[0].pricePerPackage, r.lines[0].overrideReason], [price.id, 9000, null]);
    const twice = await call('store', 'POST', '/receipts', { ...line({}), lines: [
      { itemId: rice.id, priceId: price.id, packages: 1 }, { itemId: rice.id, packageName: 'Bag', packageQty: 50, packages: 1 }] });
    assert.equal(twice.status, 400);
    assert.match(JSON.stringify(twice.body), /appears twice/);
  });

  test('refuses a line it cannot cost, and leaves stock alone', async () => {
    const before = await num('select available_qty from store_items where id = $1', [rice.id]);
    const no = async (extra: Json, msg: RegExp) => {
      const r = await call('store', 'POST', '/receipts', line(extra));
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.match(JSON.stringify(r.body), msg);
    };
    await no({ packageName: 'Tin', packageQty: 5 }, /enter the price of one Tin/);
    await no({ packageName: 'Sack', packageQty: 5, overridePrice: 10 }, /not in Store Settings/);
    await no({ packageName: 'Tin', overridePrice: 10 }, /Select the package/);
    await no({ overridePrice: 10 }, /Select the package/);
    const eggs = await ok('store', 'POST', '/items', item('EGG-901', 'Egg Trays', { baseUnit: 'Piece' }));
    await no({ itemId: eggs.id, packageName: 'Box', packageQty: 2.5, overridePrice: 10 }, /whole number/);
    assert.equal(await num('select available_qty from store_items where id = $1', [rice.id]), before);
  });
});

describe('a new supplier and pictures on a receipt', () => {
  const upload = async (as: string) => {
    const form = new FormData();
    form.set('entity', 'store_receipt');
    form.set('photo', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], { type: 'image/jpeg' }), 'bill.jpg');
    const r = await fetch(`${base}/api/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${TOKENS[as]}` }, body: form });
    return { status: r.status, body: (await r.json()) as Json };
  };
  let supplier: Json;

  test('the Store saves a supplier by name once; WhatsApp Purchasing does not list it', async () => {
    supplier = await ok('store', 'POST', '/suppliers', { name: '  Al  Madina Traders ' });
    assert.equal(supplier.name, 'Al Madina Traders');
    assert.match(supplier.supplierCode, /^SPL-/);
    assert.equal((await ok('store', 'POST', '/suppliers', { name: 'al madina TRADERS' })).id, supplier.id);
    assert.ok((await ok('store', 'GET', '/suppliers')).some((s: Json) => s.id === supplier.id));
    assert.equal((await call('store', 'POST', '/suppliers', { name: ' ' })).status, 400);
    assert.equal((await call('fin', 'POST', '/suppliers', { name: 'Nope' })).status, 403);
    // A wildcard in a name is text, not a pattern.
    assert.notEqual((await ok('store', 'POST', '/suppliers', { name: 'Al%' })).id, supplier.id);
    const { listSuppliers } = await import('../purchasing/suppliers.service');
    assert.equal((await listSuppliers({})).suppliers.some((s) => s.id === supplier.id), false);
  });

  test('a picture is saved with the receipt and listed with it; a retry changes nothing', async () => {
    const fig = await ok('store', 'POST', '/items', item('FIG-001', 'Figs'));
    const price = await ok('admin', 'POST', '/prices', { itemId: fig.id, packageName: 'Box', packageQty: 1, price: 700, effectiveFrom: today });
    assert.equal((await upload('prod')).status, 403);
    const up = await upload('store');
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const photo = up.body.attachment;
    const body = { receiptDate: today, supplierId: supplier.id, clientRequestId: randomUUID(), attachmentIds: [photo.id], lines: [{ itemId: fig.id, priceId: price.id, packages: 2 }] };

    // Somebody else's picture is refused before any stock moves.
    assert.equal((await call('admin', 'POST', '/receipts', body)).status, 409);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [fig.id]), 0);

    const saved = await ok('store', 'POST', '/receipts', body);
    assert.equal(saved.supplierName, 'Al Madina Traders');
    assert.deepEqual(saved.attachments.map((a: Json) => a.id), [photo.id]);
    const again = await ok('store', 'POST', '/receipts', body);
    assert.equal(again.id, saved.id);
    assert.equal(again.attachments.length, 1);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [fig.id]), 2);

    const list = await ok('store', 'GET', '/receipts?limit=3');
    const row = list.rows.find((r: Json) => r.id === saved.id);
    assert.match(row.attachments[0].url, /^https:\/\/files\.test\/store_receipt\//);
    assert.ok(list.rows.filter((r: Json) => r.id !== saved.id).every((r: Json) => r.attachments.length === 0));
    assert.equal((await ok('store', 'GET', `/receipts/${saved.id}`)).attachments.length, 1);
    // The same picture cannot back a second receipt.
    assert.equal((await call('store', 'POST', '/receipts', { ...body, clientRequestId: randomUUID(), confirmDuplicate: true })).status, 409);
  });
});

describe('demand → approval → FIFO issue → receipt', () => {
  let demand: Json;
  let issue: Json;

  test('Production raises a demand; only Production may', async () => {
    const body = { requiredDate: today, remarks: 'Morning batch', clientRequestId: randomUUID(), lines: [{ itemId: almonds.id, qty: 60 }, { itemId: cashews.id, qty: 15 }] };
    assert.equal((await call('store', 'POST', '/demands', body)).status, 403);
    demand = await ok('prod', 'POST', '/demands', body);
    assert.match(demand.demandNo, /^DRD-\d{6}$/);
    assert.equal(demand.status, 'pending_review');
    const again = await ok('prod', 'POST', '/demands', body);
    assert.equal(again.id, demand.id, 'a retried submit returns the first demand');
    assert.equal(await num(`select count(*) from store_demands`), 1);
  });

  test('invalid quantities are refused', async () => {
    assert.equal((await call('prod', 'POST', '/demands', { requiredDate: today, lines: [{ itemId: almonds.id, qty: 0 }] })).status, 400);
    assert.equal((await call('prod', 'POST', '/demands', { requiredDate: '2020-01-01', lines: [{ itemId: almonds.id, qty: 1 }] })).status, 400);
    assert.equal((await call('prod', 'POST', '/demands', { requiredDate: today, lines: [{ itemId: almonds.id, qty: 1 }, { itemId: almonds.id, qty: 2 }] })).status, 400);
  });

  test('Production sees only its own demands', async () => {
    assert.equal((await ok('prod2', 'GET', '/demands')).total, 0);
    assert.equal((await call('prod2', 'GET', `/demands/${demand.id}`)).status, 404);
    assert.equal((await ok('prod', 'GET', '/demands')).total, 1);
  });

  test('approval cannot exceed free stock; partial approval needs a reason', async () => {
    const cash = demand.lines.find((l: Json) => l.itemId === cashews.id);
    const r = await call('store', 'POST', `/demand-lines/${cash.id}/decision`, { decision: 'approve' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /free/);
    assert.equal((await call('store', 'POST', `/demand-lines/${cash.id}/decision`, { decision: 'approve', qty: 10 })).status, 400);
    const d = await ok('store', 'POST', `/demand-lines/${cash.id}/decision`, { decision: 'approve', qty: 10, note: 'Only 10 KG in store' });
    assert.equal(d.lines.find((l: Json) => l.id === cash.id).approvedQty, 10);
  });

  test('approve-all approves what fits; production cannot approve', async () => {
    assert.equal((await call('prod', 'POST', `/demands/${demand.id}/approve-all`)).status, 403);
    const r = await ok('store', 'POST', `/demands/${demand.id}/approve-all`);
    assert.equal(r.approved, 1);
    assert.equal(r.demand.status, 'ready_to_issue');
    assert.equal(await num(`select count(*) from notifications where type = 'store_demand_reviewed' and target_user_id = $1`, [ACTORS.prod!.id]), 1);
  });

  test('stock cannot be adjusted under what is committed silently: the adjustment is refused below zero, allowed above', async () => {
    assert.equal((await call('store', 'POST', '/adjustments', { itemId: almonds.id, direction: 'out', qty: 500, reason: 'Damaged' })).status, 409);
    assert.equal((await call('store', 'POST', '/adjustments', { itemId: almonds.id, direction: 'out', qty: 1, reason: 'Other' })).status, 400);
  });

  test('issuing drains the oldest batch first and keeps each batch\'s cost', async () => {
    assert.equal((await call('prod', 'POST', '/issues', { demandId: demand.id, receivedBy: 'Imran' })).status, 403);
    issue = await ok('store', 'POST', '/issues', { demandId: demand.id, receivedBy: 'Imran', clientRequestId: randomUUID() });
    assert.match(issue.issueNo, /^ISS-\d{6}$/);
    const alm = issue.lines.find((l: Json) => l.itemId === almonds.id);
    assert.deepEqual(alm.batches.map((b: Json) => [b.qty, b.unitCost]), [[50, 2000], [10, 2200]]);
    assert.equal(alm.costAmount, 122000);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [almonds.id]), 20);
    assert.deepEqual((await q(`select remaining_qty::float r from store_batches where item_id = $1 order by created_at`, [almonds.id])).map((b) => b.r), [0, 20]);
    const d = await ok('store', 'GET', `/demands/${demand.id}`);
    assert.equal(d.status, 'issued');
    assert.equal((await call('store', 'POST', '/issues', { demandId: demand.id, receivedBy: 'Imran' })).status, 409, 'nothing approved is left');
  });

  test('Production confirms with a difference, which needs a note and reaches Admin', async () => {
    const alm = issue.lines.find((l: Json) => l.itemId === almonds.id);
    assert.equal((await call('prod', 'POST', `/issues/${issue.id}/confirm`, { lines: [{ issueItemId: alm.id, receivedQty: 59 }] })).status, 400);
    const s = await ok('prod', 'POST', `/issues/${issue.id}/confirm`, { lines: [{ issueItemId: alm.id, receivedQty: 59 }], note: 'One kilo short' });
    assert.equal(s.status, 'received_with_difference');
    assert.equal(await num(`select count(*) from notifications where type = 'store_issue_received' and target_role = 'super_admin'`), 1);
    assert.equal((await call('prod', 'POST', `/issues/${issue.id}/confirm`, {})).status, 409);
    assert.equal((await ok('store', 'GET', `/demands/${demand.id}`)).status, 'received');
  });

  test('quantity maintenance: opening + received − issued ± adjusted = closing', async () => {
    await ok('store', 'POST', '/adjustments', { itemId: almonds.id, direction: 'out', qty: 2, reason: 'Damaged', note: 'Torn box' });
    await ok('store', 'POST', '/adjustments', { itemId: almonds.id, direction: 'in', qty: 1, reason: 'Returned from Production' });
    assert.equal((await call('store', 'POST', '/adjustments', { itemId: almonds.id, direction: 'in', qty: 1, reason: 'Opening stock' })).status, 409, 'opening stock is Admin\'s');
    const s = await ok('store', 'GET', `/stock?from=${today}&to=${today}`);
    const a = s.rows.find((r: Json) => r.id === almonds.id);
    assert.equal(a.received, 80);
    assert.equal(a.issued, 60);
    assert.equal(a.adjusted, -2);
    assert.equal(a.returned, 1);
    assert.equal(a.closing, a.opening + a.received + a.returned - a.issued + a.adjusted);
    assert.equal(a.closing, 19);
    assert.equal(a.availableQty, 19);
    const ledger = await ok('store', 'GET', `/items/${almonds.id}/ledger?from=${today}&to=${today}`);
    assert.equal(ledger.closing, 19);
    assert.equal(ledger.rows.at(-1).balance, 19);
    // Batches still add up to the balance.
    assert.equal(await num(`select sum(remaining_qty) from store_batches where item_id = $1`, [almonds.id]), 19);
  });
});

describe('concurrency and negative stock', () => {
  test('two issues racing for the last stock: one succeeds, nothing goes negative', async () => {
    const bag = await ok('store', 'POST', '/items', item('RSN-001', 'Raisins'));
    const price = await ok('admin', 'POST', '/prices', { itemId: bag.id, packageName: 'Box', packageQty: 1, price: 900, effectiveFrom: today });
    await ok('store', 'POST', '/receipts', { receiptDate: today, supplierName: 'Race', lines: [{ itemId: bag.id, priceId: price.id, packages: 5 }] });
    const d1 = await ok('prod', 'POST', '/demands', { requiredDate: today, lines: [{ itemId: bag.id, qty: 5 }] });
    await ok('store', 'POST', `/demand-lines/${d1.lines[0].id}/decision`, { decision: 'approve' });
    const d2 = await ok('prod', 'POST', '/demands', { requiredDate: today, lines: [{ itemId: bag.id, qty: 5 }] });
    // Free stock is now 0, so the second approval is refused outright.
    assert.equal((await call('store', 'POST', `/demand-lines/${d2.lines[0].id}/decision`, { decision: 'approve' })).status, 409);
    // Remove stock behind the approval, then race two issues of the first demand.
    await ok('store', 'POST', '/adjustments', { itemId: bag.id, direction: 'out', qty: 3, reason: 'Spillage' });
    const [a, b] = await Promise.all([
      call('store', 'POST', '/issues', { demandId: d1.id, receivedBy: 'A', lines: [{ lineId: d1.lines[0].id, qty: 2 }] }),
      call('store', 'POST', '/issues', { demandId: d1.id, receivedBy: 'B', lines: [{ lineId: d1.lines[0].id, qty: 2 }] }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(await num(`select available_qty from store_items where id = $1`, [bag.id]), 0);
    assert.equal(await num(`select count(*) from store_batches where remaining_qty < 0`), 0);
  });
});

describe('queries', () => {
  test('a Store keeper raises a query about a receipt; Admin responds and resolves; history stays', async () => {
    const rc = (await q(`select receipt_no from store_receipts order by created_at limit 1`))[0].receipt_no;
    const query = await ok('store', 'POST', '/queries', { subject: 'Bag torn', queryType: 'quantity_difference', description: 'One box arrived torn', relatedReceiptNo: rc });
    assert.match(query.queryNo, /^SQ-\d{6}$/);
    assert.equal(query.relatedReceiptNo, rc);
    assert.equal((await call('store', 'POST', `/queries/${query.id}/messages`, { status: 'resolved' })).status, 403);
    const replied = await ok('admin', 'POST', `/queries/${query.id}/messages`, { body: 'Checked: write it off as Damaged.' });
    assert.equal(replied.status, 'responded');
    const resolved = await ok('admin', 'POST', `/queries/${query.id}/messages`, { status: 'resolved' });
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.messages.length, 2);
    const mine = await ok('store', 'GET', '/queries');
    assert.equal(mine.rows[0].lastReply, 'Checked: write it off as Damaged.');
    assert.equal((await call('prod', 'GET', `/queries/${query.id}`)).status, 404, 'Production cannot read the Store keeper\'s query');
    await ok('admin', 'DELETE', `/queries/${query.id}`);
    assert.equal(await num(`select count(*) from store_query_messages where query_id = $1`, [query.id]), 2);
  });
});

describe('days left, orders and stock counts', () => {
  let flour: Json;
  const planOf = async (id: string) => (await ok('store', 'GET', '/plan')).items.find((x: Json) => x.itemId === id);
  const stockOf = (id: string) => num(`select available_qty from store_items where id = $1`, [id]);

  before(async () => {
    flour = await ok('admin', 'POST', '/items', item('PLN-1', 'Plan Flour', { purchaseUnit: 'Bag', conversionQty: 50, minStock: 10 }));
    const box = (price: number, day: string) => ({
      receiptDate: day, supplierName: 'Plan Traders', confirmDuplicate: true,
      lines: [{ itemId: flour.id, packageName: 'Bag', packageQty: 50, packages: 1, overridePrice: price }],
    });
    await ok('store', 'POST', '/receipts', box(4000, today));
    await ok('store', 'POST', '/receipts', box(4200, today));
  });

  test('the plan reads use, days left, the last package and price, and what to order', async () => {
    let p = await planOf(flour.id);
    assert.equal(p.daysLeft, null, 'never issued: no rate of use');
    assert.deepEqual([p.packageName, p.packageQty, p.price, p.previousPrice, p.supplierName, p.lastReceivedOn], ['Bag', 50, 4200, 4000, 'Plan Traders', today]);
    const d = await ok('prod', 'POST', '/demands', { requiredDate: today, lines: [{ itemId: flour.id, qty: 40 }] });
    await ok('store', 'POST', `/demands/${d.id}/approve-all`);
    assert.equal((await planOf(flour.id)).committed, 40, 'promised stock is not free');
    await ok('store', 'POST', '/issues', { demandId: d.id, receivedBy: 'Baker' });
    p = await planOf(flour.id);
    // One day old, so 40 a day; 60 left → 1 whole day; 14 × 40 + 10 − 60 = 510 → 11 bags.
    assert.deepEqual([p.dailyUse, p.daysLeft, p.suggestedPackages], [40, 1, 11]);
  });

  test('batches that expire within 30 days are listed, soonest first', async () => {
    await db.query(`update store_batches set expiry_date = $2::date + 5 where item_id = $1 and remaining_qty > 0`, [flour.id, today]);
    const e = (await ok('store', 'GET', '/plan')).expiring.filter((x: Json) => x.itemId === flour.id);
    assert.ok(e.length > 0);
    assert.equal(e[0].daysLeft, 5);
  });

  test('an order: the Store sends, only Admin approves, stock does not move, and it is not suggested twice', async () => {
    const was = await stockOf(flour.id);
    const body = { lines: [{ itemId: flour.id, packages: 11 }], clientRequestId: randomUUID() };
    const o = await ok('store', 'POST', '/reorders', body);
    assert.match(o.orderNo, /^ORD-\d{6}$/);
    assert.equal(o.totalAmount, 46200);
    assert.equal(o.lines[0].supplierName, 'Plan Traders');
    assert.equal((await ok('store', 'POST', '/reorders', body)).id, o.id, 'a retry is the same order');
    assert.equal((await call('store', 'POST', `/reorders/${o.id}/decision`, { decision: 'approved' })).status, 403);
    assert.equal((await call('fin', 'GET', '/reorders')).status, 403);
    assert.equal((await call('prod', 'POST', '/reorders', body)).status, 403);
    assert.equal((await ok('admin', 'POST', `/reorders/${o.id}/decision`, { decision: 'approved' })).status, 'approved');
    assert.equal((await call('admin', 'POST', `/reorders/${o.id}/decision`, { decision: 'rejected', note: 'x' })).status, 409);
    const p = await planOf(flour.id);
    assert.deepEqual([p.onOrderQty, p.suggestedPackages], [550, 0]);
    assert.equal(await stockOf(flour.id), was);
    assert.equal(await num(`select count(*) from notifications where type = 'store_reorder'`), 2);
  });

  test('the sender may withdraw an order; a rejection needs a reason', async () => {
    const send = () => ok('store', 'POST', '/reorders', { lines: [{ itemId: flour.id, packages: 1 }] });
    assert.equal((await ok('store', 'POST', `/reorders/${(await send()).id}/decision`, { decision: 'cancelled' })).status, 'cancelled');
    const o = await send();
    assert.equal((await call('admin', 'POST', `/reorders/${o.id}/decision`, { decision: 'rejected' })).status, 400);
    assert.equal((await ok('admin', 'POST', `/reorders/${o.id}/decision`, { decision: 'rejected', note: 'Too soon' })).decisionNote, 'Too soon');
  });

  test('a count changes stock only when Admin approves, by the difference', async () => {
    const was = await stockOf(flour.id);
    const line = (counted: number, shown = was) => ({ itemId: flour.id, countedQty: counted, systemQty: shown });
    assert.equal((await call('store', 'POST', '/counts', { lines: [line(was - 2, was + 1)], reason: 'x' })).status, 409, 'a stale figure is refused');
    assert.equal((await call('store', 'POST', '/counts', { lines: [line(was - 2)] })).status, 400, 'a difference needs a reason');
    assert.equal(await num(`select count(*) from store_counts`), 0, 'a refused count leaves nothing behind');
    const c = await ok('store', 'POST', '/counts', { lines: [line(was - 2)], reason: 'Weighing difference' });
    assert.match(c.countNo, /^CNT-\d{6}$/);
    assert.ok(c.lines[0].diffValue < 0);
    assert.equal(await stockOf(flour.id), was);
    assert.equal((await call('store', 'POST', '/counts', { lines: [line(was)] })).status, 409, 'one open count per item');
    assert.equal((await call('store', 'POST', `/counts/${c.id}/decision`, { decision: 'approved' })).status, 403);
    // 5 more arrive before Admin looks: they are kept.
    await ok('store', 'POST', '/adjustments', { itemId: flour.id, direction: 'in', qty: 5, reason: 'Count correction' });
    const done = await ok('admin', 'POST', `/counts/${c.id}/decision`, { decision: 'approved' });
    assert.match(done.lines[0].adjNo, /^ADJ-/);
    assert.equal(await stockOf(flour.id), was + 3);
    assert.equal(await num(`select sum(remaining_qty) from store_batches where item_id = $1`, [flour.id]), was + 3);
    const ledger = await ok('store', 'GET', `/items/${flour.id}/ledger?from=${today}&to=${today}`);
    assert.ok(ledger.rows.some((r: Json) => String(r.detail).includes(c.countNo)));
    assert.equal((await call('admin', 'POST', `/counts/${c.id}/decision`, { decision: 'approved' })).status, 409);
  });

  test('a matching count is recorded without moving stock; Finance reads the plan only', async () => {
    const was = await stockOf(flour.id);
    const c = await ok('store', 'POST', '/counts', { lines: [{ itemId: flour.id, countedQty: was, systemQty: was }] });
    await ok('admin', 'POST', `/counts/${c.id}/decision`, { decision: 'approved' });
    assert.equal(await stockOf(flour.id), was);
    const list = await ok('store', 'GET', '/counts');
    assert.equal(list.rows[0].id, c.id);
    assert.equal((await ok('auditor', 'GET', '/plan')).lastCountDate, today);
    assert.equal((await call('auditor', 'POST', '/counts', { lines: [] })).status, 403);
  });
});

describe('reports, dashboard and Finance', () => {
  test('every report runs and exports; the dashboard answers', async () => {
    for (const t of ['daily_receiving', 'monthly_receiving', 'item_stock', 'purchase_price_history', 'production_demand', 'approved_demand', 'stock_issuance', 'remaining_stock', 'stock_adjustment', 'stock_valuation']) {
      const r = await ok('auditor', 'GET', `/reports/${t}?from=${today}&to=${today}`);
      assert.ok(Array.isArray(r.rows), t);
    }
    const x = await call('store', 'GET', `/reports/stock_issuance/export?from=${today}&to=${today}`);
    assert.equal(x.status, 200);
    assert.match(String(x.headers.get('content-type')), /spreadsheetml/);
    const dash = await ok('store', 'GET', `/dashboard?from=${today}&to=${today}&period=day`);
    assert.ok(dash.receivedToday.amount > 0);
    assert.equal((await call('prod', 'GET', '/dashboard')).status, 403);
  });

  test('nothing the Store did reached the Finance ledger', async () => {
    // The ledger (post_finance_ledger_entry writes ledger_entries), Finance's
    // own transactions, and expenses: all untouched by receiving and issuing.
    for (const t of ['ledger_entries', 'finance_transactions', 'expenses']) {
      assert.equal(await num(`select count(*) from public.${t}`), 0, t);
    }
  });
});

describe('suppliers and purchase orders', () => {
  let rice: Json; let salt: Json; let oil: Json; let s1: Json; let s2: Json;
  const planOf = async (id: string) => (await ok('store', 'GET', '/plan')).items.find((x: Json) => x.itemId === id);
  const stockOf = (id: string) => num(`select available_qty from store_items where id = $1`, [id]);
  const act = (as: string, id: string, action: string, reason?: string) => call(as, 'POST', `/purchase-orders/${id}/action`, { action, reason });
  const line = (i: Json, packages: number, price: number) => ({ itemId: i.id, packageName: 'Bag', packageQty: 50, packages, overridePrice: price });
  const poLine = (i: Json, n: number, price: number) => ({ itemId: i.id, packageName: 'Bag', packageQty: 50, qtyPackages: n, expectedPrice: price });
  const deliver = (s: Json, lines: Json[], extra: Json = {}) =>
    ({ receiptDate: today, supplierId: s.id, confirmDuplicate: true, clientRequestId: randomUUID(), lines, ...extra });

  before(async () => {
    rice = await ok('admin', 'POST', '/items', item('PO-1', 'Order Rice', { purchaseUnit: 'Bag', conversionQty: 50 }));
    salt = await ok('admin', 'POST', '/items', item('PO-2', 'Order Salt', { purchaseUnit: 'Bag', conversionQty: 50 }));
    oil = await ok('admin', 'POST', '/items', item('PO-3', 'Order Oil', { purchaseUnit: 'Bag', conversionQty: 50 }));
    s1 = await ok('store', 'POST', '/suppliers', { name: 'Order House One', phone: '051-111', address: 'Raja Bazar', leadTimeDays: 2 });
    s2 = await ok('store', 'POST', '/suppliers', { name: 'Order House Two' });
  });

  test('a supplier keeps every detail, has one name, and can be switched off and on', async () => {
    assert.deepEqual([s1.phone, s1.address, s1.leadTimeDays], ['051-111', 'Raja Bazar', 2]);
    assert.equal((await call('store', 'POST', '/suppliers', { name: 'order house ONE', phone: '1' })).status, 409);
    assert.equal((await call('store', 'PUT', `/suppliers/${s2.id}`, { name: 'Order House One' })).status, 409);
    assert.equal((await call('fin', 'PUT', `/suppliers/${s2.id}`, { name: 'X' })).status, 403);
    await ok('store', 'PUT', `/suppliers/${s2.id}`, { name: 'Order House Two', isActive: false });
    assert.equal((await ok('store', 'GET', '/suppliers')).some((s: Json) => s.id === s2.id), false);
    assert.equal((await ok('store', 'GET', '/suppliers?includeInactive=true')).find((s: Json) => s.id === s2.id).isActive, false);
    assert.equal((await call('store', 'POST', '/purchase-orders', { supplierId: s2.id, lines: [poLine(rice, 1, 1)] })).status, 404);
    await ok('store', 'PUT', `/suppliers/${s2.id}`, { name: 'Order House Two', isActive: true });
  });

  test('history: price now and before, the total, and what another supplier charges', async () => {
    await ok('store', 'POST', '/receipts', deliver(s1, [line(rice, 1, 5000)]));
    await ok('store', 'POST', '/receipts', deliver(s1, [line(rice, 2, 5500)]));
    await ok('store', 'POST', '/receipts', deliver(s2, [line(rice, 1, 5200)]));
    // An older receipt that carries only the supplier's name still counts.
    await ok('store', 'POST', '/receipts', { receiptDate: today, supplierName: 'ORDER house one', confirmDuplicate: true, lines: [line(salt, 1, 1000)] });
    const x = await ok('store', 'GET', `/suppliers/${s1.id}/history`);
    const r = x.items.find((i: Json) => i.itemId === rice.id);
    assert.deepEqual([r.price, r.previousPrice, r.deliveries, r.otherSupplier, r.otherUnitPrice], [5500, 5000, 2, 'Order House Two', 104]);
    assert.deepEqual(r.history.map((h: Json) => h.price), [5000, 5500], 'oldest first');
    assert.equal(x.receipts.length, 3);
    assert.equal(x.months.length, 6);
    assert.equal(x.months[5].amount, 17000);
    const row = (await ok('store', 'GET', '/suppliers')).find((s: Json) => s.id === s1.id);
    assert.deepEqual([row.deliveries, row.totalAmount, row.lastDelivery, row.openOrders], [3, 17000, today, 0]);
    assert.equal((await call('fin', 'GET', `/suppliers/${s1.id}/history`)).status, 403);
    assert.equal((await call('store', 'GET', `/suppliers/${randomUUID()}/history`)).status, 404);
  });

  test('an approved order becomes one purchase order per supplier, once, and is not counted twice', async () => {
    const o = await ok('store', 'POST', '/reorders', { lines: [{ itemId: rice.id, packages: 4 }, { itemId: salt.id, packages: 2 }, { itemId: oil.id, packages: 1 }] });
    const body = { lines: [{ itemId: rice.id, supplierId: s1.id }, { itemId: salt.id, supplierId: s2.id }, { itemId: oil.id, supplierId: s1.id }] };
    assert.equal((await call('store', 'POST', `/reorders/${o.id}/purchase-orders`, body)).status, 409, 'not approved yet');
    await ok('admin', 'POST', `/reorders/${o.id}/decision`, { decision: 'approved' });
    assert.equal((await call('store', 'POST', `/reorders/${o.id}/purchase-orders`, { lines: body.lines.slice(0, 2) })).status, 400, 'every item needs a supplier');
    const before = (await planOf(rice.id)).onOrderQty;
    assert.equal(before, 200);
    const done = await ok('store', 'POST', `/reorders/${o.id}/purchase-orders`, body);
    assert.equal(done.purchaseOrders.length, 2);
    assert.equal((await planOf(rice.id)).onOrderQty, 200);
    assert.equal((await call('store', 'POST', `/reorders/${o.id}/purchase-orders`, body)).status, 409, 'only once');
    const po = await ok('store', 'GET', `/purchase-orders/${done.purchaseOrders[0].id}`);
    assert.deepEqual([po.status, po.supplierName, po.reorderNo, po.lines.length, po.totalAmount], ['approved', 'Order House One', o.orderNo, 2, 4 * 5200]);
    for (const p of done.purchaseOrders) assert.equal((await act('store', p.id, 'cancel', 'Test over')).status, 200);
    assert.equal((await ok('store', 'GET', '/reorders')).rows.find((r: Json) => r.id === o.id).purchaseOrders.length, 0);
  });

  test('an order the Store writes waits for Admin; only Admin approves; it moves no stock', async () => {
    const was = await stockOf(rice.id);
    const body = { supplierId: s1.id, expectedDate: today, clientRequestId: randomUUID(), lines: [poLine(rice, 3, 5500), poLine(salt, 2, 1000)] };
    const p = await ok('store', 'POST', '/purchase-orders', body);
    assert.match(p.poNo, /^PO-\d{6}$/);
    assert.deepEqual([p.status, p.totalAmount], ['pending_approval', 18500]);
    assert.equal((await ok('store', 'POST', '/purchase-orders', body)).id, p.id, 'a retry is the same order');
    assert.equal((await act('store', p.id, 'approve')).status, 409);
    assert.equal((await act('store', p.id, 'send')).status, 409);
    assert.equal((await act('fin', p.id, 'approve')).status, 403);
    assert.equal((await call('store', 'POST', '/receipts', deliver(s1, [line(rice, 1, 5500)], { poId: p.id }))).status, 409, 'not approved');
    assert.equal((await act('admin', p.id, 'approve')).status, 200);
    assert.equal((await act('store', p.id, 'send')).status, 200);
    assert.equal(await stockOf(rice.id), was);
    assert.equal((await ok('store', 'GET', '/plan')).dueOrders.some((d: Json) => d.id === p.id), true);
    const list = await ok('store', 'GET', `/purchase-orders?status=approved,sent&supplierId=${s1.id}`);
    assert.deepEqual([list.total, list.counts.sent], [1, 1]);
    assert.equal((await call('store', 'POST', '/purchase-orders', { supplierId: s1.id, lines: [poLine(rice, 1.5, 1)] })).status, 400);

    // Part of it, twice sent: counted once.
    const part = deliver(s1, [line(rice, 2, 5600)], { poId: p.id });
    assert.equal((await call('store', 'POST', '/receipts', deliver(s2, [line(rice, 2, 5600)], { poId: p.id }))).status, 409, 'another supplier');
    assert.equal((await call('store', 'POST', '/receipts', deliver(s1, [line(oil, 1, 10)], { poId: p.id }))).status, 409, 'not on the order');
    assert.equal(await stockOf(oil.id), 0, 'a refused delivery leaves nothing');
    const rc = await ok('store', 'POST', '/receipts', part);
    assert.equal((await ok('store', 'POST', '/receipts', part)).id, rc.id);
    let now = await ok('store', 'GET', `/purchase-orders/${p.id}`);
    assert.deepEqual([now.status, now.lines[0].receivedQtyBase, now.receipts.length], ['partially_received', 100, 1]);
    assert.equal(await stockOf(rice.id), was + 100);
    assert.equal((await planOf(rice.id)).onOrderQty, 50);
    assert.equal((await act('store', p.id, 'cancel', 'late')).status, 409, 'part of it is here');
    await ok('store', 'POST', '/receipts', deliver(s1, [line(rice, 1, 5600), line(salt, 2, 1000)], { poId: p.id }));
    now = await ok('store', 'GET', `/purchase-orders/${p.id}`);
    assert.deepEqual([now.status, now.receipts.length], ['received', 2]);
    assert.equal((await planOf(rice.id)).onOrderQty, 0);
    assert.equal((await call('store', 'POST', '/receipts', deliver(s1, [line(rice, 1, 5600)], { poId: p.id }))).status, 409, 'complete');
    assert.equal((await ok('store', 'GET', `/suppliers/${s1.id}/history`)).averageDays, 0);
  });

  test('closing the rest and cancelling need a reason; an Admin order is approved at once', async () => {
    const p = await ok('admin', 'POST', '/purchase-orders', { supplierId: s1.id, lines: [poLine(rice, 3, 5500)] });
    assert.equal(p.status, 'approved');
    await ok('store', 'POST', '/receipts', deliver(s1, [line(rice, 1, 5500)], { poId: p.id }));
    assert.equal((await act('store', p.id, 'short_close')).status, 400);
    assert.equal((await act('store', p.id, 'short_close', 'Supplier has no more')).body.status, 'closed');
    assert.equal((await planOf(rice.id)).onOrderQty, 0, 'the rest is no longer coming');
    const q = await ok('store', 'POST', '/purchase-orders', { supplierId: s1.id, lines: [poLine(rice, 1, 5500)] });
    assert.equal((await act('store', q.id, 'cancel')).status, 400);
    assert.equal((await act('store', q.id, 'cancel', 'Not needed')).body.status, 'cancelled');
  });
});
