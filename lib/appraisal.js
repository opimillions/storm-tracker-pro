/**
 * Owner & property record links.
 *
 * For a point, finds the county (Census geocoder) and returns a link to that
 * county's appraisal district / assessor, where the owner name, mailing
 * address, year built and value are public record. StormCheck Pro stores none
 * of it: the user opens the county's own site.
 */
const axios = require('axios');

// Known appraisal district / assessor sites by county FIPS (GEOID).
const SITES = {
  // Texas: DFW
  '48113': { name: 'Dallas Central Appraisal District', url: 'https://www.dallascad.org/' },
  '48439': { name: 'Tarrant Appraisal District', url: 'https://www.tad.org/' },
  '48085': { name: 'Collin Central Appraisal District', url: 'https://www.collincad.org/' },
  '48121': { name: 'Denton Central Appraisal District', url: 'https://www.dentoncad.com/' },
  // Texas: other metros
  '48201': { name: 'Harris Central Appraisal District', url: 'https://hcad.org/' },
  '48453': { name: 'Travis Central Appraisal District', url: 'https://www.traviscad.org/' },
  '48029': { name: 'Bexar Appraisal District', url: 'https://www.bcad.org/' },
  '48157': { name: 'Fort Bend Central Appraisal District', url: 'https://www.fbcad.org/' },
  '48491': { name: 'Williamson Central Appraisal District', url: 'https://www.wcad.org/' },
  // Oklahoma
  '40109': { name: 'Oklahoma County Assessor', url: 'https://docs.oklahomacounty.org/assessorwp5/DefaultSearch.asp' },
  '40143': { name: 'Tulsa County Assessor', url: 'https://assessor.tulsacounty.org/Property/Search' },
  // Missouri
  '29510': { name: 'City of St. Louis Assessor', url: 'https://www.stlouis-mo.gov/data/address-search/' },
};

// Statewide official sites that cover every county (the state picks the county on its page).
const STATE_SITES = {
  // Tennessee Comptroller: 86 counties directly, links to the other 9 county sites.
  TN: { name: 'Tennessee Property Assessment Data (state)', url: 'https://assessment.cot.tn.gov/TPAD' },
};

const cache = new Map();
const CACHE_MAX = 5000;

async function countyFor(lat, lon) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (cache.has(key)) return cache.get(key);
  const { data } = await axios.get('https://geocoding.geo.census.gov/geocoder/geographies/coordinates', {
    params: { x: lon, y: lat, benchmark: 'Public_AR_Current', vintage: 'Current_Current', layers: 'Counties,States', format: 'json' },
    timeout: 10000,
  });
  const g = data && data.result && data.result.geographies;
  const c = g && g.Counties && g.Counties[0];
  const s = g && g.States && g.States[0];
  const out = c ? { geoid: c.GEOID, county: c.NAME, stateFips: c.STATE, state: s ? s.STUSAB : null } : null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

function linkFor(c) {
  if (!c) return null;
  const known = SITES[c.geoid];
  if (known) return { ...known, county: c.county, state: c.state, direct: true };
  const statewide = STATE_SITES[c.state];
  if (statewide) return { ...statewide, county: c.county, state: c.state, direct: true };
  // Anywhere else: a search limited to government sites, so paid "public records" ads and
  // data-broker sites don't come up first.
  const kind = c.state === 'TX' ? 'appraisal district property search' : 'assessor property search';
  const q = `${c.county} ${c.state || ''} ${kind} (site:.gov OR site:.us OR site:.org)`.replace(/\s+/g, ' ').trim();
  return {
    name: c.state === 'TX' ? `${c.county} appraisal district` : `${c.county} assessor`,
    url: 'https://www.google.com/search?q=' + encodeURIComponent(q),
    county: c.county, state: c.state, direct: false,
  };
}

async function appraisalLink(lat, lon) {
  return linkFor(await countyFor(lat, lon));
}

function routes(app, { requireAuth }) {
  const use = new Map();
  app.get('/api/appraisal-link', requireAuth, async (req, res) => {
    const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 17 || lat > 72 || lon < -180 || lon > -64) {
      return res.status(400).json({ error: 'That location is outside the United States.' });
    }
    const id = String(req.user._id), now = Date.now();
    const recent = (use.get(id) || []).filter(t => now - t < 60000);
    if (recent.length >= 30) return res.status(429).json({ error: 'Too many lookups. Wait a minute.' });
    recent.push(now); use.set(id, recent);
    try {
      const link = await appraisalLink(lat, lon);
      if (!link) return res.status(404).json({ error: 'No county found here.' });
      res.json(link);
    } catch (e) {
      res.status(502).json({ error: 'County lookup is unavailable right now.' });
    }
  });
}

module.exports = { routes, appraisalLink, linkFor, SITES, STATE_SITES };
