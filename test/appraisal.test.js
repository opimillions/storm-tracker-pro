const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');
const { appraisalLink, linkFor } = require('../lib/appraisal');

test('known Texas counties link straight to their appraisal district', () => {
  const l = linkFor({ geoid: '48439', county: 'Tarrant County', state: 'TX' });
  assert.strictEqual(l.name, 'Tarrant Appraisal District');
  assert.match(l.url, /^https:\/\/www\.tad\.org/);
  assert.strictEqual(l.direct, true);
});

test('other counties get a search for the county record site', () => {
  const tx = linkFor({ geoid: '48367', county: 'Parker County', state: 'TX' });
  assert.match(decodeURIComponent(tx.url), /Parker County TX appraisal district property search/);
  const ok = linkFor({ geoid: '40109', county: 'Oklahoma County', state: 'OK' });
  assert.match(decodeURIComponent(ok.url), /Oklahoma County OK assessor property search/);
  assert.strictEqual(ok.direct, false);
});

test('county comes from the Census geocoder and is cached', async () => {
  const orig = axios.get; let calls = 0;
  axios.get = async () => { calls++; return { data: { result: { geographies: {
    Counties: [{ GEOID: '48113', NAME: 'Dallas County', STATE: '48' }], States: [{ STUSAB: 'TX' }] } } } }; };
  try {
    const a = await appraisalLink(32.7767, -96.797);
    assert.strictEqual(a.name, 'Dallas Central Appraisal District');
    await appraisalLink(32.7767, -96.797);
    assert.strictEqual(calls, 1);
  } finally { axios.get = orig; }
});
