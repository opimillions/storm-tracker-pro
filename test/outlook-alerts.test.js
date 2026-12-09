const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'scp-ol-'));
const ol = require('../lib/outlook-alerts');
const push = require('../lib/push');
const mailer = require('../lib/mailer');

// Square around a center, SPC GeoJSON style ([lon, lat]).
const sq = (lat, lon, d) => ({ type: 'Polygon', coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]] });
const props = (LABEL) => ({ DN: 0, VALID: '202612061200', EXPIRE: '202612071200', ISSUE: '202612061300', LABEL });
function http(levels) { // levels: { 1: { cat: [[label, d]], hail: [[label, d]] }, 2: ... } centered on Fort Worth
  return { get: async (url) => {
    const day = +url.match(/day(\d)/)[1]; const L = levels[day];
    if (!L) throw new Error('404');
    const kind = url.includes('_hail') ? 'hail' : 'cat';
    if (!L[kind]) throw new Error('404');
    return { data: { type: 'FeatureCollection', features: L[kind].map(([label, d]) => ({ type: 'Feature', properties: { ...props(label), VALID: day === 1 ? '202612061200' : '202612071200' }, geometry: sq(32.75, -97.33, d) })) } };
  } };
}
const FW = { name: 'Fort Worth office', lat: 32.75, lon: -97.33 };
const AUSTIN = { name: 'Austin rental', lat: 30.27, lon: -97.74 };

test('reads SPC outlooks and finds the highest risk and hail odds at a property', async () => {
  const o = await ol.fetchOutlook(1, http({ 1: { cat: [['TSTM', 5], ['MRGL', 2], ['SLGT', 1.5], ['ENH', 1]], hail: [['0.05', 2], ['0.30', 1], ['SIGN', 0.5]] } }));
  assert.strictEqual(o.valid.toISOString(), '2026-12-06T12:00:00.000Z');
  assert.deepStrictEqual(ol.riskAt(o, FW.lat, FW.lon), { risk: 'ENH', hailProb: 30, sigHail: true });
  assert.deepStrictEqual(ol.riskAt(o, AUSTIN.lat, AUSTIN.lon), { risk: 'TSTM', hailProb: 0, sigHail: false }, 'Austin: thunderstorms only');
  assert.strictEqual(ol.riskAt(o, 34.5, -97.33).risk, 'MRGL', '1.75 deg north: inside Marginal only');
});

test('minimum risk setting and territories', async () => {
  const o = await ol.fetchOutlook(1, http({ 1: { cat: [['MRGL', 2]] } }));
  assert.strictEqual(ol.matchUser(o, [FW], [], 'SLGT'), null, 'Marginal is below a Slight minimum');
  assert.strictEqual(ol.matchUser(o, [FW], [], 'MRGL').risk, 'MRGL');
  // Territory centered ~38 mi north of the risk area's straight top edge (no corner nearby): 60 mi circle reaches it
  const m = ol.matchUser(o, [], [{ name: 'North Texas', lat: 35.3, lon: -97.33, radius: 60 }], 'MRGL');
  assert.ok(m && m.territories[0].name === 'North Texas');
  assert.strictEqual(ol.matchUser(o, [], [{ name: 'Far', lat: 37, lon: -97.33, radius: 20 }], 'MRGL'), null);
});

test('alerts once per forecast day, again only when SPC raises the risk; respects settings and plan', async () => {
  const sentPush = [], sentMail = [];
  push.sendToUser = async (id, p) => { sentPush.push([id, p.title]); return 1; };
  mailer.sendMail = async (m) => { sentMail.push([m.to, m.subject]); };
  const led = {}; const ledger = { sent: k => !!led[k], markSent: k => { led[k] = 1; } };
  const users = [
    { _id: 'team1', email: 'team@x.com', tier: 'team' },
    { _id: 'pro1', email: 'pro@x.com', tier: 'pro' },
    { _id: 'off1', email: 'off@x.com', tier: 'team' },
    { _id: 'nomail', email: 'nomail@x.com', tier: 'enterprise' },
  ];
  const settings = { team1: {}, off1: { alertOutlook: false }, nomail: { alertEmail: false } };
  const db = {
    userOps: { getAll: async () => users },
    alertSettingsOps: { get: async id => ({ regions: [], ...(settings[id] || {}) }) },
    watchlistOps: { getForUser: async () => [FW, AUSTIN] },
  };
  const tf = t => ({ predictive: t === 'team' || t === 'enterprise' });
  const run = (levels) => ol.checkOutlooks(db, tf, { http: http(levels), ledger });

  let r = await run({ 1: { cat: [['SLGT', 2]], hail: [['0.15', 2]] }, 2: { cat: [['TSTM', 2]] } });
  assert.strictEqual(r.alerts, 2, 'team1 + nomail, Day 1 only (Day 2 is just thunderstorms)');
  assert.deepStrictEqual(sentMail.map(m => m[0]), ['team@x.com'], 'no email when email is off; no Pro; not when outlook is off');
  assert.match(sentPush[0][1], /today: Slight risk \(2 of 5\)/);
  assert.match(sentMail[0][1], /Severe storms possible today/);

  r = await run({ 1: { cat: [['SLGT', 2]] } });
  assert.strictEqual(r.alerts, 0, 'same day, same level: no repeat');

  r = await run({ 1: { cat: [['ENH', 2]] }, 2: { cat: [['MRGL', 3], ['SLGT', 2]] } });
  assert.strictEqual(r.alerts, 4, 'risk raised today + new Slight tomorrow, for both users');
  assert.ok(sentPush.some(p => /tomorrow: Slight/.test(p[1])));
  assert.ok(sentPush.some(p => /today: Enhanced/.test(p[1])));

  r = await run({ 1: { cat: [['SLGT', 2]] } });
  assert.strictEqual(r.alerts, 0, 'a downgrade does not alert');
});

test('SPC unreachable: no alerts, no crash', async () => {
  const r = await ol.checkOutlooks({ userOps: { getAll: async () => [] } }, () => ({}), { http: { get: async () => { throw new Error('down'); } }, ledger: { sent: () => false, markSent() {} } });
  assert.deepStrictEqual(r, { alerts: 0, emails: 0, outlooks: 0 });
});
