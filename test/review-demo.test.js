const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-demo-'));
const db = require('../db');
const { ensureReviewDemo, parseAccount, SAMPLE_PROPERTIES } = require('../lib/review-demo');
const env = { APP_REVIEW_ACCOUNT: 'review@example.com:Demo-Pass-123' };
const noGeo = async () => {};

test('parses email:password and rejects bad values', () => {
  assert.deepStrictEqual(parseAccount('A@b.com:longpass1'), { email: 'a@b.com', password: 'longpass1' });
  assert.strictEqual(parseAccount('nope'), null);
  assert.strictEqual(parseAccount('a@b.com:short'), null);
});

test('creates the demo login with sample properties, and rebuilds after delete', async () => {
  const id = await ensureReviewDemo(db, env, { geocode: noGeo });
  const u = await db.userOps.findByEmail('review@example.com');
  assert.strictEqual(u.tier, 'team');
  assert.strictEqual((await db.watchlistOps.getForUser(id)).length, SAMPLE_PROPERTIES.length);
  await ensureReviewDemo(db, env, { geocode: noGeo });
  assert.strictEqual((await db.watchlistOps.getForUser(id)).length, SAMPLE_PROPERTIES.length, 'no duplicates');
  await db.userOps.update(id, { passwordHash: 'x', tier: 'trial' });
  await ensureReviewDemo(db, env, { geocode: noGeo });
  const back = await db.userOps.findByEmail('review@example.com');
  assert.ok(await require('bcryptjs').compare('Demo-Pass-123', back.passwordHash));
  assert.strictEqual(back.tier, 'team');
  await db.watchlistOps.deleteAllForUser(id); await db.userOps.delete(id);
  const id2 = await ensureReviewDemo(db, env, { geocode: noGeo });
  assert.strictEqual((await db.watchlistOps.getForUser(id2)).length, SAMPLE_PROPERTIES.length);
});

test('does nothing when not configured', async () => {
  assert.strictEqual(await ensureReviewDemo(db, {}, { geocode: noGeo }), null);
});
