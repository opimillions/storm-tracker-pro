/**
 * Severe weather outlook alerts: a morning heads-up when a user's Portfolio
 * properties or alert territories sit inside a Storm Prediction Center (SPC)
 * convective outlook risk area for today or tomorrow.
 *
 * Source: SPC Day 1 and Day 2 outlooks (public NOAA data), published as GeoJSON:
 *   categorical risk  TSTM < MRGL < SLGT < ENH < MDT < HIGH
 *   hail probability  5% / 15% / 30% / 45% / 60% (+ "SIGN" for 2"+ hail)
 *
 * One alert per user per forecast day. If SPC raises the risk later
 * (e.g. Slight -> Enhanced), the user gets one more alert for that day.
 * Paid plans with the `predictive` feature (Team, Enterprise), same as warnings.
 */
const axios = require('axios');
const mailer = require('./mailer');
const { layout, escapeHtml } = mailer;
const push = require('./push');

const BASE = 'https://www.spc.noaa.gov/products/outlook/';
const UA = { 'User-Agent': 'StormCheckPro/2.0 (stormcheckpro.thepublicadjustertx.com)' };

const RISKS = ['TSTM', 'MRGL', 'SLGT', 'ENH', 'MDT', 'HIGH'];
const RISK_NAME = {
  TSTM: 'General thunderstorms', MRGL: 'Marginal risk (1 of 5)', SLGT: 'Slight risk (2 of 5)',
  ENH: 'Enhanced risk (3 of 5)', MDT: 'Moderate risk (4 of 5)', HIGH: 'High risk (5 of 5)',
};
const rank = label => RISKS.indexOf(String(label || '').toUpperCase());
const DEFAULT_MIN = 'SLGT';

// ── geometry ────────────────────────────────────────────────────────────────
function pointInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
// Polygons with holes: inside the outer ring and not inside any hole.
function polygons(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}
function pointInGeom(lat, lon, geom) {
  return polygons(geom).some(([outer, ...holes]) => outer && pointInRing(lat, lon, outer) && !holes.some(h => pointInRing(lat, lon, h)));
}
// Miles from a point to the nearest edge of a ring (flat-earth math is fine at these distances).
function milesToRing(lat, lon, ring) {
  const kx = 69.17 * Math.cos(lat * Math.PI / 180), ky = 69.17;
  let best = Infinity;
  for (let i = 1; i < ring.length; i++) {
    const ax = (ring[i - 1][0] - lon) * kx, ay = (ring[i - 1][1] - lat) * ky;
    const bx = (ring[i][0] - lon) * kx, by = (ring[i][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
// A territory circle counts if its center is inside or the risk area's edge comes within its radius.
function circleTouchesGeom(lat, lon, radiusMi, geom) {
  if (pointInGeom(lat, lon, geom)) return true;
  if (!radiusMi) return false;
  return polygons(geom).some(([outer]) => outer && milesToRing(lat, lon, outer) <= radiusMi);
}

// ── SPC data ────────────────────────────────────────────────────────────────
// "202612061200" -> Date
function spcTime(s) {
  const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])) : null;
}

async function getJson(url, http) {
  const r = await http.get(url, { headers: UA, timeout: 15000 });
  return r.data;
}

/** One forecast day: { day, valid, categorical:[{label,geom}], hail:[{prob,sig,geom}] } */
async function fetchOutlook(day, http = axios) {
  const cat = await getJson(`${BASE}day${day}otlk_cat.lyr.geojson`, http);
  let hail = null;
  try { hail = await getJson(`${BASE}day${day}otlk_hail.lyr.geojson`, http); } catch { /* not every day has hail odds */ }
  const feats = (cat && cat.features) || [];
  const first = (feats[0] && feats[0].properties) || {};
  return {
    day,
    valid: spcTime(first.VALID),
    expires: spcTime(first.EXPIRE),
    issued: spcTime(first.ISSUE),
    categorical: feats.map(f => ({ label: String((f.properties || {}).LABEL || '').toUpperCase(), geom: f.geometry })).filter(f => rank(f.label) >= 0 && f.geom),
    hail: ((hail && hail.features) || []).map(f => {
      const lab = String((f.properties || {}).LABEL || '').toUpperCase();
      const sig = lab === 'SIGN' || lab === 'SIG';
      const n = parseFloat(lab);
      const prob = sig ? 0 : (n > 0 && n < 1 ? Math.round(n * 100) : (+((f.properties || {}).DN) || 0));
      return { prob, sig, geom: f.geometry };
    }).filter(f => f.geom),
  };
}

/** Highest risk and hail odds at a point/circle. */
function riskAt(outlook, lat, lon, radiusMi = 0) {
  let risk = null, hailProb = 0, sigHail = false;
  for (const f of outlook.categorical) {
    if (rank(f.label) > rank(risk) && circleTouchesGeom(lat, lon, radiusMi, f.geom)) risk = f.label;
  }
  for (const f of outlook.hail) {
    if (!circleTouchesGeom(lat, lon, radiusMi, f.geom)) continue;
    if (f.sig) sigHail = true; else hailProb = Math.max(hailProb, f.prob);
  }
  return { risk, hailProb, sigHail };
}

/** What a user should hear about for one outlook, or null. */
function matchUser(outlook, contacts, regions, minRisk = DEFAULT_MIN) {
  const min = Math.max(rank(minRisk), rank('MRGL'));
  let top = null, hailProb = 0, sigHail = false;
  const props = [], terr = [];
  for (const c of contacts) {
    const r = riskAt(outlook, c.lat, c.lon, 0);
    if (rank(r.risk) < min) continue;
    props.push({ name: c.name || c.address || 'Property', risk: r.risk });
    if (rank(r.risk) > rank(top)) top = r.risk;
    hailProb = Math.max(hailProb, r.hailProb); sigHail = sigHail || r.sigHail;
  }
  for (const g of regions) {
    const r = riskAt(outlook, g.lat, g.lon, g.radius || 0);
    if (rank(r.risk) < min) continue;
    terr.push({ name: g.name || 'Territory', risk: r.risk });
    if (rank(r.risk) > rank(top)) top = r.risk;
    hailProb = Math.max(hailProb, r.hailProb); sigHail = sigHail || r.sigHail;
  }
  if (!top) return null;
  return { risk: top, hailProb, sigHail, properties: props, territories: terr };
}

// ── sending ─────────────────────────────────────────────────────────────────
const dayWord = (o) => (o.day === 1 ? 'today' : 'tomorrow');
const dateLabel = d => { if (!d) return ''; const c = new Date(d.getTime() - 6 * 3600000); return `${String(c.getUTCMonth() + 1).padStart(2, '0')}-${String(c.getUTCDate()).padStart(2, '0')}-${c.getUTCFullYear()}`; };

function message(outlook, m) {
  const n = m.properties.length;
  const where = n ? `${n} of your propert${n === 1 ? 'y is' : 'ies are'} in the risk area` : `Covers ${m.territories.map(t => t.name).slice(0, 2).join(', ')}`;
  const hail = m.sigHail ? 'Large hail (2"+) possible' : (m.hailProb ? `${m.hailProb}% chance of 1"+ hail nearby` : '');
  return {
    title: `Severe storms possible ${dayWord(outlook)}: ${RISK_NAME[m.risk]}`,
    body: [where, hail].filter(Boolean).join('. ') + '.',
  };
}

async function checkOutlooks(db, tierFeatures, { http = axios, ledger, days = [1, 2] } = {}) {
  const { userOps, alertSettingsOps, watchlistOps } = db;
  const outlooks = [];
  for (const d of days) {
    try { const o = await fetchOutlook(d, http); if (o.valid && o.categorical.length) outlooks.push(o); } catch (e) { /* SPC down: try next run */ }
  }
  if (!outlooks.length) return { alerts: 0, emails: 0, outlooks: 0 };
  const users = (await userOps.getAll()).filter(u => tierFeatures(u.tier).predictive);
  let alerts = 0, emails = 0;
  for (const user of users) {
    const s = await alertSettingsOps.get(user._id);
    if (s.alertOutlook === false) continue;
    const contacts = (await watchlistOps.getForUser(user._id)).filter(c => c.lat != null && c.lon != null);
    const regions = s.regions || [];
    if (!contacts.length && !regions.length) continue;
    const found = [];
    for (const o of outlooks) {
      const m = matchUser(o, contacts, regions, s.outlookMinRisk || DEFAULT_MIN);
      if (!m) continue;
      // One alert per forecast day; again only if SPC raises the level.
      const dayKey = `ol:${user._id}:${dateLabel(o.valid)}`;
      if (RISKS.slice(rank(m.risk)).some(l => ledger.sent(`${dayKey}:${l}`))) continue;
      ledger.markSent(`${dayKey}:${m.risk}`);
      found.push({ o, m });
    }
    if (!found.length) continue;
    for (const { o, m } of found) {
      const msg = message(o, m);
      await push.sendToUser(user._id, { ...msg, url: '/storms', tag: `ol-${dateLabel(o.valid)}` });
      alerts++;
    }
    if (ledger.log) ledger.log({ type: 'Outlook', email: user.email, detail: found.map(f => `${dateLabel(f.o.valid)} ${f.m.risk}`).join('; '), maxIn: 0, emailed: s.alertEmail !== false });
    if (s.alertEmail === false) continue;
    const html = found.map(({ o, m }) => {
      const list = (arr) => arr.slice(0, 20).map(x => `${escapeHtml(x.name)} <span style="color:#5b6a80">(${escapeHtml(RISK_NAME[x.risk])})</span>`).join('<br>') + (arr.length > 20 ? `<br>…and ${arr.length - 20} more` : '');
      return `<h3 style="margin:18px 0 6px">${o.day === 1 ? 'Today' : 'Tomorrow'}, ${dateLabel(o.valid)}: ${escapeHtml(RISK_NAME[m.risk])}</h3>
        ${m.sigHail ? '<p><strong>Large hail (2"+) possible.</strong></p>' : (m.hailProb ? `<p>Up to a <strong>${m.hailProb}%</strong> chance of 1"+ hail within 25 miles.</p>` : '')}
        ${m.properties.length ? `<p><strong>Properties in the risk area:</strong><br>${list(m.properties)}</p>` : ''}
        ${m.territories.length ? `<p><strong>Territories:</strong><br>${list(m.territories)}</p>` : ''}`;
    }).join('');
    await mailer.sendMail({
      to: user.email,
      subject: found.length === 1 ? message(found[0].o, found[0].m).title : 'Severe storms possible today and tomorrow',
      html: layout('Severe weather outlook for your properties', html +
        '<p style="color:#5b6a80">From the NOAA Storm Prediction Center outlook. Outlooks are forecasts, not a promise of hail. You\'ll get warning alerts if a storm forms, and the radar swath afterward shows what actually fell. Change this in Alert Settings.</p>'),
    });
    emails++;
  }
  return { alerts, emails, outlooks: outlooks.length };
}

module.exports = { checkOutlooks, fetchOutlook, riskAt, matchUser, RISKS, RISK_NAME, _pointInGeom: pointInGeom };
