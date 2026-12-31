'use strict';

// Run after prisma db push (without seeds) and npm run api:build.
// Each run uses a fresh local database. No fixture cleanup or schema changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');

function testDatabase() {
  const message = 'Set DEALER_TEST_DATABASE_URL to an empty local PostgreSQL database named pasha_test...';
  let url;
  try {
    url = new URL(process.env.DEALER_TEST_DATABASE_URL);
  } catch {
    throw new Error(message);
  }
  // Reject connection overrides (including a second host in the query string).
  if (!['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !/^\/pasha_test[a-zA-Z0-9_]*$/.test(url.pathname) ||
      !['', '?schema=public'].includes(url.search) || url.hash) {
    throw new Error(message);
  }
  return url;
}

const database = testDatabase();
process.env.DATABASE_URL = database.href;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.LOGIN_RESTRICTION_ENABLED = 'false';

const express = require('express');
const bcrypt = require('bcrypt');
const db = require('../dist/utils/prisma').default;
const { authService } = require('../dist/auth/auth-service');
const publicRoutes = require('../dist/routes/dealerApplicationRoutes').default;
const reviewRoutes = require('../dist/admin/dealer-application-routes').default;
const storeRoutes = require('../dist/admin/store-routes').default;
const { guardApplicationUser } = require('../dist/admin/application-guard');
const { OrderService } = require('../dist/order-service');
const { commonStockService } = require('../dist/services/common-stock-service');

const apply = '/api/dealer-applications';
const reviews = '/api/admin/dealer-applications';
const terms = {
  currency: 'TRY', bakiye: 0, acik_hesap_tutari: 0,
  limitsiz_acik_hesap: false, maksimum_taksit: 3, edits: { store_type: 'KARGO' }
};

function applicant(n) {
  const password = 'Test7!' + randomBytes(8).toString('hex');
  return {
    kurum_adi: `Test Bayi ${n}`, vergi_numarasi: `123456789${n}`, vergi_dairesi: 'Fatih',
    yetkili_adi: 'Deneme', yetkili_soyadi: 'Bayi', tckn: `1000000000${n}`,
    telefon: `555000000${n}`, eposta: `bayi${n}@example.com`,
    city: 'İstanbul', district: 'Fatih', address: `Örnek Mahallesi Test Sokak No ${n}`,
    username: `testbayi${n}`, password, passwordConfirm: password, whatsappOptIn: true
  };
}

async function session(role) {
  const username = 'test' + role;
  const password = randomBytes(16).toString('hex');
  await db.user.create({ data: {
    username, name: 'Test', surname: role, email: username + '@example.com',
    password: await bcrypt.hash(password, 4), userType: { create: { name: role } }
  } });
  return authService.login({ username, password });
}

async function records(username) {
  const user = await db.user.findUniqueOrThrow({
    where: { username }, include: { userType: true, Store: { include: { addresses: true, StorePriceList: true } } }
  });
  const application = await db.dealerApplication.findFirstOrThrow({ where: { userId: user.userId } });
  assert.equal(application.storeId, user.store_id);
  return { user, store: user.Store, application };
}

test('B2B dealer applications', async t => {
  t.after(() => db.$disconnect());
  const [connection] = await db.$queryRaw`SELECT current_database()::text AS name`;
  assert.equal(connection.name, database.pathname.slice(1));
  for (const model of ['userType', 'user', 'store', 'priceList', 'dealerApplication']) {
    assert.equal(await db[model].count(), 0, 'Use a fresh, unseeded test database');
  }
  const admin = await session('admin');
  const viewer = await session('viewer');
  const app = express();
  app.use(express.json());
  app.use(apply, publicRoutes);
  app.use(reviews, reviewRoutes);
  app.use('/api/admin', require('../dist/admin/admin-routes').default);
  app.use('/api/stores', storeRoutes);
  app.use('/api/products', require('../dist/routes/productRoutes').default);
  app.use('/api/price-lists', require('../dist/routes/priceListRoutes').default);
  app.use('/api/cart', require('../dist/routes/cartRoutes').default);
  app.use('/api/orders', require('../dist/routes/orderRoutes').default);
  app.use('/api/profile', require('../dist/routes/userProfileRoutes').default);
  app.post('/test/guard/:userId', guardApplicationUser, (_req, res) => res.json({ success: true }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeIdleConnections?.();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(path, expected, body, token, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(origin + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: 'error'
    });
    const text = await response.text();
    // Do not echo response bodies containing sensitive fields in test diagnostics.
    assert.ok(!/"(?:\w*password\w*|token|accessToken|refreshToken)"\s*:|\$2[aby]\$\d+\$/i.test(text), 'Credential in response');
    if (method === 'PUT') {
      for (const value of [body.currentPassword, body.newPassword]) {
        if (typeof value === 'string' && value.length >= 6) assert.ok(!text.includes(value), 'Password in response');
      }
    }
    if (path === apply) {
      assert.ok(!/"(?:(?:application|user|store)?_?id|bakiye|acik_hesap_tutari|limitsiz_acik_hesap|maksimum_taksit)"\s*:/i.test(text),
        'Public response exposes internal IDs or account terms');
      assert.ok(!text.includes(body.password), 'Plaintext password in response');
    }
    if (expected !== undefined) assert.equal(response.status, expected, path);
    const json = JSON.parse(text);
    assert.equal(json.success, response.ok, path);
    return { status: response.status, data: json.data, message: json.message };
  }
  const review = (path, expected, body) => request(reviews + path, expected, body, admin.token);
  const passwordPair = (newPassword = randomBytes(16).toString('hex')) => ({ newPassword, confirmPassword: newPassword });
  const reset = (userId, expected, body, token) =>
    request('/api/admin/users/' + userId + '/password', expected, body, token, 'PUT');

  await t.test('invalid applications leave no partial accounts', async () => {
    const input = applicant(1);
    for (const invalid of [
      { tckn: '' }, { vergi_numarasi: '' }, { passwordConfirm: 'mismatch' },
      { bakiye: 5000 }, { limitsiz_acik_hesap: true }, { userType: 'admin' }, { isActive: true },
      { canSeePrice: true }
    ]) {
      await request(apply, 400, { ...input, ...invalid });
    }
    assert.equal(await db.user.count(), 2);
    assert.equal(await db.store.count(), 0);
  });

  await t.test('registration requires explicit WhatsApp consent before creating any records', async () => {
    const input = applicant(1);
    // JSON.stringify omits undefined, matching a client that does not send the field.
    for (const whatsappOptIn of [undefined, false, null, 'true', 1, [true]]) {
      const rejected = await request(apply, 400, { ...input, whatsappOptIn });
      assert.match(rejected.message, /WhatsApp/);
    }
    assert.equal(await db.user.count(), 2);
    assert.equal(await db.store.count(), 0);
    assert.equal(await db.storeAddress.count(), 0);
    assert.equal(await db.dealerApplication.count(), 0);
  });

  const first = applicant(1);
  await request(apply, 201, first);
  const pending = await records(first.username);
  const id = pending.application.id;
  await t.test('submission stores one inactive viewer, store and default address', async () => {
    const { user, store, application } = pending;
    assert.equal(application.status, 'PENDING');
    assert.equal(application.whatsappOptIn, true);
    assert.equal(application.whatsappPhone, '0' + first.telefon);
    assert.equal(application.whatsappPhone, store.telefon);
    assert.equal(application.reviewedAt, null);
    assert.equal(application.reviewedBy, null);
    assert.equal(user.isActive, false);
    assert.equal(user.userType.name, 'viewer');
    assert.ok(await bcrypt.compare(first.password, user.password));
    assert.equal(store.is_active, false);
    assert.equal(store.store_type, null, 'delivery remains undecided until admin approval');
    assert.equal(store.limitsiz_acik_hesap, false);
    assert.equal(Number(store.bakiye), 0);
    assert.equal(Number(store.acik_hesap_tutari), 0);
    assert.equal(store.StorePriceList.length, 0);
    assert.equal(store.addresses.length, 1);
    assert.equal(store.addresses[0].is_default, true);
    assert.equal(store.addresses[0].address, first.address);
    await assert.rejects(authService.login(first));
  });

  await t.test('only admins can list, inspect and review pending applications', async () => {
    for (const [token, status] of [[undefined, 401], [viewer.token, 403]]) {
      await request(reviews, status, undefined, token);
      await request(`${reviews}/${id}`, status, undefined, token);
      await request(`${reviews}/${id}/approve`, status, terms, token);
      await request(`${reviews}/${id}/reject`, status, {}, token);
    }
    const { data: list } = await review('?status=PENDING&page=1', 200);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].id, id);
    assert.equal(list.items[0].username, first.username);
    const { data: detail } = await review('/' + id, 200);
    assert.equal(detail.id, id);
    assert.equal(detail.username, first.username);
    assert.equal(detail.store_type, null);
    for (const value of [first.tckn, first.vergi_numarasi, first.password]) {
      assert.ok(!JSON.stringify([list, detail]).includes(value), 'Unmasked personal data or credentials');
    }
    const editor = await session('editor');
    await request(reviews, 403, undefined, editor.token);
    await request(reviews + '/' + id + '/approve', 403, terms, editor.token);
    await reset(viewer.user.userId, 403, passwordPair(), editor.token);
    await request('/api/admin/users/' + viewer.user.userId, 400, { password: randomBytes(16).toString('hex') }, editor.token, 'PUT');
    await db.user.delete({ where: { userId: editor.user.userId } });
    await db.user.update({ where: { userId: admin.user.userId }, data: { isActive: false } });
    await request(reviews, 403, undefined, admin.token);
    await reset(viewer.user.userId, 403, passwordPair(), admin.token);
    await db.user.update({ where: { userId: admin.user.userId }, data: { isActive: true } });
  });

  await t.test('ordinary store and user administration cannot bypass review', async () => {
    const stores = await request('/api/stores', 200, undefined, admin.token);
    assert.deepEqual(stores.data, []);
    await request('/test/guard/' + pending.user.userId, 409, {});
    await reset(pending.user.userId, 409, passwordPair(), admin.token);
    await request('/test/guard/' + viewer.user.userId, 409, { storeId: pending.store.store_id });
    const update = await fetch(origin + '/api/stores/' + pending.store.store_id, {
      method: 'PUT', headers: { Authorization: 'Bearer ' + admin.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: true })
    });
    assert.equal(update.status, 404);
  });

  await t.test('duplicates and failed approvals preserve the original pending record', async () => {
    await request(apply, 409, first);
    await request(apply, 409, { ...applicant(3), username: first.username.toUpperCase() });
    await request(apply, 409, { ...applicant(3), eposta: first.eposta.toUpperCase() });
    for (const edits of [undefined, {}, { store_type: null }, { store_type: '' }, { store_type: 'UNKNOWN' }]) {
      await review(`/${id}/approve`, 400, { ...terms, edits });
    }
    await review(`/${id}/approve`, 400, { ...terms, acik_hesap_tutari: -1 });
    await review(`/${id}/approve`, 400, { ...terms, maksimum_taksit: 0 });
    await review(`/${id}/approve`, 400, { ...terms, maksimum_taksit: 1.5 });
    await review(`/${id}/approve`, 400, { ...terms, bakiye: 0.001 });
    await review(`/${id}/approve`, 400, { ...terms, limitsiz_acik_hesap: 'false' });
    for (const canSeePrice of [null, 'false', 0, [true]]) {
      await review(`/${id}/approve`, 400, { ...terms, canSeePrice });
    }
    await review(`/${id}/approve`, 409, { ...terms, canSeePrice: false });
    const { application, store, user } = await records(first.username);
    assert.equal(application.status, 'PENDING');
    assert.equal(application.reviewedAt, null);
    assert.equal(store.is_active, false);
    assert.equal(store.store_type, null);
    assert.equal(user.isActive, false);
    assert.equal(user.canSeePrice, pending.user.canSeePrice);
    assert.equal(await db.store.count(), 1);
    assert.equal(await db.dealerApplication.count(), 1);
  });

  const priceList = await db.priceList.create({ data: {
    name: 'Test TRY', currency: 'TRY', is_default: true, is_active: true
  } });
  await t.test('existing store email, changed address and wrong price-list currency block approval', async () => {
    const legacy = await db.store.create({ data: { kurum_adi: 'Eski mağaza', eposta: first.eposta.toUpperCase() } });
    await review(`/${id}/approve`, 409, terms);
    await db.store.delete({ where: { store_id: legacy.store_id } });
    await review(`/${id}/approve`, 409, { ...terms, currency: 'USD' });
    const where = { id: pending.store.addresses[0].id };
    await db.storeAddress.update({ where, data: { is_active: false } });
    await review(`/${id}/approve`, 409, terms);
    await db.storeAddress.update({ where, data: { is_active: true } });
    assert.equal((await records(first.username)).application.status, 'PENDING');
  });
  await t.test('concurrent approvals activate the same account exactly once, including a zero limit', async () => {
    const approve = () => review(`/${id}/approve`, undefined, terms);
    const attempts = await Promise.all([approve(), approve()]);
    assert.deepEqual(attempts.map(x => x.status).sort(), [200, 409]);
    assert.equal(attempts.find(x => x.status === 200).data.canSeePrice, true);
    await review(`/${id}/reject`, 409, {});
    const { application, user, store } = await records(first.username);
    assert.equal(application.status, 'APPROVED');
    assert.equal(application.reviewedBy, admin.user.userId);
    assert.ok(application.reviewedAt instanceof Date);
    assert.equal(store.store_id, pending.store.store_id);
    assert.equal(user.userId, pending.user.userId);
    assert.equal(user.canSeePrice, true, 'older clients retain the previous default');
    assert.ok(store.is_active && user.isActive);
    assert.deepEqual(store.StorePriceList.map(x => x.price_list_id), [priceList.price_list_id]);
    assert.equal(store.limitsiz_acik_hesap, false);
    assert.equal(store.acik_hesap_tutari.toNumber(), 0);
    assert.equal(store.bakiye.toNumber(), 0);
    assert.equal(store.maksimum_taksit, terms.maksimum_taksit);
    assert.equal(store.store_type, terms.edits.store_type);
    assert.equal((await authService.login(first)).user.store.store_id, store.store_id);
    assert.equal(await db.muhasebeHareketleri.count(), 0);
    assert.equal((await request('/api/stores', 200, undefined, admin.token)).data.length, 1);
    await request('/test/guard/' + user.userId, 200, { store_id: store.store_id });
    assert.equal((await review('/' + id, 200)).data.whatsappOptIn, true);
    const changed = '05550000099';
    await db.store.update({ where: { store_id: store.store_id }, data: { telefon: changed } });
    await db.user.update({ where: { userId: user.userId }, data: { phoneNumber: changed } });
    assert.equal((await review('/' + id, 200)).data.whatsappOptIn, false);
  });

  await t.test('concurrent duplicate submissions create one record and rejection keeps both entities inactive', async () => {
    const second = applicant(2);
    const submit = () => request(apply, undefined, second);
    const attempts = await Promise.all([submit(), submit()]);
    assert.deepEqual(attempts.map(x => x.status).sort(), [201, 409]);
    const { application } = await records(second.username);
    assert.equal(application.whatsappOptIn, true);
    await review(`/${application.id}/reject`, 200, {});
    await review(`/${application.id}/reject`, 409, {});
    await review(`/${application.id}/approve`, 409, terms);
    const rejected = await records(second.username);
    assert.equal(rejected.application.status, 'REJECTED');
    assert.equal(rejected.application.reviewedBy, admin.user.userId);
    assert.equal(rejected.user.isActive, false);
    await reset(rejected.user.userId, 409, passwordPair(), admin.token);
    assert.equal(rejected.store.is_active, false);
    assert.equal(rejected.store.StorePriceList.length, 0);
    await assert.rejects(authService.login(second));
    assert.equal((await review('?status=PENDING&page=1', 200)).data.total, 0);
    assert.equal(await db.dealerApplication.count(), 2);
    assert.equal(await db.store.count(), 2);
    assert.equal(await db.user.count(), 4);
  });

  const third = { ...applicant(3), vergi_numarasi: first.vergi_numarasi, tckn: first.tckn, store_type: 'SERVIS' };
  await t.test('shared VKN and TCKN allow independent stores and approval terms survive a repeat attempt', async () => {
    await request(apply, 201, third);
    const { application, store: separate } = await records(third.username);
    assert.notEqual(separate.store_id, (await records(first.username)).store.store_id);
    assert.equal(separate.is_active, false);
    assert.equal(separate.store_type, null, 'a legacy registration field cannot choose delivery');
    assert.equal(separate.tckn, first.tckn);
    assert.equal(separate.vergi_numarasi, first.vergi_numarasi);
    const approve = `/${application.id}/approve`;
    const approved = await review(approve, 200, {
      ...terms, bakiye: -125.25, acik_hesap_tutari: 500, canSeePrice: false, edits: { store_type: 'KENDI_ALAN' }
    });
    assert.equal(approved.data.canSeePrice, false);
    await review(approve, 409, { ...terms, canSeePrice: true });
    assert.equal((await review('/' + application.id, 200)).data.canSeePrice, false);
    const { store } = await records(third.username);
    assert.equal(store.bakiye.toNumber(), -125.25);
    assert.equal(store.acik_hesap_tutari.toNumber(), 500);
    assert.equal(store.store_type, 'KENDI_ALAN');
    const { user } = await authService.login(third);
    assert.equal(user.canSeePrice, false);
    assert.equal(user.store.toplam_kullanilabilir, 374.75);
  });

  await t.test('new dealer checkout uses approved terms and the registration address', async () => {
    const rollback = new Error('Roll back test order');
    const credit = await records(applicant(3).username);
    await assert.rejects(db.$transaction(async tx => {
      const collection = await tx.collection.create({ data: { name: 'Deneme', code: 'DEALER-TEST' } });
      const rule = await tx.productrules.create({ data: {
        name: 'Deneme', can_have_fringe: false,
        productsizeoptions: { create: { width: 100, height: 0, is_optional_height: true } }
      } });
      const product = await tx.product.create({ data: {
        name: 'Deneme', description: 'Deneme', collectionId: collection.collectionId, rule_id: rule.id
      } });
      await commonStockService.ensureProductStock(product.productId, tx);
      await tx.priceListDetail.create({ data: {
        price_list_id: priceList.price_list_id, collection_id: collection.collectionId, price_per_square_meter: 10
      } });
      const service = new OrderService(tx, true);
      async function checkout(user_id) {
        const cart = await tx.carts.create({ data: { user_id, cart_items: { create: {
          product_id: product.productId, width: 100, height: 200, area_m2: 2, quantity: 2,
          unit_price: 10, total_price: 40
        } } } });
        return service.createOrderFromCart({ user_id, cart_id: cart.id });
      }
      const prepaid = await checkout(pending.user.userId);
      assert.equal(prepaid.success, false);
      assert.equal(prepaid.requiresPayment, true);
      assert.equal(prepaid.minimumPayment, 40);
      const order = await checkout(credit.user.userId);
      assert.equal(order.success, true, order.message);
      assert.equal(order.order.address_id, credit.store.addresses[0].id);
      assert.equal('password' in order.order.user, false);
      assert.equal(Number(order.order.total_price), 40);
      const debited = await tx.store.findUnique({ where: { store_id: credit.store.store_id } });
      assert.equal(Number(debited.bakiye), -165.25);
      throw rollback;
    }, { timeout: 20000 }), error => error === rollback);
    assert.equal(await db.order.count(), 0);
    assert.equal(await db.muhasebeHareketleri.count(), 0);
  });

  await t.test('unlimited approval clears the numeric limit and preserves a legacy opt-out', async () => {
    const input = applicant(4);
    await request(apply, 201, input);
    const { application } = await records(input.username);
    // Reproduce a pending application from before the consent requirement.
    await db.dealerApplication.update({
      where: { id: application.id }, data: { whatsappOptIn: false, whatsappPhone: null }
    });
    assert.equal((await review('/' + application.id, 200)).data.whatsappOptIn, false);
    const result = await review('/' + application.id + '/approve', 200, {
      ...terms, limitsiz_acik_hesap: true, acik_hesap_tutari: 999, canSeePrice: true
    });
    assert.equal(result.data.whatsappOptIn, false);
    assert.equal(result.data.canSeePrice, true);
    const { store, application: approved } = await records(input.username);
    assert.equal(approved.whatsappOptIn, false);
    assert.equal(approved.whatsappPhone, null);
    assert.equal(store.limitsiz_acik_hesap, true);
    assert.equal(Number(store.acik_hesap_tutari), 0);
  });

  await t.test('price visibility applies to catalog, cart, price lists and order items without changing pricing', async () => {
    const visible = await authService.login(first);
    const hidden = await authService.login(third);
    const collection = await db.collection.create({ data: { name: 'Fiyat', code: 'PRICE-TEST' } });
    const rule = await db.productrules.create({ data: {
      name: 'Fiyat', can_have_fringe: false,
      productsizeoptions: { create: { width: 100, height: 0, is_optional_height: true } },
      productrulecuttypes: { create: { cuttypes: { create: { name: 'standart' } } } }
    } });
    const { productId } = await db.product.create({ data: {
      name: 'Fiyat', description: 'Deneme', collectionId: collection.collectionId, rule_id: rule.id
    } });
    await commonStockService.ensureProductStock(productId, db);
    await db.priceListDetail.create({ data: {
      price_list_id: priceList.price_list_id, collection_id: collection.collectionId, price_per_square_meter: 10
    } });
    const get = async (path, token = hidden.token) => (await request(path, 200, undefined, token)).data;
    const detail = '/api/products/' + productId;
    for (const path of ['/api/products', '/api/products/all', detail]) {
      const result = await get(path);
      const product = Array.isArray(result) ? result.find(x => x.productId === productId) : result;
      assert.equal(product.productId, productId);
      assert.equal(product.pricing, undefined);
      assert.equal(product.purchasePricing, undefined);
    }
    assert.equal(Number((await get(detail, visible.token)).pricing.price), 10);
    for (const suffix of [priceList.price_list_id, 'my-store/price-list', 'store-assignments/' + hidden.user.store.store_id]) {
      await request('/api/price-lists/' + suffix, 403, undefined, hidden.token);
    }

    const assertHidden = item => {
      assert.equal(item.unit_price, undefined);
      assert.equal(item.total_price, undefined);
      assert.equal(item.product?.pricing, undefined);
    };
    const { data: item } = await request('/api/cart/add', 201, {
      productId, quantity: 2, width: 100, height: 200, hasFringe: false, cutType: 'standart'
    }, hidden.token);
    assertHidden(item);
    const cart = await get('/api/cart');
    assert.equal(cart.totalPrice, undefined);
    assert.equal(cart.items[0].quantity, 2);
    assert.equal(cart.items[0].product.productId, productId);
    assertHidden(cart.items[0]);
    assert.equal((await get('/api/orders/check-limits')).cartTotal, undefined);
    const stored = await db.cart_items.findUniqueOrThrow({ where: { id: item.id } });
    assert.equal(Number(stored.unit_price), 10);
    assert.equal(Number(stored.total_price), 40);

    const order = await db.order.create({ data: {
      user_id: hidden.user.userId, total_price: 40,
      items: { create: { product_id: productId, quantity: 2, unit_price: 10, total_price: 40 } }
    } });
    const path = '/api/orders/' + order.id;
    assertHidden((await get(path)).items[0]);
    assertHidden((await get('/api/orders/my-orders')).orders[0].items[0]);
    const line = (await get('/api/profile/accounting')).siparisler[0].urunler[0];
    assert.equal(line.birimFiyat, undefined);
    assert.equal(line.toplamFiyat, undefined);
    await request(path + '/receipt', 403, undefined, hidden.token);

    // Changing permission should take effect even with the same token and a cached price list.
    const where = { userId: hidden.user.userId };
    await db.user.update({ where, data: { canSeePrice: true } });
    try {
      assert.equal(Number((await get('/api/products'))[0].pricing.price), 10);
      assert.equal(Number((await get('/api/cart')).totalPrice), 40);
      assert.equal(Number((await get(path)).items[0].unit_price), 10);
    } finally {
      await db.user.update({ where, data: { canSeePrice: false } });
    }
    assert.equal((await get('/api/products'))[0].pricing, undefined);
  });

  await t.test('admin corrections are validated and applied to the same pending store and user atomically', async () => {
    const input = applicant(5);
    await require('../dist/dealer-application-service').submitApplication(input);
    const pending = await records(input.username);
    const approve = '/' + pending.application.id + '/approve';
    for (const edits of [null, [], { password: 'test' }, { whatsappOptIn: true }, { canSeePrice: false },
      { store_id: pending.store.store_id }, { tckn: '********005' }, { address: '' }, { telefon: '123' }]) {
      await review(approve, 400, { ...terms, edits: edits && !Array.isArray(edits) ? { ...terms.edits, ...edits } : edits });
    }
    for (const field of ['username', 'eposta']) {
      await review(approve, 409, { ...terms, edits: { ...terms.edits, city: 'Ankara', [field]: first[field].toUpperCase() } });
    }
    assert.deepEqual(await records(input.username), pending);
    const edits = {
      kurum_adi: 'Düzeltilen Mağaza', vergi_numarasi: '0923456700', vergi_dairesi: 'Çankaya',
      tckn: '10000000111', yetkili_adi: 'Ada', yetkili_soyadi: 'Örnek', eposta: 'Ada@Example.test',
      telefon: '+90 555 000 55 55', username: 'guncel_bayi', store_type: 'SERVIS',
      city: 'Ankara', district: 'Çankaya', address: 'Test Sokak No 3'
    };
    const { data } = await review(approve, 200, { ...terms, edits, canSeePrice: false });
    assert.equal(data.username, edits.username);
    assert.equal(data.whatsappOptIn, false);
    assert.equal(data.tckn, '********111');
    assert.equal(data.vergi_numarasi, '*******700');
    const { user, store, application } = await records(edits.username);
    assert.equal(user.userId, pending.user.userId);
    assert.equal(user.password, pending.user.password);
    assert.equal(user.name, edits.yetkili_adi);
    assert.equal(user.surname, edits.yetkili_soyadi);
    assert.equal(user.phoneNumber, '05550005555');
    assert.equal(user.email, 'ada@example.test');
    assert.equal(user.canSeePrice, false);
    assert.equal(store.store_id, pending.store.store_id);
    assert.equal(store.eposta, user.email);
    assert.equal(store.telefon, user.phoneNumber);
    assert.equal(store.adres, edits.address);
    for (const key of ['kurum_adi','vergi_numarasi','vergi_dairesi','tckn','yetkili_adi','yetkili_soyadi','store_type']) {
      assert.equal(store[key], edits[key]);
    }
    assert.equal(store.addresses.length, 1);
    assert.equal(store.addresses[0].id, pending.store.addresses[0].id);
    for (const key of ['city','district','address']) assert.equal(store.addresses[0][key], edits[key]);
    assert.equal(application.whatsappPhone, null);
    assert.equal(application.whatsappOptIn, false);
    assert.equal(application.status, 'APPROVED');
    assert.equal((await authService.login({ username: edits.username, password: input.password })).user.userId, user.userId);
    await review(approve, 409, { ...terms, edits: { ...terms.edits, username: 'yeniden' } });
  });

  const invalidPairs = [passwordPair('short'), passwordPair('      '), passwordPair('ş'.repeat(37)),
    { ...passwordPair(), confirmPassword: 'different' }, { newPassword: 123456, confirmPassword: 123456 }];
  const issueReset = userId => db.passwordResetToken.create({
    data: { userId, token: randomBytes(24).toString('hex'), expiresAt: new Date(Date.now() + 3600000) },
    select: { id: true }
  });
  const resetUsed = async where => (await db.passwordResetToken.findUniqueOrThrow({ where })).isUsed;
  const passwordHash = async userId => (await db.user.findUniqueOrThrow({
    where: { userId }, select: { password: true }
  })).password;

  await t.test('a viewer can change only their own password after confirming the current password', async () => {
    const buyer = await authService.login(first);
    const existing = await issueReset(buyer.user.userId);
    const before = await passwordHash(buyer.user.userId);
    const other = await passwordHash(admin.user.userId);
    const change = (expected, fields) => request('/api/profile/change-password', expected,
      { currentPassword: first.password, ...fields }, buyer.token, 'PUT');
    for (const invalid of invalidPairs) await change(400, invalid);
    await change(400, { ...passwordPair(), currentPassword: 'wrong-password' });
    await change(400, { ...passwordPair(), userId: admin.user.userId });
    assert.ok(await passwordHash(buyer.user.userId) === before);
    const next = passwordPair('ş'.repeat(36)); // 72 UTF-8 bytes exactly.
    assert.equal(await resetUsed(existing), false);
    await change(200, next);
    assert.equal(await resetUsed(existing), true);
    assert.ok(await passwordHash(admin.user.userId) === other);
    await assert.rejects(authService.login(first));
    const signedIn = await authService.login({ username: first.username, password: next.newPassword });
    assert.equal(signedIn.user.userId, buyer.user.userId);
  });

  await t.test('only admins can reset a managed non-admin password and only via the dedicated endpoint', async () => {
    const target = (await records(third.username)).user;
    const existing = await issueReset(target.userId);
    const other = await passwordHash(admin.user.userId);
    const next = passwordPair();
    await reset(target.userId, 401, next);
    await reset(target.userId, 403, next, viewer.token);
    await reset(admin.user.userId, 403, next, admin.token);
    const secondAdmin = await db.user.create({ data: {
      username: 'otheradmin', email: 'otheradmin@example.test', name: 'Other', surname: 'Admin',
      password: await bcrypt.hash(randomBytes(16).toString('hex'), 4), userType: { connect: { name: 'admin' } }
    } });
    await reset(secondAdmin.userId, 403, next, admin.token);
    for (const invalid of [...invalidPairs, { ...next, userId: admin.user.userId }]) {
      await reset(target.userId, 400, invalid, admin.token);
    }
    await request('/api/admin/users/' + target.userId, 400, { password: next.newPassword }, admin.token, 'PUT');
    assert.ok(await passwordHash(target.userId) === target.password);
    assert.equal(await resetUsed(existing), false);
    await reset(target.userId, 200, next, admin.token);
    assert.equal(await resetUsed(existing), true);
    assert.ok(await passwordHash(admin.user.userId) === other);
    assert.ok(await passwordHash(secondAdmin.userId) === secondAdmin.password);
    assert.ok(await bcrypt.compare(next.newPassword, await passwordHash(target.userId)));
    await assert.rejects(authService.login(third));
    const signedIn = await authService.login({ username: third.username, password: next.newPassword });
    assert.equal(signedIn.user.userId, target.userId);
    assert.equal(signedIn.user.store.store_id, target.store_id);
    assert.equal(signedIn.user.canSeePrice, false);
  });
});
