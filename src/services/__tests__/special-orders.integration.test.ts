import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
const { pg_trgm } = require('@electric-sql/pglite/contrib/pg_trgm') as { pg_trgm: import('@electric-sql/pglite').Extension };
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { dbFor } from '../../db';
import { setPrisma } from '../../db/prisma';
import { usePglite } from '../../db/testing';
import { PrismaClient } from '../../generated/prisma/client';
import { signAccessToken } from '../auth/tokens';
import { CreateProductionOrderSchema, businessDateStr } from '../../shared';

/**
 * Special Orders, end to end, against the REAL schema and the REAL routes.
 *
 * pglite runs every migration. Special Orders made under the OLD workflow — in
 * Production Stock, in branch stock, sold at the till — are written just before
 * the last one, which has to link them to their branch without moving a figure.
 *
 * The rule under test: a Special Order belongs to its branch. Nothing here may
 * write `products`, `production_stock`, `production_stock_history`, `stock` or
 * `stock_history`, so most tests end by comparing those tables with themselves.
 */

const PRISMA = join(__dirname, '../../../prisma/migrations');
const THIS = '20261229000001_special_orders_branch_owned';
const MIGRATIONS = readdirSync(PRISMA).filter((m) => /^\d/.test(m)).sort();
const sqlOf = (m: string) => readFileSync(join(PRISMA, m, 'migration.sql'), 'utf8');

let db: PGlite;
let server: Server;
let base: string;

// ── Actors ───────────────────────────────────────────────────────────────────
const BRANCH_A = '00000000-0000-4000-8000-00000000000a';
const BRANCH_B = '00000000-0000-4000-8000-00000000000b';
interface Actor { id: string; email: string; role: string; branchId: string | null; branchName: string | null }
const ACTORS: Record<string, Actor> = {
  'branch-a': { id: '10000000-0000-4000-8000-000000000001', email: 'a@mb.test', role: 'branch_manager', branchId: BRANCH_A, branchName: 'DHA Branch' },
  'branch-b': { id: '10000000-0000-4000-8000-000000000002', email: 'b@mb.test', role: 'branch_manager', branchId: BRANCH_B, branchName: 'Gulshan Branch' },
  production: { id: '10000000-0000-4000-8000-000000000003', email: 'prod@mb.test', role: 'production_user', branchId: null, branchName: null },
  admin: { id: '10000000-0000-4000-8000-000000000004', email: 'admin@mb.test', role: 'super_admin', branchId: null, branchName: null },
  finance: { id: '10000000-0000-4000-8000-000000000005', email: 'fin@mb.test', role: 'finance_manager', branchId: null, branchName: null },
};
/** The access token each actor sends, filled in once their session exists. */
const TOKENS: Record<string, string> = {};

/** A database function called directly, the way a route calls it. */
const rpc = (fn: string, args: Record<string, unknown> = {}) => dbFor('special-orders').rpc(fn, args);

// ── HTTP helpers ─────────────────────────────────────────────────────────────
async function call(as: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKENS[as] ?? as}`, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}

/** A staged (unbound) photo, as POST /api/attachments would leave it. */
async function stagePhoto(as: string, entity: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into attachments (entity, storage_path, uploaded_by, mime_type, size_bytes)
     values ($1, $2, $3, 'image/webp', 1) returning id`,
    [entity, `${entity}/${Math.random().toString(36).slice(2)}.webp`, ACTORS[as]!.id],
  );
  return rows[0]!.id;
}

const line = (name: string, qty: number, amount: number, extra: Record<string, unknown> = {}) =>
  ({ name, qty, amount, description: '', attachmentIds: [], ...extra });

async function raise(as: string, items: unknown[], headers: Record<string, string> = {}) {
  const res = await call(as, 'POST', '/api/special-orders', { items }, headers);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body as { id: string; orderNumber: string };
}

async function listFor(as: string) {
  const res = await call(as, 'GET', '/api/special-orders');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return res.body.orders as any[];
}
const orderFor = async (as: string, id: string) => (await listFor(as)).find((o) => o.id === id);

const prepare = (id: string, body?: unknown) => call('production', 'PUT', `/api/special-orders/${id}/prepare`, body);

/** The branch's Verify & Approve, with a freshly staged photo. */
async function verify(as: string, id: string, items?: { itemId: string; receivedQty: number }[], headers: Record<string, string> = {}) {
  const photo = await stagePhoto(as, 'special_order_verification');
  const res = await call(as, 'PUT', `/api/special-orders/${id}/verify`, { attachmentIds: [photo], paymentMethod: 'cash', ...(items ? { items } : {}) }, headers);
  return { res, photo };
}

// ── What must never move ─────────────────────────────────────────────────────
const num = async (sql: string, params: unknown[] = []) =>
  Number((await db.query<{ n: string | number }>(sql, params)).rows[0]!.n);
/** Admin items, Production Stock, branch stock and demand — whole rows, as text. */
async function protectedRecords(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of ['products', 'product_price_history', 'production_stock', 'production_stock_history', 'stock', 'stock_history', 'production_orders', 'production_order_items']) {
    const { rows } = await db.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as h from ${t} t`);
    out[t] = rows[0]!.h;
  }
  out['stock_numbers'] = String(await num(`select coalesce(max(count), 0) as n from counters where id = 'stock'`));
  return out;
}
interface SaleRow { id: string; order_number: string; branch_id: string; subtotal: string; tax_amount: string; grand_total: string; payment_method: string; status: string; notes: string; created_by_name: string; business_date: string }
const salesOf = async (specialOrderId: string) =>
  (await db.query<SaleRow>(`select *, business_date::text as business_date from orders where special_order_id = $1`, [specialOrderId])).rows;

let historyBefore: unknown;
let protectedBefore: Record<string, string>;

/** Every past sale and Special Order figure, without the columns this work adds. */
const history = async () => (await db.query(`
  select o.id, o.order_number, o.branch_id, o.subtotal, o.discount_total, o.grand_total, o.payment_method, o.business_date, o.created_at, o.updated_at,
         i.id as line_id, i.product_id, i.product_name, i.qty, i.unit_price, i.line_total
    from orders o join order_items i on i.order_id = o.id order by o.order_number, i.line_no`)).rows;

/**
 * OLD-1 (branch A): two lines, both received; one sold at the till, one still in stock.
 * OLD-2 (branch B): prepared, never received — still in Production Stock.
 * …and one special item with no order behind it.
 */
async function seedOldWorkflow() {
  const product = async (name: string, special = true) =>
    (await db.query<{ id: string }>(`insert into products (name, price, is_special) values ($1, 1500, $2) returning id`, [name, special])).rows[0]!.id;
  const move = (fn: string, args: string) => db.query(`select ${fn}(${args})`);
  await product('Catalogue Cake', false);
  await product('Orphan Cake');
  for (const [n, branch, names] of [['OLD-1', BRANCH_A, ['Old Sold Cake', 'Old Stocked Cake']], ['OLD-2', BRANCH_B, ['Old Refused Cake']]] as const) {
    const id = (await db.query<{ id: string }>(
      `insert into special_orders (order_number, branch_id, branch_name, business_date, status, created_by_name, submitted_at, verified_at)
       values ($1, $2, 'x', '2026-10-05', 'approved', 'old@mb.test', '2026-10-05T10:00:00Z', '2026-10-06T10:00:00Z') returning id`, [n, branch])).rows[0]!.id;
    for (const [k, name] of names.entries()) {
      const p = await product(`${name} — ${n}/${k + 1}`);
      const received = n === 'OLD-1' ? 1 : 0;
      await db.query(`insert into special_order_items (special_order_id, product_id, item_name, qty, amount, line_no, prepared_qty, verified_qty)
                      values ($1, $2, $3, 1, 1500, $4, 1, $5)`, [id, p, name, k + 1, received]);
      await move('apply_production_stock_movement', `p_product_id => '${p}', p_product_name => '${name}', p_delta => 1, p_type => 'prepare', p_ref_id => '${n}/${k + 1}', p_business_date => '2026-10-05'`);
      if (!received) continue;
      await move('apply_production_stock_movement', `p_product_id => '${p}', p_product_name => '${name}', p_delta => -1, p_type => 'transfer_out', p_ref_id => '${n}/${k + 1}', p_business_date => '2026-10-06'`);
      await move('apply_stock_movement', `p_branch_id => '${branch}', p_product_id => '${p}', p_product_name => '${name}', p_delta => 1, p_type => 'production', p_ref_id => '${n}/${k + 1}', p_business_date => '2026-10-06'`);
      if (name === 'Old Sold Cake') await tillSale(branch, p, name, 'MB-OLD-1');
    }
  }
}

/** A sale through commit_sale, as POST /api/orders/pos makes it. */
async function tillSale(branch: string, productId: string, name: string, number: string) {
  const { rows } = await db.query<{ r: { status: string } }>(`select commit_sale($1::jsonb, $2::jsonb, $3::uuid, '2026-10-07') as r`, [
    JSON.stringify({ orderNumber: number, branchName: 'x', customerName: 'Walking Customer', subtotal: 1500, grandTotal: 1500, paymentMethod: 'cash', status: 'delivered' }),
    JSON.stringify([{ productId, productName: name, unitPrice: 1500, qty: 1, lineTotal: 1500 }]), branch]);
  assert.equal(rows[0]!.r.status, 'ok');
}

before(async () => {
  process.env['JWT_SECRET'] = 'special-orders-test-secret-that-is-long-enough';
  process.env['FILES_S3_BUCKET'] = 'test-bucket';
  process.env['PUBLIC_API_URL'] = 'https://api.test';

  db = new PGlite({ extensions: { pg_trgm } });
  await db.exec(`create extension pg_trgm; create schema app;
    create role anon; create role authenticated; create role service_role; create role mb_api;`);
  for (const m of MIGRATIONS.filter((x) => x < THIS)) {
    await db.exec(sqlOf(m));
    if (m === '0_baseline') await db.exec('reset search_path');
  }
  await db.exec(`insert into counters (id, count) values ('users', 0), ('demand', 0), ('expenses', 0), ('finance_queries', 0), ('price_history', 0), ('special_events', 0), ('stock', 0), ('support', 0),
    ('special_order', 100), ('orders', 500) on conflict (id) do update set count = excluded.count`);
  await db.query(`insert into branches (id, name, slug) values ($1, 'DHA Branch', 'dha-branch'), ($2, 'Gulshan Branch', 'gulshan-branch')`, [BRANCH_A, BRANCH_B]);
  for (const a of Object.values(ACTORS)) {
    await db.query(
      `insert into users (id, email, display_name, role, branch_id, branch_name) values ($1, $2, $2, $3, $4, $5)`,
      [a.id, a.email, a.role, a.branchId, a.branchName],
    );
  }
  await seedOldWorkflow();
  historyBefore = await history();
  protectedBefore = await protectedRecords();
  for (const m of MIGRATIONS.filter((x) => x >= THIS)) await db.exec(sqlOf(m));

  await usePglite(db);
  const prisma = new PrismaClient({ adapter: new PrismaPGlite(db) });
  setPrisma(prisma);

  // Each actor is a real account with a real session, and the token they send
  // is one the API signed — requests go through `authenticate` as they do live.
  for (const [name, a] of Object.entries(ACTORS)) {
    const session = await prisma.auth_sessions.create({
      data: { user_id: a.id, client: 'web', expires_at: new Date(Date.now() + 3_600_000) },
      select: { id: true },
    });
    TOKENS[name] = signAccessToken(a.id, session.id).token;
  }

  // Photo URLs are signed without a network: the store is handed in.
  const { setFileStore } = await import('../file-store');
  setFileStore({
    upload: async () => undefined,
    remove: async () => undefined,
    signUrls: async (_bucket, paths) => new Map(paths.map((path) => [path, `https://signed.test/${path}`])),
    publicUrl: (_bucket, path) => `https://api.test/api/public/branding/${path}`,
  });

  const express = (await import('express')).default;
  const { router } = await import('../../routes/special-orders.routes');
  const { router: productsRouter } = await import('../../routes/products.routes');
  const { router: ordersRouter } = await import('../../routes/orders.routes');
  const { router: stockRouter } = await import('../../routes/stock.routes');
  const { errorHandler } = await import('../../middleware/errorHandler');
  const app = express();
  app.use(express.json());
  app.use('/api/special-orders', router);
  app.use('/api/products', productsRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/stock', stockRouter);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await db?.close();
});

describe('history: records made under the old workflow', () => {
  test('no sale, stock, Production or Admin figure moved, and nothing was duplicated', async () => {
    assert.deepEqual(await history(), historyBefore);
    assert.deepEqual(await protectedRecords(), protectedBefore);
  });

  test('every past line and its sale carry a Product ID of the branch that raised it', async () => {
    const { rows } = await db.query<Record<string, unknown>>(`
      select i.item_name, p.product_code, p.branch_id = o.branch_id as own, p.legacy_product_id = i.product_id as linked, s.branch_product_code
        from special_order_items i join special_orders o on o.id = i.special_order_id join branch_special_products p on p.id = i.branch_product_id
        left join order_items s on s.branch_product_id = p.id where o.order_number like 'OLD-%' order by o.order_number, i.line_no`);
    assert.deepEqual(rows, [
      { item_name: 'Old Sold Cake', product_code: 'DHA-BRANCH-SP-0001', own: true, linked: true, branch_product_code: 'DHA-BRANCH-SP-0001' },
      { item_name: 'Old Stocked Cake', product_code: 'DHA-BRANCH-SP-0002', own: true, linked: true, branch_product_code: null },
      { item_name: 'Old Refused Cake', product_code: 'GULSHAN-BRANCH-SP-0001', own: true, linked: true, branch_product_code: null },
    ]);
  });

  test('what cannot be tied to a branch is reported, not guessed', async () => {
    const { rows } = await db.query<{ reason: string; name: string }>(`select reason, name from special_order_review order by reason`);
    assert.deepEqual(rows, [{ reason: 'left_in_production_stock', name: 'Old Refused Cake' }, { reason: 'product_without_order', name: 'Orphan Cake' }]);
  });

  test('each branch reads its own history, with the sale; the other branch does not', async () => {
    const read = async (as: string) => (await call(as, 'GET', '/api/special-orders?history=1')).body.orders as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const a = await read('branch-a');
    assert.deepEqual(a.map((o) => o.orderNumber), ['OLD-1']);
    assert.deepEqual(a[0].sales.map((x: { orderNumber: string }) => x.orderNumber), ['MB-OLD-1']);
    assert.equal(a[0].items[0].productCode, 'DHA-BRANCH-SP-0001');
    assert.deepEqual((await read('branch-b')).map((o) => o.orderNumber), ['OLD-2']);
    // Narrowing by another branch does not widen a branch's own scope.
    const forced = await call('branch-b', 'GET', `/api/special-orders?history=1&branchId=${BRANCH_A}`);
    assert.deepEqual(forced.body.orders.map((o: { orderNumber: string }) => o.orderNumber), ['OLD-2']);
  });

  test("an old item in branch stock shows to its branch, never in Admin's stock list", async () => {
    const names = async (as: string) => {
      const { status, body } = await call(as, 'GET', `/api/stock?branchId=${BRANCH_A}`);
      assert.equal(status, 200, JSON.stringify(body));
      return (body.rows as { productName: string }[]).map((r) => r.productName);
    };
    assert.ok((await names('branch-a')).some((n) => n.startsWith('Old Stocked Cake')));
    const { rows } = await db.query<{ name: string }>('select name from products where is_special');
    const admin = await names('admin');
    assert.ok(admin.length > 0);
    assert.deepEqual(admin.filter((n) => rows.some((r) => r.name === n)), []);
  });

  test('an old item still in branch stock is sold at the till as before, and gets its Branch Product ID', async () => {
    const listed = await call('branch-a', 'GET', '/api/products?sellable=true');
    const stocked = listed.body.products.find((p: { name: string }) => p.name.startsWith('Old Stocked Cake'));
    assert.ok(stocked, 'still offered at the till');
    await tillSale(BRANCH_A, stocked.id, 'Old Stocked Cake', 'MB-OLD-2');
    const { rows } = await db.query<{ c: string }>(`select branch_product_code as c from order_items i join orders o on o.id = i.order_id where o.order_number = 'MB-OLD-2'`);
    assert.deepEqual(rows, [{ c: 'DHA-BRANCH-SP-0002' }]);
  });
});

describe('raising and correcting a Special Order', () => {
  test('it is saved under the branch, with a Product ID of that branch, and reaches Production', async () => {
    const before = await protectedRecords();
    const { id, orderNumber } = await raise('branch-a', [line('Name Cake', 1, 300, { description: 'Blue writing' }), line('Custom Decoration', 2, 500)]);
    assert.match(orderNumber, /^SO-\d{6}$/);
    const order = await orderFor('branch-a', id);
    assert.deepEqual([order.status, order.branchId, order.createdByName, order.totalAmount], ['pending', BRANCH_A, 'a@mb.test', 800]);
    assert.deepEqual(order.items.map((i: any) => [i.itemName, i.qty, i.amount, i.description]), [['Name Cake', 1, 300, 'Blue writing'], ['Custom Decoration', 2, 500, '']]); // eslint-disable-line @typescript-eslint/no-explicit-any
    const codes = order.items.map((i: { productCode: string }) => i.productCode);
    for (const c of codes) assert.match(c, /^DHA-BRANCH-SP-\d{4}$/);
    assert.equal(new Set(codes).size, 2);
    // Neither an Admin product nor a Production record is named in what the branch reads.
    for (const key of ['productId', 'stockMovementId', 'stockTransactionNo']) assert.ok(!(key in order.items[0]), key);

    assert.equal((await orderFor('production', id)).orderNumber, orderNumber);
    const { rows } = await db.query(`select title, target_role::text as target_role from notifications where related_id::text = $1`, [id]);
    assert.deepEqual(rows, [{ title: `SPECIAL ORDER ${orderNumber}`, target_role: 'production_user' }]);
    assert.deepEqual(await protectedRecords(), before);
    assert.deepEqual(await salesOf(id), []);
  });

  test('orders raised at the same moment never share a Product ID', async () => {
    await Promise.all(Array.from({ length: 6 }, (_, i) => raise(i % 2 ? 'branch-a' : 'branch-b', [line('Burst Cake', 1, 100)])));
    assert.equal(await num(`select count(*) - count(distinct product_code) as n from branch_special_products`), 0);
    assert.equal(await num(`select count(*) as n from branch_special_products where branch_seq > (select count(*) from branch_special_products b where b.branch_id = branch_special_products.branch_id)`), 0);
  });

  test('the branch corrects it until Production acts; kept rows keep their Product ID and photo', async () => {
    const photo = await stagePhoto('branch-a', 'production_order_special_item');
    const { id } = await raise('branch-a', [line('Draft Cake', 1, 100, { attachmentIds: [photo] }), line('Dropped Cake', 1, 50)]);
    const [kept] = (await orderFor('branch-a', id)).items;
    const body = { items: [{ itemId: kept.id, name: 'Final Cake', qty: 2, amount: 900, description: 'Two tier' }, { name: 'Added Cake', qty: 1, amount: 70 }], requiredDate: '2026-12-31' };

    assert.equal((await call('branch-b', 'PUT', `/api/special-orders/${id}`, body)).status, 403);
    assert.equal((await call('production', 'PUT', `/api/special-orders/${id}`, body)).status, 403);
    assert.equal((await call('branch-a', 'PUT', `/api/special-orders/${id}`, body)).status, 200);
    const order = await orderFor('branch-a', id);
    assert.deepEqual(order.items.map((i: any) => [i.itemName, i.qty, i.amount]), [['Final Cake', 2, 900], ['Added Cake', 1, 70]]); // eslint-disable-line @typescript-eslint/no-explicit-any
    assert.equal(order.items[0].productCode, kept.productCode);
    assert.equal(order.items[0].requestPhotos[0].id, photo);
    assert.equal(order.requiredDate, '2026-12-31');

    // Another order's row cannot be pulled in.
    const other = await raise('branch-a', [line('Other Cake', 1, 10)]);
    const foreign = (await orderFor('branch-a', other.id)).items[0].id;
    assert.equal((await call('branch-a', 'PUT', `/api/special-orders/${id}`, { items: [{ itemId: foreign, name: 'X', qty: 1, amount: 1 }] })).status, 400);

    await prepare(id);
    assert.equal((await call('branch-a', 'PUT', `/api/special-orders/${id}`, body)).status, 409);
  });

  test('server validation: name, quantity and amount are each required', async () => {
    const start = await num(`select count(*) as n from special_orders`);
    const post = (item: unknown) => call('branch-a', 'POST', '/api/special-orders', { items: [item] });
    assert.match(JSON.stringify((await post({ name: 'Cake', qty: 1 })).body), /Please enter the Special Order amount\./);
    assert.match(JSON.stringify((await post({ name: 'Cake', qty: 0, amount: 100 })).body), /Please enter quantity\./);
    for (const bad of [{ name: '   ', qty: 1, amount: 100 }, { name: 'Cake', qty: 1, amount: -1 }, { name: 'Cake', qty: 1.5, amount: 1 }, { name: 'Cake', qty: 1, amount: 1.005 }]) {
      assert.equal((await post(bad)).status, 400);
    }
    // The database refuses the same, for a caller that bypasses the route.
    for (const items of [[{ name: 'Cake', qty: 1 }], [{ name: 'Cake', qty: 0, amount: 5 }], [{ name: '', qty: 1, amount: 5 }], [{ name: 'Cake', qty: 1, amount: -5 }], []]) {
      const { data } = await rpc('create_special_order', { p_branch_id: BRANCH_A, p_branch_name: 'x', p_business_date: '2026-10-05', p_created_by: null, p_created_by_name: 'x', p_items: items });
      assert.equal((data as { status: string }).status, 'invalid');
    }
    assert.equal(await num(`select count(*) as n from special_orders`), start);
    assert.equal((await post(line('Free Replacement', 1, 0))).status, 201);
  });

  test('only a branch may raise one', async () => {
    for (const who of ['production', 'finance', 'admin']) {
      assert.equal((await call(who, 'POST', '/api/special-orders', { items: [line('Cake', 1, 100)] })).status, 403);
    }
    assert.equal((await call('nobody', 'POST', '/api/special-orders', { items: [line('Cake', 1, 100)] })).status, 401);
  });

  test('the same request re-sent under one Idempotency-Key raises ONE order', async () => {
    const key = { 'Idempotency-Key': 'op-0190a1b2-retry-test-0001' };
    const items = [line('Retry Cake', 3, 750)];
    const first = await call('branch-a', 'POST', '/api/special-orders', { items }, key);
    const again = await call('branch-a', 'POST', '/api/special-orders', { items }, key);
    assert.deepEqual([first.status, again.status], [201, 201]);
    assert.equal(again.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(again.body, first.body);
    assert.equal(await num(`select count(*) as n from special_order_items where item_name = 'Retry Cake'`), 1);
  });
});

describe('Production sends it to the branch to verify', () => {
  test('no stock moves, no sale appears, and the branch is told', async () => {
    const { id, orderNumber } = await raise('branch-a', [line('Prepared Cake', 5, 5000)]);
    const before = await protectedRecords();
    const itemId = (await orderFor('production', id)).items[0].id;
    assert.equal((await call('branch-a', 'PUT', `/api/special-orders/${id}/prepare`)).status, 403);
    assert.equal((await prepare(id, { items: [{ itemId, preparedQty: -1 }] })).status, 400);
    assert.equal((await prepare(id, { items: [{ itemId, preparedQty: 0 }] })).status, 400);
    assert.equal((await prepare(id, { items: [{ itemId, preparedQty: 4 }] })).status, 200);
    assert.equal((await prepare(id)).status, 409);

    const order = await orderFor('production', id);
    assert.deepEqual([order.status, order.preparedByName, order.items[0].qty, order.items[0].preparedQty, order.items[0].amount], ['awaiting_verification', 'prod@mb.test', 5, 4, 5000]);
    assert.deepEqual(await protectedRecords(), before);
    assert.deepEqual(await salesOf(id), []);
    const { rows } = await db.query<{ title: string }>(`select title from notifications where related_id::text = $1 and target_role::text = 'branch_manager'`, [id]);
    assert.deepEqual(rows.map((r) => r.title), [`Special Order ${orderNumber} — Please Verify`]);
  });
});

describe('the branch verifies: one sale, in its own sale record', () => {
  test('the sale carries every figure, and Admin items, Production Stock and branch stock are untouched', async () => {
    const { id, orderNumber } = await raise('branch-a', [line('Verified Cake', 3, 1000), line('Second Cake', 1, 450)]);
    const before = await protectedRecords();
    await prepare(id);
    const photo = await stagePhoto('branch-a', 'special_order_verification');
    const res = await call('branch-a', 'PUT', `/api/special-orders/${id}/verify`, { attachmentIds: [photo], paymentMethod: 'easypaisa' });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const [sale, ...more] = await salesOf(id);
    assert.equal(more.length, 0);
    assert.deepEqual([res.body.sale.orderNumber, res.body.sale.grandTotal], [sale!.order_number, 1450]);
    assert.match(sale!.order_number, /^MB-\d{6}$/);
    assert.deepEqual([sale!.branch_id, Number(sale!.subtotal), Number(sale!.grand_total), sale!.payment_method, sale!.status, sale!.created_by_name, sale!.notes, sale!.business_date],
      [BRANCH_A, 1450, 1450, 'easypaisa', 'delivered', 'a@mb.test', `Special Order ${orderNumber}`, businessDateStr()]);

    const order = await orderFor('branch-a', id);
    assert.deepEqual([order.status, order.verifiedByName, order.verificationPhotos[0].id], ['approved', 'a@mb.test', photo]);
    assert.deepEqual(order.sales.map((s: { orderNumber: string; paymentMethod: string }) => [s.orderNumber, s.paymentMethod]), [[sale!.order_number, 'easypaisa']]);

    // What the Sales page reads.
    const listed = (await call('branch-a', 'GET', '/api/orders')).body.orders.find((o: { id: string }) => o.id === sale!.id);
    assert.deepEqual(listed.specialOrder, { orderNumber, status: 'approved', verifiedByName: 'a@mb.test' });
    assert.deepEqual(listed.items.map((i: any) => [i.productId, i.branchProductCode, i.productName, Number(i.qty), Number(i.unitPrice), Number(i.lineTotal)]), [ // eslint-disable-line @typescript-eslint/no-explicit-any
      // The agreed amount is kept to the rupee even when it does not divide by the quantity.
      [null, order.items[0].productCode, 'Verified Cake', 3, 333.33, 1000],
      [null, order.items[1].productCode, 'Second Cake', 1, 450, 450],
    ]);

    assert.deepEqual(await protectedRecords(), before);
    // Not in Admin items, nor at anyone's till.
    for (const who of ['admin', 'branch-a']) {
      const { body } = await call(who, 'GET', '/api/products?includeSpecial=true&sellable=true&search=Verified%20Cake');
      assert.equal(body.products.length, 0);
    }
    // Production is not shown the branch's sale.
    assert.deepEqual((await orderFor('production', id)).sales, []);
  });

  test('verified again — re-sent, tapped twice, or all at once — it is still one sale', async () => {
    const { id } = await raise('branch-a', [line('Once Only Cake', 4, 2000)]);
    await prepare(id);
    const key = { 'Idempotency-Key': 'op-0190a1b2-verify-once-0001' };
    const body = { attachmentIds: [await stagePhoto('branch-a', 'special_order_verification')], paymentMethod: 'cash' };
    const burst = await Promise.all([1, 2, 3].map(() => verify('branch-a', id)));
    const first = await call('branch-a', 'PUT', `/api/special-orders/${id}/verify`, body, key);
    const replay = await call('branch-a', 'PUT', `/api/special-orders/${id}/verify`, body, key);
    assert.ok(burst.every((r) => r.res.status === 200) && first.status === 200 && replay.status === 200);
    assert.equal(first.body.alreadyVerified, true);
    assert.equal((await salesOf(id)).length, 1);
    // The database itself refuses a second one, and one at another branch.
    const copy = (branch: string) => db.query(`insert into orders (order_number, branch_id, subtotal, grand_total, payment_method, business_date, special_order_id)
      values ('MB-DUP', $1, 1, 1, 'cash', '2026-10-05', $2)`, [branch, id]);
    await assert.rejects(copy(BRANCH_A), /orders_special_order_key/);
    await assert.rejects(copy(BRANCH_B), /orders_special_order/);
  });

  test('fewer received is sold at its share of the agreed amount; more than prepared is refused', async () => {
    const { id } = await raise('branch-a', [line('Mismatch Cake', 10, 8000)]);
    const itemId = (await orderFor('production', id)).items[0].id;
    await prepare(id, { items: [{ itemId, preparedQty: 8 }] });
    const tooMany = await verify('branch-a', id, [{ itemId, receivedQty: 9 }]);
    assert.match(JSON.stringify(tooMany.res.body), /cannot be more than the 8 prepared/);
    assert.equal((await verify('branch-a', id, [{ itemId, receivedQty: -1 }])).res.status, 400);
    assert.deepEqual(await salesOf(id), []);
    assert.equal((await verify('branch-a', id, [{ itemId, receivedQty: 7 }])).res.status, 200);
    const item = (await orderFor('branch-a', id)).items[0];
    assert.deepEqual([item.qty, item.preparedQty, item.verifiedQty, item.amount], [10, 8, 7, 8000]);
    assert.equal(Number((await salesOf(id))[0]!.grand_total), 5600);
  });

  test('nothing received closes the order with no sale', async () => {
    const { id } = await raise('branch-a', [line('Never Came Cake', 1, 900)]);
    const itemId = (await orderFor('production', id)).items[0].id;
    await prepare(id);
    const { res } = await verify('branch-a', id, [{ itemId, receivedQty: 0 }]);
    assert.deepEqual([res.status, res.body.sale], [200, null]);
    assert.deepEqual(await salesOf(id), []);
  });

  test('GST is charged as it is at the till', async () => {
    const { id } = await raise('branch-a', [line('Taxed Cake', 1, 1000)]);
    await prepare(id);
    await stagePhoto('branch-a', 'special_order_verification').then((p) => db.query(`update attachments set entity_id = $1 where id = $2`, [id, p]));
    const { data } = await rpc('verify_special_order', { p_order_id: id, p_branch_id: BRANCH_A, p_by: null, p_by_name: 'x', p_payment_method: 'cash', p_tax_rate: 0.05 });
    assert.equal((data as { status: string }).status, 'ok');
    const [sale] = await salesOf(id);
    assert.deepEqual([Number(sale!.subtotal), Number(sale!.tax_amount), Number(sale!.grand_total)], [1000, 50, 1050]);
  });

  test('it needs Production to have sent it, a photo, a payment method and an open day', async () => {
    const { id } = await raise('branch-a', [line('Guarded Cake', 1, 100)]);
    const early = await verify('branch-a', id);
    assert.equal(early.res.status, 409);
    // …and a refused request does not consume the photo.
    assert.equal(await num(`select count(*) as n from attachments where id = $1 and entity_id is null`, [early.photo]), 1);
    await prepare(id);
    const put = (body: unknown) => call('branch-a', 'PUT', `/api/special-orders/${id}/verify`, body);
    assert.match(JSON.stringify((await put({ attachmentIds: [], paymentMethod: 'cash' })).body), /A photo is required/);
    assert.match(JSON.stringify((await put({ attachmentIds: [early.photo] })).body), /Choose the payment method/);
    assert.equal((await put({ attachmentIds: [early.photo], paymentMethod: 'staff' })).status, 400);
    const wrong = await stagePhoto('branch-a', 'production_order_special_item');
    assert.equal((await put({ attachmentIds: [wrong], paymentMethod: 'cash' })).status, 409);
    const direct = await rpc('verify_special_order', { p_order_id: id, p_branch_id: BRANCH_A, p_by: null, p_by_name: 'x', p_payment_method: 'cash' });
    assert.deepEqual(direct.data, { status: 'photo_required' });

    await db.query(`insert into business_day_closures (business_date, status, trigger) values ($1, 'success', (enum_range(null::closure_trigger))[1])`, [businessDateStr()]);
    const closed = await put({ attachmentIds: [early.photo], paymentMethod: 'cash' });
    await db.query(`delete from business_day_closures`);
    assert.equal(closed.status, 403);
    assert.deepEqual(await salesOf(id), []);
    assert.equal((await put({ attachmentIds: [early.photo], paymentMethod: 'cash' })).status, 200);
  });

  test('a sale correction in the Support Center keeps the Branch Product ID and moves no stock', async () => {
    const { id } = await raise('branch-a', [line('Corrected Cake', 2, 600)]);
    await prepare(id);
    await verify('branch-a', id);
    const before = await protectedRecords();
    const [sale] = await salesOf(id);
    const { data } = await rpc('edit_sale_items', { p_order_id: sale!.id, p_business_date: '2026-10-07', p_items: [{ productId: null, productName: 'Corrected Cake', unitPrice: 250, qty: 2, discount: 0 }] });
    assert.equal((data as { status: string }).status, 'ok');
    const { rows } = await db.query<{ c: string; t: string }>(`select branch_product_code as c, line_total as t from order_items where order_id = $1`, [sale!.id]);
    assert.equal(rows[0]!.c, (await orderFor('branch-a', id)).items[0].productCode);
    assert.equal(Number(rows[0]!.t), 500);
    assert.deepEqual(await protectedRecords(), before);
  });
});

describe('one branch cannot reach another', () => {
  test('separate records, separate numbering, and no way across', async () => {
    const a = await raise('branch-a', [line('Shared Name Cake', 1, 1000)]);
    const b = await raise('branch-b', [line('Shared Name Cake', 1, 2000)]);
    await prepare(a.id);
    await prepare(b.id);
    assert.equal(await orderFor('branch-b', a.id), undefined);
    assert.equal(await orderFor('branch-a', b.id), undefined);
    const forced = await call('branch-b', 'GET', `/api/special-orders?branchId=${BRANCH_A}`);
    assert.ok(forced.body.orders.every((o: { branchId: string }) => o.branchId === BRANCH_B));

    const crossed = await verify('branch-b', a.id);
    assert.equal(crossed.res.status, 403);
    assert.equal(await num(`select count(*) as n from attachments where id = $1 and entity_id is null`, [crossed.photo]), 1);
    const direct = await rpc('verify_special_order', { p_order_id: a.id, p_branch_id: BRANCH_B, p_by: null, p_by_name: 'x', p_payment_method: 'cash' });
    assert.deepEqual(direct.data, { status: 'forbidden' });
    // Nor may Production, Admin or Finance write a branch's sale.
    for (const who of ['production', 'admin', 'finance']) {
      const photo = await stagePhoto('branch-a', 'special_order_verification');
      assert.equal((await call(who, 'PUT', `/api/special-orders/${a.id}/verify`, { attachmentIds: [photo], paymentMethod: 'cash' })).status, 403);
    }
    assert.deepEqual(await salesOf(a.id), []);

    assert.equal((await verify('branch-a', a.id)).res.status, 200);
    assert.equal((await verify('branch-b', b.id)).res.status, 200);
    assert.deepEqual([(await salesOf(a.id))[0]!.branch_id, (await salesOf(b.id))[0]!.branch_id], [BRANCH_A, BRANCH_B]);
    const seenByB = (await call('branch-b', 'GET', '/api/orders')).body.orders as { branchId: string }[];
    assert.ok(seenByB.length > 0 && seenByB.every((o) => o.branchId === BRANCH_B));
    assert.match((await orderFor('branch-a', a.id)).items[0].productCode, /^DHA-BRANCH-SP-/);
    assert.match((await orderFor('branch-b', b.id)).items[0].productCode, /^GULSHAN-BRANCH-SP-/);
  });
});

describe('normal Demand is untouched', () => {
  test('a demand line still cannot be a Special Order', async () => {
    const parsed = CreateProductionOrderSchema.safeParse({ items: [{ productId: BRANCH_A, qty: 1, isSpecial: true }] });
    if (parsed.success) assert.ok(!('isSpecial' in parsed.data.items[0]!) || !(parsed.data.items[0] as { isSpecial?: boolean }).isSpecial);
    const { rows } = await db.query<{ id: string }>(`insert into production_orders (branch_id, business_date) values ($1, '2026-10-05') returning id`, [BRANCH_A]);
    await assert.rejects(
      db.query(`insert into production_order_items (production_order_id, product_name, qty, is_special, line_no) values ($1, 'Name Cake', 1, true, 1)`, [rows[0]!.id]),
      /Special Order is not a demand line/,
    );
  });
});
