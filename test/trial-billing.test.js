const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const mailer = require('../lib/mailer');
const tb = require('../lib/trial-billing');

const mails = [];
mailer.isConfigured = () => true;
mailer.sendMail = async m => { mails.push(m); };

test('trial length and who gets one', () => {
  assert.strictEqual(tb.trialDays({}), 10);
  assert.strictEqual(tb.trialDays({ TRIAL_DAYS: '0' }), 0);
  assert.strictEqual(tb.trialDays({ TRIAL_DAYS: 'abc' }), 10);
  assert.ok(tb.eligibleForTrial({ tier: 'trial' }));
  assert.ok(!tb.eligibleForTrial({ tier: 'trial', trialStartedAt: '2026-12-01' }), 'only one trial per account');
  assert.ok(!tb.eligibleForTrial({ tier: 'pro', stripeSubscriptionId: 'sub_1' }), 'no trial after a paid plan');
  assert.ok(!tb.eligibleForTrial({ tier: 'partner' }));
});

test('trial-ending email states the date, the amount and how to cancel', async () => {
  mails.length = 0;
  const trialEnd = Math.floor(new Date(2026, 11, 21, 12).getTime() / 1000);
  const ok = await tb.sendTrialEndingEmail({ email: 'a@b.com', name: 'Amy' }, { trial_end: trialEnd, items: { data: [{ price: { unit_amount: 7900, recurring: { interval: 'month' } } }] } }, 'https://x');
  assert.ok(ok);
  assert.match(mails[0].subject, /trial ends 12-21-2026/);
  assert.match(mails[0].html, /\$79 per month/);
  assert.match(mails[0].html, /Cancel subscription/);
  assert.match(mails[0].html, /\(817\) 618-9884/);
});

function app(user, stripeCalls, failStripe) {
  const users = { [user._id]: { ...user } };
  const a = express(); a.use(express.json());
  const requireAuth = (req, res, next) => { req.user = users[user._id]; next(); };
  const db = { userOps: { update: async (id, set) => Object.assign(users[id], set) } };
  const stripe = { subscriptions: {
    update: async (id, p) => { if (failStripe) throw new Error('down'); stripeCalls.push([id, p]); return { id, status: 'trialing', trial_end: 1798000000, current_period_end: 1798000000, cancel_at_period_end: p.cancel_at_period_end }; },
    retrieve: async id => ({ id, status: 'trialing', trial_end: 1798000000, current_period_end: 1798000000, cancel_at_period_end: false, items: { data: [{ price: { unit_amount: 7900, recurring: { interval: 'month' } } }] } }),
  } };
  tb.routes(a, { requireAuth, db, stripeFactory: () => stripe });
  return { a, users };
}
async function call(a, method, path, body) {
  const srv = a.listen(0); const port = srv.address().port;
  try {
    const r = await fetch(`http://localhost:${port}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { srv.close(); }
}

test('cancel in trial: no charge, feedback saved and sent to the owner, confirmation to the user', async () => {
  process.env.ADMIN_EMAIL = 'owner@x.com'; process.env.STRIPE_SECRET_KEY = 'sk_test';
  mails.length = 0; const calls = [];
  const { a, users } = app({ _id: 'u1', email: 'c@x.com', name: 'Cal', tier: 'pro', stripeSubscriptionId: 'sub_9', subscriptionStatus: 'trialing' }, calls);
  const st = await call(a, 'GET', '/api/billing/status');
  assert.strictEqual(st.body.status, 'trialing'); assert.strictEqual(st.body.price, '$79/mo'); assert.ok(st.body.reasons.length);
  const r = await call(a, 'POST', '/api/billing/cancel', { reason: 'Too expensive', comments: 'slow season', wantsCall: true, callPhone: '817-555-0100' });
  assert.strictEqual(r.status, 200); assert.ok(r.body.inTrial);
  assert.deepStrictEqual(calls, [['sub_9', { cancel_at_period_end: true }]]);
  assert.strictEqual(users.u1.cancelFeedback[0].reason, 'Too expensive');
  await new Promise(s => setTimeout(s, 20));
  const owner = mails.find(m => m.to === 'owner@x.com'); const conf = mails.find(m => m.to === 'c@x.com');
  assert.match(owner.subject, /wants a call/); assert.match(owner.html, /slow season/); assert.match(owner.html, /817-555-0100/);
  assert.match(conf.html, /will not be charged/);
  const back = await call(a, 'POST', '/api/billing/resume');
  assert.strictEqual(back.status, 200); assert.deepStrictEqual(calls[1], ['sub_9', { cancel_at_period_end: false }]);
});

test('feedback only does not cancel; a bad reason is dropped', async () => {
  const calls = [];
  const { a, users } = app({ _id: 'u2', email: 'd@x.com', tier: 'pro', stripeSubscriptionId: 'sub_2' }, calls);
  const r = await call(a, 'POST', '/api/billing/cancel', { feedbackOnly: true, reason: '<script>', comments: 'add Kansas' });
  assert.ok(r.body.feedbackOnly); assert.strictEqual(calls.length, 0);
  assert.strictEqual(users.u2.cancelFeedback[0].reason, null);
});

test('if Stripe fails, the user is told to call and nothing is marked canceled', async () => {
  const { a, users } = app({ _id: 'u3', email: 'e@x.com', tier: 'pro', stripeSubscriptionId: 'sub_3' }, [], true);
  const r = await call(a, 'POST', '/api/billing/cancel', {});
  assert.strictEqual(r.status, 502); assert.match(r.body.error, /618-9884/); assert.ok(!users.u3.cancelAt);
});
