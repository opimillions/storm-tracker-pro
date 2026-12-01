const test = require('node:test');
const assert = require('node:assert');
const { normalizeAddress, addressCandidates, streetOnly, zipToState } = require('../lib/address-normalize');

test('county road shorthand becomes County Road and the state comes from the ZIP', () => {
  assert.strictEqual(normalizeAddress('1287 Rains Cr 1308 emory 75440'), '1287 Rains County Road 1308 emory TX 75440');
  assert.strictEqual(normalizeAddress('1287 Rains Co Rd 1308 Emory TX 75440'), '1287 Rains County Road 1308 Emory TX 75440');
  assert.strictEqual(normalizeAddress('1287 County Rd #1308, Emory, TX 75440'), '1287 County Road 1308, Emory, TX 75440');
  assert.strictEqual(normalizeAddress('12 C.R. 4105 Kaufman TX 75142'), '12 County Road 4105 Kaufman TX 75142');
});

test('county name in front of the road is also tried without it', () => {
  assert.deepStrictEqual(addressCandidates('1287 Rains Cr 1308 emory 75440'), [
    '1287 Rains Cr 1308 emory 75440',
    '1287 Rains County Road 1308 emory TX 75440',
    '1287 County Road 1308 emory TX 75440',
  ]);
  assert.ok(addressCandidates('1287 RS County Road 1308, Emory, TX 75440').includes('1287 County Road 1308, Emory, TX 75440'));
});

test('normal addresses are left alone', () => {
  for (const a of ['3301 Abbey Rd, Mansfield, TX 76063', '123 Oak Cr, Dallas, TX 75201', '100 Main St Denver CO 80202', '1105 Portland Dr Trophy Club texas 76262']) {
    assert.deepStrictEqual(addressCandidates(a), [a]);
  }
});

test('ZIP to state and street-only fallback', () => {
  assert.strictEqual(zipToState('75440'), 'TX');
  assert.strictEqual(zipToState('73301'), 'TX');
  assert.strictEqual(zipToState('74101'), 'OK');
  assert.strictEqual(zipToState('80202'), 'CO');
  assert.strictEqual(streetOnly('1287 County Road 1308 Emory TX 75440'), 'County Road 1308 Emory TX 75440');
  assert.strictEqual(streetOnly('County Road 1308 Emory TX 75440'), null);
});
