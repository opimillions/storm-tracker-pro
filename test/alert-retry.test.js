const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), path = require('path'), fs = require('fs');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-retry-'));
delete process.env.RESEND_API_KEY; delete process.env.SMTP_HOST;
const axios = require('axios');
const alerts = require('../lib/alerts');

test('failed alert emails are queued and resent once email works', async () => {
  alerts.queueRetry({ to: 'a@example.com', subject: 'Hail hit 1 of your properties', html: '<p>x</p>', kind: 'Portfolio', date: '2026-12-13' });
  // No email provider: stays queued.
  let r = await alerts.retryFailedEmails();
  assert.deepStrictEqual(r, { pending: 1, sent: 0, dropped: 0 });
  // Provider works: sent and removed.
  process.env.RESEND_API_KEY = 're_test';
  const orig = axios.post; const calls = [];
  axios.post = async (url, body) => { calls.push(body); return { data: { id: '1' } }; };
  try {
    r = await alerts.retryFailedEmails();
    assert.deepStrictEqual(r, { pending: 0, sent: 1, dropped: 0 });
    assert.deepStrictEqual(calls[0].to, ['a@example.com']);
    r = await alerts.retryFailedEmails();
    assert.strictEqual(r.pending, 0);
  } finally { axios.post = orig; delete process.env.RESEND_API_KEY; }
});

test('resendPortfolio emails each owner once for properties hit that day', async () => {
  process.env.RESEND_API_KEY = 're_test';
  const orig = axios.post; const calls = [];
  axios.post = async (url, body) => { calls.push(body); return { data: { id: '1' } }; };
  const db = {
    watchlistOps: { getAllWithCoords: async () => [
      { _id: 'p1', userId: 'u1', lat: 32.9, lon: -97.2, address: '1 Main St', lastAlertDate: '2026-12-13', lastHitSizeIn: 1.5 },
      { _id: 'p2', userId: 'u1', lat: 32.9, lon: -97.2, address: '2 Main St', lastAlertDate: '2026-12-01' },
    ] },
    userOps: { findById: async () => ({ email: 'owner@example.com' }) },
    alertSettingsOps: { get: async () => ({}) },
  };
  try {
    let r = await alerts.resendPortfolio('2026-12-13', db);
    assert.strictEqual(r.emails, 1); assert.strictEqual(r.properties, 1);
    assert.match(calls[0].subject, /1 of your properties/);
    r = await alerts.resendPortfolio('2026-12-13', db);
    assert.strictEqual(r.emails, 0); assert.strictEqual(r.skipped, 1);
  } finally { axios.post = orig; delete process.env.RESEND_API_KEY; }
});
