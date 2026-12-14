const test = require('node:test');
const assert = require('node:assert');
const { findSensitive, scan } = require('../lib/sensitive-guard');

test('blocks card numbers', () => {
  assert.strictEqual(findSensitive('my card is 4242 4242 4242 4242 thanks'), 'card');
  assert.strictEqual(findSensitive('5555-5555-5555-4444'), 'card');
  assert.strictEqual(findSensitive('378282246310005'), 'card');
});

test('blocks SSNs', () => {
  assert.strictEqual(findSensitive('SSN 123-45-6789'), 'ssn');
  assert.strictEqual(findSensitive('social security: 123456789'), 'ssn');
});

test('blocks bank details and IDs', () => {
  assert.strictEqual(findSensitive('routing 021000021 acct 123456789'), 'bank');
  assert.strictEqual(findSensitive('bank account number: 000123456789'), 'bank');
  assert.strictEqual(findSensitive("driver's license 12345678"), 'id');
  assert.strictEqual(findSensitive('passport # X12345678'), 'id');
});

test('allows normal business text', () => {
  const ok = [
    '1287 County Road 1308, Emory TX 75440',
    'Call me at (817) 618-9884 or 817-618-9884',
    'Claim # 05-2026-77812, adjuster said no hail',
    'Paid $12,450.00 on 04-25-2026, roof is 12 years old',
    'Policy HO-3 1234567',
    '32.7767, -96.7970',
    'Serving the DFW area since 2010 | Free inspections',
    'Order 1234567890123 shipped',
  ];
  for (const t of ok) assert.strictEqual(findSensitive(t), null, t);
});

test('skips password and key fields, finds nested values', () => {
  assert.strictEqual(scan({ password: '4242424242424242', apiKey: '4242424242424242' }, null, 0), null);
  const hit = scan({ properties: [{ notes: 'ok' }, { notes: 'card 4242424242424242' }] }, null, 0);
  assert.deepStrictEqual(hit, { field: 'notes', kind: 'card' });
});
