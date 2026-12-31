'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseRegistration, parseTerms } = require('../dist/dealer-application-validation');
const { prepareDealerEdits } = require('../dist/dealer-application-edits');

const profile = {
  kurum_adi: 'Test Mağaza', vergi_numarasi: '1234567890', vergi_dairesi: 'Fatih',
  yetkili_adi: 'Test', yetkili_soyadi: 'Bayi', tckn: '10000000000',
  telefon: '5550000000', eposta: 'test@example.test', username: 'testbayi',
  city: 'İstanbul', district: 'Fatih', address: 'Test Sokak No 1'
};
const registration = { ...profile, password: 'TestPassword7!', passwordConfirm: 'TestPassword7!', whatsappOptIn: true };
const terms = { currency: 'TRY', bakiye: 0, acik_hesap_tutari: 0, limitsiz_acik_hesap: false, maksimum_taksit: 1 };

test('registration leaves delivery undecided and ignores values from older clients', () => {
  assert.equal(parseRegistration(registration).store.store_type, null);
  for (const store_type of ['KARGO', 'SERVIS', 'KENDI_ALAN', 'AMBAR', null, '', 'UNKNOWN', { value: 'KARGO' }]) {
    assert.equal(parseRegistration({ ...registration, store_type }).store.store_type, null);
  }
  assert.throws(() => parseRegistration({ ...registration, is_active: true }), { status: 400 });
});

test('approval requires an explicit valid delivery selection', () => {
  for (const edits of [undefined, null, {}, [], { store_type: undefined }, { store_type: null },
    { store_type: '' }, { store_type: 'UNKNOWN' }, { store_type: ['KARGO'] }]) {
    assert.throws(() => parseTerms({ ...terms, edits }), { status: 400 });
  }
  for (const store_type of ['KARGO', 'SERVIS', 'KENDI_ALAN', 'AMBAR']) {
    const approval = parseTerms({ ...terms, edits: { store_type } });
    const edited = prepareDealerEdits(approval.edits, { ...profile, store_type: '' });
    assert.equal(edited.store.store_type, store_type);
    assert.equal(edited.address.address, profile.address);
    assert.equal(edited.username, profile.username);
  }
});

test('older pending values cannot replace admin confirmation and admin corrections are preserved', () => {
  const current = { ...profile, store_type: 'SERVIS' };
  assert.throws(() => prepareDealerEdits({}, current), { status: 400 });
  const edits = { store_type: 'AMBAR', city: 'Ankara', kurum_adi: 'Yeni Mağaza' };
  const result = prepareDealerEdits(parseTerms({ ...terms, edits }).edits, current);
  assert.equal(result.store.store_type, 'AMBAR');
  assert.equal(result.store.kurum_adi, edits.kurum_adi);
  assert.equal(result.address.city, edits.city);
  assert.equal(current.store_type, 'SERVIS');
});
