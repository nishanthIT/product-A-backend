import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createCompanyStaff, getPrisma, resetDatabase, seedBase, startApp } from './helpers/harness.js';
import { COMPANY_PERMISSIONS, DEFAULT_COMPANY_STAFF_PERMISSIONS } from '../src/services/accessControl.js';

const permission = 'new_products.manage';
let db, app, seed, adminToken, ownerToken, editorToken, reviewerToken, shopEmployeeToken, reviewer;
let nextBarcode = 0;

async function submitProduct() {
  const response = await app.request('POST', '/products/quick-add', {
    token: ownerToken,
    body: { barcode: `59999000${String(++nextBarcode).padStart(5, '0')}`, title: 'Customer submission', retailSize: '500ML' },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.data.category, 'USER_SUBMITTED_PENDING');
  return response.body.data;
}

before(async () => {
  await resetDatabase();
  db = await getPrisma();
  seed = await seedBase(db);
  app = await startApp();
  adminToken = (await app.login(seed.admin.email, seed.password)).token;
  ownerToken = (await app.login(seed.a.owner.email, seed.password)).token;
  const editor = await createCompanyStaff(db, { email: 'catalog-editor@company.test', passwordHash: seed.passwordHash, permissions: [...DEFAULT_COMPANY_STAFF_PERMISSIONS] });
  reviewer = await createCompanyStaff(db, { email: 'new-product-reviewer@company.test', passwordHash: seed.passwordHash, permissions: [permission] });
  editorToken = (await app.login(editor.email, seed.password)).token;
  reviewerToken = (await app.login(reviewer.email, seed.password)).token;
  const employee = await app.request('POST', '/employees', { token: ownerToken, body: { name: 'Shop employee', email: 'shop-only@shop.test', password: seed.password } });
  assert.equal(employee.status, 201, JSON.stringify(employee.body));
  shopEmployeeToken = (await app.login('shop-only@shop.test', seed.password)).token;
  for (const token of [adminToken, ownerToken, editorToken, reviewerToken, shopEmployeeToken]) assert.ok(token);
});

after(async () => { await app?.close(); await db?.$disconnect(); });

test('Manage New Products is opt-in and included in admin/session permissions', async () => {
  assert.equal(COMPANY_PERMISSIONS.NEW_PRODUCTS_MANAGE, permission);
  assert.equal(DEFAULT_COMPANY_STAFF_PERMISSIONS.includes(permission), false);
  for (const token of [adminToken, reviewerToken]) {
    const me = await app.request('GET', '/auth/me', { token });
    assert.equal(me.status, 200);
    assert.ok(me.body.user.companyAccess.permissions.includes(permission));
  }
  const me = await app.request('GET', '/auth/me', { token: editorToken });
  assert.equal(me.body.user.companyAccess.permissions.includes(permission), false);
});

test('anonymous, customer, shop employee, and catalog editor cannot review or approve submissions', async () => {
  const product = await submitProduct();
  for (const token of [undefined, ownerToken, shopEmployeeToken, editorToken]) {
    const expected = token ? 403 : 401;
    assert.equal((await app.request('GET', '/products/pending-submissions', { token })).status, expected);
    assert.equal((await app.request('PUT', `/products/pending-submissions/${product.id}/approve`, { token, body: { title: 'Unauthorized change', category: 'Grocery' } })).status, expected);
  }
  const stored = await db.product.findUnique({ where: { id: product.id } });
  assert.equal(stored.title, product.title);
  assert.equal(stored.category, 'USER_SUBMITTED_PENDING');
});

test('permission alone allows existing review, category selection, edits and approval without catalog access', async () => {
  const product = await submitProduct();
  const queue = await app.request('GET', '/products/pending-submissions', { token: reviewerToken });
  assert.equal(queue.status, 200);
  assert.ok(queue.body.data.some(row => row.id === product.id));
  assert.equal((await app.request('GET', '/productFilters', { token: reviewerToken })).status, 200);
  assert.equal((await app.request('GET', '/filterProducts', { token: reviewerToken })).status, 403);
  assert.equal((await app.request('POST', '/addProduct', { token: reviewerToken, body: { title: 'Unrelated creation' } })).status, 403);
  const count = await db.product.count();
  const edits = { title: 'Reviewed customer product', retailSize: '750ML', caseSize: '6', packetSize: '1', rrp: '2.49', category: 'Grocery' };
  const approved = await app.request('PUT', `/products/pending-submissions/${product.id}/approve`, { token: reviewerToken, body: edits });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const stored = await db.product.findUnique({ where: { id: product.id } });
  for (const [field, value] of Object.entries(edits)) assert.equal(String(stored[field]), value);
  assert.equal(await db.product.count(), count, 'approval must update the existing product');
  const remaining = await app.request('GET', '/products/pending-submissions', { token: reviewerToken });
  assert.equal(remaining.body.data.some(row => row.id === product.id), false);
  assert.equal((await app.request('PUT', `/products/pending-submissions/${product.id}/approve`, { token: reviewerToken, body: {} })).status, 400);
});

test('admins retain review and approval access', async () => {
  const product = await submitProduct();
  assert.equal((await app.request('GET', '/products/pending-submissions', { token: adminToken })).status, 200);
  const approved = await app.request('PUT', `/products/pending-submissions/${product.id}/approve`, { token: adminToken, body: { title: 'Admin reviewed' } });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.data.category, 'Uncategorized');
});

test('other company editors cannot bypass pending approval through catalog, list-item, or supplier edits', async () => {
  const product = await submitProduct();
  for (const [method, url, body] of [
    ['PUT', `/editProduct/${product.id}`, { title: 'Bypass', category: 'Grocery' }],
    ['PATCH', '/admin/list-items', { itemId: product.id, title: 'Bypass', category: 'Grocery' }],
    ['PATCH', '/admin/list-items/case-barcode', { itemId: product.id, caseBarcode: '5999988888888' }],
    ['POST', '/addProductAtShopifExistAtProduct', { id: product.id, shopId: seed.wholesale.id, category: 'Grocery' }],
  ]) {
    const result = await app.request(method, url, { token: editorToken, body });
    assert.equal(result.status, 403, `${method} ${url}: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.code, 'COMPANY_PERMISSION_REQUIRED');
  }
  const stored = await db.product.findUnique({ where: { id: product.id } });
  assert.equal(stored.title, product.title);
  assert.equal(stored.category, 'USER_SUBMITTED_PENDING');
  assert.equal((await app.request('PUT', `/editProduct/${seed.product.id}`, { token: editorToken, body: { title: 'Ordinary catalog edit' } })).status, 200);
});

test('company catalog views cannot expose pending reviews while customer lookups still work', async () => {
  const product = await submitProduct();
  const catalog = await app.request('GET', '/filterProducts', { token: editorToken });
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.products.some(row => row.id === seed.product.id));
  assert.equal(catalog.body.products.some(row => row.category === 'USER_SUBMITTED_PENDING'), false);
  for (const url of [`/getProductById/${product.id}`, `/getProductByBarcode/${product.barcode}`, `/products/${product.id}`, `/products/barcode/${product.barcode}`]) {
    assert.equal((await app.request('GET', url, { token: editorToken })).status, 403, url);
    assert.equal((await app.request('GET', url, { token: adminToken })).status, 200, url);
  }
  assert.equal((await app.request('GET', `/products/${product.id}`, { token: ownerToken })).status, 200);
});

test('admin can grant and revoke the permission per staff member using existing settings and tokens', async () => {
  const created = await app.request('POST', '/addEmployee', { token: adminToken, body: { name: 'Toggle reviewer', email: 'toggle-reviewer@company.test', phoneNo: '1234567890', password: seed.password, permissions: [] } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const employee = await db.empolyee.findUnique({ where: { email: 'toggle-reviewer@company.test' } });
  const token = (await app.login(employee.email, seed.password)).token;
  const product = await submitProduct();
  for (const enabled of [true, false]) {
    const changed = await app.request('PUT', `/updateEmployee/${employee.id}`, { token: adminToken, body: { permissions: enabled ? [permission] : [] } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await app.request('GET', '/products/pending-submissions', { token })).status, enabled ? 200 : 403);
    const me = await app.request('GET', '/auth/me', { token });
    assert.equal(me.body.user.companyAccess.permissions.includes(permission), enabled);
  }
  assert.equal((await app.request('PUT', `/products/pending-submissions/${product.id}/approve`, { token, body: { category: 'Grocery' } })).status, 403);
  assert.equal((await app.request('GET', '/products/pending-submissions', { token: reviewerToken })).status, 200);
  assert.equal((await db.product.findUnique({ where: { id: product.id } })).category, 'USER_SUBMITTED_PENDING');
});
