/**
 * Customer alerts:
 *   1. Portfolio  — a monitored property was hit (radar at the property or a
 *                   ground report within a mile). Runs after each radar day and
 *                   on every SPC refresh.
 *   2. Territory  — hail in one of the user's alert regions (circles drawn on
 *                   the Alert Settings page).
 *   3. Free alerts — public subscribers, daily radar digest for their area.
 *   4. Warnings   — NWS Severe Thunderstorm / Tornado Warnings with forecast hail
 *                   that cover a user's properties or regions: a heads-up
 *                   before the storm arrives (paid plans with `predictive`).
 */
const fs = require('fs');
const axios = require('axios');
const { dataPath } = require('./paths');
const mesh = require('./mesh-store');
const spc = require('./spc-store');
const hailsig = require('./hailsig-store');
const places = require('./places');
const geo = require('./geo');
const { sizeName } = require('./hail-scale');
const { sendMail, layout, baseUrl, escapeHtml } = require('./mailer');
const push = require('./push');

// ── Sent-alert ledger (prevents duplicates across restarts) ─────────────────
const LEDGER = () => dataPath('alerts-sent.json');
let ledger = null;
function sent(key) {
  if (!ledger) { try { ledger = JSON.parse(fs.readFileSync(LEDGER(), 'utf8')); } catch { ledger = {}; } }
  return !!ledger[key];
}
function markSent(key) {
  sent(key);
  ledger[key] = Date.now();
  const cutoff = Date.now() - 45 * 86400000;
  for (const [k, t] of Object.entries(ledger)) if (t < cutoff) delete ledger[k];
  fs.writeFileSync(LEDGER(), JSON.stringify(ledger));
}

// Recent customer alerts, for the admin "Storm Alerts" tab.
const LOG = () => dataPath('alerts-log.json');
function logAlert(entry) {
  try {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(LOG(), 'utf8')); } catch { list = []; }
    list.unshift({ at: new Date().toISOString(), ...entry });
    fs.writeFileSync(LOG(), JSON.stringify(list.slice(0, 200)));
  } catch { /* logging is best-effort */ }
}
// ── Failed-email retry queue ────────────────────────────────────────────────
// A storm alert whose email fails (provider down, bad config) is kept here and
// retried every hour for up to 3 days, so a customer never silently misses one.
const RETRY = () => dataPath('alerts-retry.json');
function readRetry() { try { return JSON.parse(fs.readFileSync(RETRY(), 'utf8')); } catch { return []; } }
function writeRetry(list) { try { fs.writeFileSync(RETRY(), JSON.stringify(list.slice(-500))); } catch { /* best-effort */ } }
function queueRetry(item) {
  const list = readRetry();
  list.push({ ...item, queuedAt: Date.now(), attempts: 0 });
  writeRetry(list);
  console.warn('[alerts] email failed, queued for retry: ' + (item.kind || 'alert') + ' ' + (item.date || ''));
}
async function retryFailedEmails() {
  const list = readRetry();
  if (!list.length) return { pending: 0, sent: 0, dropped: 0 };
  const keep = []; let sentN = 0, dropped = 0;
  for (const it of list) {
    if (Date.now() - it.queuedAt > 3 * 86400000 || it.attempts >= 72) { dropped++; continue; }
    const ok = await sendMail({ to: it.to, subject: it.subject, html: it.html });
    if (ok) { sentN++; logAlert({ type: (it.kind || 'Alert') + ' (resent)', email: it.to, detail: it.subject, emailed: true }); }
    else keep.push({ ...it, attempts: (it.attempts || 0) + 1 });
  }
  writeRetry(keep);
  return { pending: keep.length, sent: sentN, dropped };
}

/**
 * Email the portfolio alert again for a storm day whose alert emails failed.
 * Uses the properties already marked as hit that day; sends email only (no
 * phone push or CRM write again). Each owner gets it once per day resent.
 */
async function resendPortfolio(date, db, { force = false } = {}) {
  const { watchlistOps, userOps, alertSettingsOps } = db;
  const contacts = (await watchlistOps.getAllWithCoords()).filter(c => c.lastAlertDate === date);
  const byUser = new Map();
  const radarAt = mesh.hailAtForDay(date);
  for (const c of contacts) {
    const m = matchPoint(date, c.lat, c.lon, 0, radarAt);
    const sig = hailsig.nearPoint(date, c.lat, c.lon, 3);
    if (!byUser.has(c.userId)) byUser.set(c.userId, []);
    byUser.get(c.userId).push({ c, best: m.best || c.lastHitSizeIn || 0, radarIn: m.radarIn, groundHail: m.groundHail, tornado: m.tornado, sevProb: sig ? sig.maxSevProbWithin3mi : null });
  }
  let emails = 0, skipped = 0;
  for (const [userId, hits] of byUser) {
    const key = `resend:${userId}:${date}`;
    if (sent(key) && !force) { skipped++; continue; }
    const s = await alertSettingsOps.get(userId);
    if (s.alertEmail === false) { skipped++; continue; }
    const user = await userOps.findById(userId);
    if (user && user.accessEnded) continue; // subscription ended: no alerts
    if (!user || !user.email) { skipped++; continue; }
    const msg = portfolioEmail(date, hits);
    if (await sendMail({ to: user.email, subject: msg.subject, html: msg.html })) {
      markSent(key); emails++;
      logAlert({ type: 'Portfolio (resent)', email: user.email, detail: `${hits.length} propert${hits.length === 1 ? 'y' : 'ies'} · ${fmtDate(date)}`, maxIn: Math.max(...hits.map(h => h.best)), emailed: true });
    }
  }
  return { owners: byUser.size, properties: contacts.length, emails, skipped };
}

function recentAlerts(n = 50) { try { return JSON.parse(fs.readFileSync(LOG(), 'utf8')).slice(0, n); } catch { return []; } }

const fmtDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
const inch = v => `${Number(v).toFixed(2)}"`;

// ── 1. Portfolio ─────────────────────────────────────────────────────────────
/**
 * Would a saved property at (lat, lon) get a portfolio alert for `date` at hail
 * threshold `min`? The one rule both the live alert run and the monitor use.
 * Pass `radarAt` to reuse a day's radar lookup across many properties.
 */
function matchPoint(date, lat, lon, min, radarAt = mesh.hailAtForDay(date)) {
  const ground = spc.eventsNear(lat, lon, 1.5, { sinceDate: date }).filter(e => e.date === date);
  const groundHail = ground.filter(e => e.type === 'hail').reduce((m, e) => Math.max(m, e.mag || 0), 0);
  const tornado = ground.find(e => e.type === 'tornado' && e.distance_miles <= 1);
  const radarIn = radarAt(lat, lon);
  const best = Math.max(radarIn, groundHail);
  return { hit: best >= min || !!tornado, best, radarIn, groundHail, tornado: !!tornado };
}

async function checkPortfolio(date, db) {
  const { watchlistOps, userOps, alertSettingsOps } = db;
  const contacts = await watchlistOps.getAllWithCoords();
  const byUser = new Map();
  const radarAt = mesh.hailAtForDay(date);
  let n = 0, checked = 0;
  for (const c of contacts) {
    if (++n % 500 === 0) await new Promise(r => setImmediate(r)); // keep the server responsive
    if (c.lat == null || c.lon == null) continue;
    const key = `pf:${c._id}:${date}`;
    if (sent(key)) continue;
    checked++;
    if (!byUser.has(c.userId)) {
      const s = await alertSettingsOps.get(c.userId);
      byUser.set(c.userId, { min: parseFloat(s.minHailSize) || 1.0, email: s.alertEmail !== false, hits: [] });
    }
    const u = byUser.get(c.userId);
    const m = matchPoint(date, c.lat, c.lon, u.min, radarAt);
    if (m.hit) {
      const sig = hailsig.nearPoint(date, c.lat, c.lon, 3);
      u.hits.push({ c, best: m.best, radarIn: m.radarIn, groundHail: m.groundHail, tornado: m.tornado, key, sevProb: sig ? sig.maxSevProbWithin3mi : null });
    }
  }
  const hitCount = [...byUser.values()].reduce((t, u) => t + u.hits.length, 0);

  let emails = 0;
  for (const [userId, u] of byUser) {
    if (!u.hits.length) continue;
    const acct = await userOps.findById(userId);
    if (acct && acct.accessEnded) continue; // subscription ended: no alerts, push or CRM writes
    for (const h of u.hits) {
      await watchlistOps.markAlerted(h.c._id, date);
      await watchlistOps.updateContact(h.c._id, { lastHitSizeIn: h.best });
      markSent(h.key);
    }
    // Write the hit back to the customer's CRM (JobNimbus / AccuLynx notes, webhooks).
    try { await require('./integrations').pushHits(userId, u.hits, date); }
    catch (e) { console.error('[integrations] push:', e.message); }
    const top = [...u.hits].sort((a, b) => b.best - a.best)[0];
    const pushed = await push.sendToUser(userId, {
      title: `Hail hit ${u.hits.length} of your properties`,
      body: `${top.tornado ? 'Tornado near' : `${inch(top.best)} hail at`} ${top.c.name || top.c.address}${u.hits.length > 1 ? ` and ${u.hits.length - 1} more` : ''} on ${fmtDate(date)}.`,
      url: '/watchlist', tag: `pf-${date}`,
    });
    const owner = acct;
    logAlert({ type: 'Portfolio', email: owner && owner.email, detail: `${u.hits.length} propert${u.hits.length === 1 ? 'y' : 'ies'} · ${fmtDate(date)}`, maxIn: top.best, phones: pushed, emailed: !!u.email });
    if (!u.email) continue;
    const user = owner;
    if (!user || !user.email) continue;
    const msg = portfolioEmail(date, u.hits);
    const ok = await sendMail({ to: user.email, subject: msg.subject, html: msg.html });
    if (ok) emails++;
    else queueRetry({ to: user.email, subject: msg.subject, html: msg.html, kind: 'Portfolio', date });
  }
  return { emails, checked, hits: hitCount, properties: contacts.length };
}

/** The portfolio alert email (also used for "Send me a test alert"). */
function portfolioEmail(date, hits, { test = false } = {}) {
  const rows = [...hits].sort((a, b) => b.best - a.best).map(h => `<tr>
      <td style="padding:8px;border-bottom:1px solid #eee"><strong>${escapeHtml(h.c.name)}</strong><br><span style="color:#5b6a80">${escapeHtml(h.c.formattedAddress || h.c.address)}</span>${h.c.phone ? `<br><a href="tel:${escapeHtml(String(h.c.phone).replace(/[^\d+]/g, ''))}" style="color:#1D4E89">${escapeHtml(h.c.phone)}</a>` : ''}</td>
      <td style="padding:8px;border-bottom:1px solid #eee">${h.tornado ? 'Tornado within 1 mi' : `${inch(h.best)} ${sizeName(h.best)}`}${h.sevProb ? `<br><span style="color:#5b6a80">${h.sevProb}% severe hail probability</span>` : ''}</td>
      <td style="padding:8px;border-bottom:1px solid #eee">${h.radarIn >= 0.5 && h.groundHail >= 0.5 ? 'Radar + ground report' : h.radarIn >= 0.5 ? 'Radar' : 'Ground report'}</td>
    </tr>`).join('');
  const banner = test ? '<p style="background:#FDF0DB;color:#7A4A06;padding:10px 12px;border-radius:6px;font-size:13px;margin:0 0 14px"><strong>Test alert.</strong> No storm actually hit this property. This shows what a real portfolio alert looks like.</p>' : '';
  return {
    subject: `${test ? '[TEST] ' : ''}${hits.length} of your properties hit by hail on ${fmtDate(date)}`,
    html: layout(`Portfolio alert: ${fmtDate(date)}`, `${banner}
        <p>Storms on <strong>${fmtDate(date)}</strong> hit ${hits.length} propert${hits.length === 1 ? 'y' : 'ies'} you monitor.</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px">
          <tr style="text-align:left;color:#5b6a80"><th style="padding:8px">Property</th><th style="padding:8px">Hail</th><th style="padding:8px">Source</th></tr>${rows}
        </table>
        <p style="margin-top:20px"><a href="${baseUrl()}/watchlist" style="background:#172235;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Open your portfolio</a></p>`),
  };
}

// ── 2. Territory regions ────────────────────────────────────────────────────
async function checkRegions(date, db) {
  const { userOps, alertSettingsOps } = db;
  const users = await userOps.getAll();
  let emails = 0;
  for (const user of users) {
    if (['suspended', 'trial'].includes(user.tier)) continue;
    const s = await alertSettingsOps.get(user._id);
    if (!s.regions || !s.regions.length || s.alertHail === false) continue;
    const min = parseFloat(s.minHailSize) || 1.0;
    const minProb = parseInt(s.minSevProb, 10) || 0;
    const hits = [];
    for (const r of s.regions) {
      const key = `rg:${user._id}:${r.lat},${r.lon}:${date}`;
      if (sent(key)) continue;
      const res = regionHail(date, r, { minIn: min, minProb });
      if (!res) continue;
      hits.push({ r, ...res, key });
    }
    if (!hits.length) continue;
    hits.forEach(h => markSent(h.key));
    const maxIn = Math.max(...hits.map(h => h.maxIn));
    const pushedT = await push.sendToUser(user._id, {
      title: `Hail in your territory: up to ${inch(maxIn)}`,
      body: `${hits.map(h => h.r.name).slice(0, 3).join(', ')} on ${fmtDate(date)}. Tap to see the swath.`,
      url: `/hailmap?date=${date}`, tag: `rg-${date}`,
    });
    logAlert({ type: 'Territory', email: user.email, detail: `${hits.map(h => h.r.name).slice(0, 3).join(', ')} · ${fmtDate(date)}`, maxIn, phones: pushedT, emailed: s.alertEmail !== false });
    if (s.alertEmail === false) continue;
    const body = hits.map(regionHtml).join('');
    await sendMail({
      to: user.email,
      subject: `Hail in your territory: up to ${inch(Math.max(...hits.map(h => h.maxIn)))} on ${fmtDate(date)}`,
      html: layout(`Territory alert: ${fmtDate(date)}`, `${body}
        <p><a href="${baseUrl()}/hailmap?date=${date}" style="background:#172235;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">View the hail swath</a>
        &nbsp; <a href="${baseUrl()}/leads?date=${date}">Build a lead list</a></p>
        <p style="color:#5b6a80;font-size:13px">Severe hail probability is the National Weather Service radar hail algorithm's chance of 1"+ hail for storm cells in the area.</p>`),
    });
    emails++;
  }
  return { emails };
}

/**
 * Hail inside one circle on one day, or null when nothing meets the
 * thresholds. `minProb` only filters when the radar hail-algorithm data for
 * the day is loaded (otherwise radar size alone decides).
 */
function regionHail(date, r, { minIn = 1, minProb = 0 } = {}) {
  const radius = Math.max(1, Math.min(250, +r.radius || 50));
  const dLat = radius / 69, dLon = radius / (69 * Math.cos(r.lat * Math.PI / 180));
  const cells = mesh.cellsForDay(date, r.lon - dLon, r.lat - dLat, r.lon + dLon, r.lat + dLat)
    .filter(([la, lo, v]) => v >= minIn && geo.distanceMiles(r.lat, r.lon, (la + 0.5) / 100, (lo + 0.5) / 100) <= radius);
  if (!cells.length) return null;
  const sig = hailsig.nearPoint(date, r.lat, r.lon, radius, { minProb: Math.max(minProb, 50) });
  if (minProb && sig && sig.maxSevProb < minProb) return null;
  let nearestMi = Infinity;
  for (const [la, lo] of cells) nearestMi = Math.min(nearestMi, geo.distanceMiles(r.lat, r.lon, (la + 0.5) / 100, (lo + 0.5) / 100));
  const maxIn = cells.reduce((m, c) => Math.max(m, c[2]), 0);
  const { cities } = places.affectedBy(cells, { minIn });
  return { maxIn, cities: cities.slice(0, 8), nearestMi: Math.round(nearestMi * 10) / 10, radius, sig };
}

function regionHtml(h) {
  const sig = h.sig && h.sig.maxSevProb ? ` Highest severe hail probability: <strong>${h.sig.maxSevProb}%</strong>${h.sig.count ? ` (${h.sig.count} radar hail detection${h.sig.count === 1 ? '' : 's'} at 50%+)` : ''}.` : '';
  return `<p><strong>${escapeHtml(h.r.name)}</strong> (${h.radius} mi): radar estimated up to <strong>${inch(h.maxIn)} (${sizeName(h.maxIn)})</strong>, nearest ${h.nearestMi} mi from the center.${sig}${h.cities.length ? `<br>Areas hit: ${h.cities.map(c => `${escapeHtml(c.name)} (${inch(c.maxIn)})`).join(', ')}` : ''}</p>`;
}

// ── 3. Free alert subscribers ───────────────────────────────────────────────
async function checkFreeSubscribers(date, freeAlertOps) {
  const { buildRecap, unsubHeaders } = require('./recaps');
  const subs = await freeAlertOps.getActive();
  let emails = 0;
  for (const s of subs) {
    const key = `fa:${s._id}:${date}`;
    if (sent(key)) continue;
    const unsub = `${baseUrl()}/alerts/unsubscribe?token=${s.token}`;
    const recap = buildRecap(date, s.lat, s.lon, {
      label: s.label, radiusMi: s.radiusMi || 25, minIn: s.minIn || 1, audience: 'free', unsubUrl: unsub,
    });
    if (!recap) continue;
    markSent(key);
    await sendMail({ to: s.email, subject: recap.subject, html: recap.html, text: recap.text, headers: unsubHeaders(unsub) });
    emails++;
    await new Promise(r => setTimeout(r, 300));
  }
  return { emails };
}

// ── 4. NWS warnings (heads-up before hail arrives) ──────────────────────────
function pointInPolygon(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function polygonRings(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return [geom.coordinates[0]];
  if (geom.type === 'MultiPolygon') return geom.coordinates.map(p => p[0]);
  return [];
}
function circleTouchesRings(lat, lon, radiusMi, rings) {
  for (const ring of rings) {
    if (pointInPolygon(lat, lon, ring)) return true;
    if (ring.some(([x, y]) => geo.distanceMiles(lat, lon, y, x) <= radiusMi)) return true;
  }
  return false;
}

async function fetchWarnings() {
  const r = await axios.get('https://api.weather.gov/alerts/active', {
    params: { event: 'Severe Thunderstorm Warning,Tornado Warning', status: 'actual' },
    headers: { 'User-Agent': 'StormCheckPro/2.0 (stormcheckpro.thepublicadjustertx.com)', Accept: 'application/geo+json' },
    timeout: 15000,
  });
  return (r.data.features || []).map(f => {
    const p = f.properties || {};
    const prm = p.parameters || {};
    return {
      id: p.id, event: p.event, headline: p.headline, areaDesc: p.areaDesc, sent: p.sent || null,
      expires: p.expires, rings: polygonRings(f.geometry),
      maxHailIn: parseFloat((prm.maxHailSize || [])[0]) || 0,
      maxWindMph: parseFloat(String((prm.maxWindGust || [])[0] || '').replace(/[^0-9.]/g, '')) || 0,
    };
  }).filter(w => w.rings.length);
}

async function checkWarnings(db, tierFeatures) {
  const { userOps, alertSettingsOps, watchlistOps } = db;
  let warnings;
  try { warnings = await fetchWarnings(); } catch (e) { return { emails: 0, ok: false, error: e.message }; }
  const polled = { ok: true, active: warnings.length, newest: warnings.reduce((m, w) => (w.sent && w.sent > m ? w.sent : m), null) };
  warnings = warnings.filter(w => w.maxHailIn >= 1 || w.event === 'Tornado Warning');
  if (!warnings.length) return { emails: 0, ...polled };
  const users = (await userOps.getAll()).filter(u => tierFeatures(u.tier).predictive);
  let emails = 0;
  for (const user of users) {
    const s = await alertSettingsOps.get(user._id);
    const contacts = (await watchlistOps.getForUser(user._id)).filter(c => c.lat != null);
    const lines = [];
    const pushes = [];
    for (const w of warnings) {
      const key = `wn:${user._id}:${w.id}`;
      if (sent(key)) continue;
      const inside = contacts.filter(c => circleTouchesRings(c.lat, c.lon, 0, w.rings));
      const regions = (s.regions || []).filter(r => circleTouchesRings(r.lat, r.lon, r.radius, w.rings));
      if (!inside.length && !regions.length) continue;
      markSent(key);
      pushes.push({
        title: `${w.event}${w.maxHailIn ? `: hail up to ${inch(w.maxHailIn)}` : ''}`,
        body: `${inside.length ? `${inside.length} of your propert${inside.length === 1 ? 'y is' : 'ies are'} in the warning` : `Covers ${regions.map(r => r.name).slice(0, 2).join(', ')}`}. Until ${new Date(w.expires).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago', timeZoneName: 'short' })}.`,
        url: '/storms', tag: `wn-${w.id}`,
      });
      lines.push(`<p><strong>${escapeHtml(w.event)}</strong>${w.maxHailIn ? `: hail up to <strong>${inch(w.maxHailIn)}</strong>` : ''}${w.maxWindMph ? `, gusts to ${w.maxWindMph} mph` : ''}<br>
        <span style="color:#5b6a80">${escapeHtml(w.areaDesc)} · until ${new Date(w.expires).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}</span><br>
        ${inside.length ? `Properties in the warning: ${inside.slice(0, 15).map(c => escapeHtml(c.name)).join(', ')}${inside.length > 15 ? ` and ${inside.length - 15} more` : ''}<br>` : ''}
        ${regions.length ? `Territories: ${regions.map(r => escapeHtml(r.name)).join(', ')}` : ''}</p>`);
    }
    if (!lines.length) continue;
    let pushedW = 0;
    for (const p of pushes) pushedW += await push.sendToUser(user._id, p);
    logAlert({ type: 'NWS warning', email: user.email, detail: pushes.map(p => p.title).join('; ').slice(0, 160), maxIn: 0, phones: pushedW, emailed: s.alertEmail !== false });
    if (s.alertEmail === false) continue;
    await sendMail({
      to: user.email,
      subject: 'Hail warning issued for your properties',
      html: layout('Storm heads-up from the National Weather Service', lines.join('') +
        '<p style="color:#5b6a80">Warnings are forecasts. Check the radar swath after the storm to confirm what fell.</p>'),
    });
    emails++;
  }
  return { emails, ...polled };
}

const ledgerApi = { sent, markSent, log: logAlert };

module.exports = { retryFailedEmails, resendPortfolio, queueRetry, ledgerApi, recentAlerts, portfolioEmail, regionHail, matchPoint, checkPortfolio, checkRegions, checkFreeSubscribers, checkWarnings, fetchWarnings, _pointInPolygon: pointInPolygon };
