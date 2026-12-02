const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-aff-'));
const db = require('../db');
const { buildAffiliateReport, stripePaidFor } = require('../lib/affiliate-report');

test('commission follows real payments: renewals, yearly, refunds, cancellations, payouts', async () => {
  const aff = await db.affiliateOps.create('u-aff', 'Jane Roofer', 'jane@example.com');
  const other = await db.affiliateOps.create('u-aff2', 'Bob', 'bob@example.com');
  const users = [
    { email: 'a@x.com', name: 'A', referredBy: aff.code.toLowerCase(), stripeCustomerId: 'cus_a', subscriptionStatus: 'active', tier: 'pro', createdAt: '2026-10-01' },
    { email: 'b@x.com', name: 'B', referredBy: aff.code, stripeCustomerId: 'cus_b', subscriptionStatus: 'canceled', tier: 'trial', createdAt: '2026-09-01' },
    { email: 'c@x.com', name: 'C', referredBy: aff.code, tier: 'trial', createdAt: '2026-11-01' },
    { email: 'd@x.com', name: 'D' },
  ];
  // A: 3 monthly Pro payments; B: one yearly $790 then a $79 partial refund on a second invoice
  const stripe = { invoices: { list: ({ customer }) => (async function* () {
    if (customer === 'cus_a') for (let i = 0; i < 3; i++) yield { amount_paid: 7900, charge: { amount_refunded: 0 } };
    if (customer === 'cus_b') { yield { amount_paid: 79000, charge: { amount_refunded: 0 } }; yield { amount_paid: 7900, charge: { amount_refunded: 7900 } }; }
  })() } };
  await db.affiliateOps.recordPayout(aff.code, 50, 'Zelle', 'admin@x.com');
  const all = await db.affiliateOps.getAll();
  const r = await buildAffiliateReport({ affiliates: all, users, rate: db.AFFILIATE_COMMISSION, paidFor: id => stripePaidFor(stripe, id) });
  const j = r.affiliates.find(a => a.code === aff.code);
  assert.strictEqual(j.signups, 3);
  assert.strictEqual(j.payingNow, 1);
  assert.strictEqual(j.revenue, 237 + 790);
  assert.strictEqual(j.commission, 205.4);
  assert.strictEqual(j.paidOut, 50);
  assert.strictEqual(j.owed, 155.4);
  assert.deepStrictEqual(j.referrals.map(c => c.status), ['Signed up, not paying', 'Paying', 'Cancelled']);
  assert.strictEqual(r.affiliates.find(a => a.code === other.code).signups, 0);
  assert.strictEqual(r.totals.owed, 155.4);
  assert.strictEqual(r.affiliates[0].code, aff.code, 'most owed first');
});

test('no Stripe key: sign-ups still listed with $0', async () => {
  const r = await buildAffiliateReport({ affiliates: [{ code: 'ZZ' }], users: [{ email: 'q@x.com', referredBy: 'zz', stripeCustomerId: 'cus_q' }], rate: 0.2, paidFor: id => stripePaidFor(null, id) });
  assert.strictEqual(r.affiliates[0].signups, 1);
  assert.strictEqual(r.affiliates[0].owed, 0);
});
