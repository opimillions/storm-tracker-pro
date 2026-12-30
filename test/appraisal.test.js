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
  const co = linkFor({ geoid: '08013', county: 'Boulder County', state: 'CO' });
  assert.match(decodeURIComponent(co.url), /Boulder County CO assessor property search \(site:\.gov/);
  assert.strictEqual(co.direct, false);
});

test('Tennessee goes to the state assessment site, Oklahoma County to its assessor', () => {
  const tn = linkFor({ geoid: '47141', county: 'Putnam County', state: 'TN' });
  assert.match(tn.url, /^https:\/\/assessment\.cot\.tn\.gov\/TPAD/);
  assert.strictEqual(tn.direct, true);
  const ok = linkFor({ geoid: '40109', county: 'Oklahoma County', state: 'OK' });
  assert.match(ok.url, /oklahomacounty\.org/);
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
