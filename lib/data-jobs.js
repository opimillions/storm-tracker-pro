/**
 * Background data jobs: keeps the radar, NCEI and SPC stores current, builds
 * storm summaries and sends alerts.
 *
 * Environment:
 *   DATA_JOBS=off             disable everything (local dev / tests)
 *   MESH_BACKFILL_FROM=YYYY-MM-DD   oldest radar day to backfill (default 2020-10-15,
 *                             the start of NOAA's AWS archive; IEM goes back to 2014-10-01)
 *   NCEI_FROM_YEAR=1996       oldest NCEI year to ingest
 *   RETENTION_YEARS=5         storm data older than this is deleted and never
 *                             backfilled; it overrides the two settings above
 */
const fs = require('fs');
const cron = require('node-cron');
const { dataPath } = require('./paths');
const { decodeGrib2 } = require('./grib2');
const mrms = require('./mrms-source');
const mesh = require('./mesh-store');
const ncei = require('./ncei-store');
const spc = require('./spc-store');
const stormDays = require('./storm-days');
const alerts = require('./alerts');
const retention = require('./retention');
const hailsig = require('./hailsig-store');
const recaps = require('./recaps');

const status = { mesh: {}, ncei: {}, spc: {}, hailsig: {}, startedAt: null, log: [] };

// Last attempt / success / error for each scheduled job, read by the pipeline monitor.
const runs = {};
// Portfolio alert runs per storm day: when, how many properties checked/hit/emailed.
const portfolioRuns = {};
async function runPortfolio(date, why) {
  const at = new Date().toISOString();
  try {
    const r = await alerts.checkPortfolio(date, ctx.db);
    const prev = portfolioRuns[date] || {};
    portfolioRuns[date] = { at, why, checked: r.checked, hits: (prev.hits || 0) + (r.hits || 0), emails: (prev.emails || 0) + (r.emails || 0), properties: r.properties, error: null, radarRunAt: why === 'radar' ? at : prev.radarRunAt || null };
    const keep = Object.keys(portfolioRuns).sort().slice(0, -10); for (const k of keep) delete portfolioRuns[k];
    return r;
  } catch (e) {
    portfolioRuns[date] = { ...(portfolioRuns[date] || {}), at, why, error: e.message };
    throw e;
  }
}
async function track(name, fn) {
  const r = runs[name] || (runs[name] = {});
  r.lastAttempt = new Date().toISOString();
  r.running = true;
  try {
    const out = await fn();
    if (out && out.ok === false) { r.lastError = out.error || 'failed'; r.lastErrorAt = r.lastAttempt; }
    else { r.lastSuccess = r.lastAttempt; r.lastError = null; }
    r.lastResult = out && typeof out === 'object' ? Object.fromEntries(Object.entries(out).filter(([, v]) => typeof v !== 'object' || v === null)) : null;
    return out;
  } catch (e) {
    r.lastError = e.message; r.lastErrorAt = r.lastAttempt;
    throw e;
  } finally { r.running = false; }
}
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log('[data]', msg);
  status.log.push(line);
  if (status.log.length > 200) status.log.shift();
}

const FAIL_FILE = () => dataPath('mesh', 'failures.json');
let failures = null;
function failed(date) {
  if (!failures) { try { failures = JSON.parse(fs.readFileSync(FAIL_FILE(), 'utf8')); } catch { failures = {}; } }
  return failures[date] && Date.now() - failures[date] < 7 * 86400000;
}
function markFailed(date) { failed(date); failures[date] = Date.now(); fs.writeFileSync(FAIL_FILE(), JSON.stringify(failures)); }

const ds = d => d.toISOString().slice(0, 10);
const lastCompleteDay = () => ds(new Date(Date.now() - 36 * 3600000 - 30 * 60000)); // file for D posts ~12:10Z on D+1

let ctx = null; // { db, tierFeatures, freeAlertOps }

async function ingestMeshDay(date, { force = false, runAlerts = false } = {}) {
  if (mesh.hasDay(date) && !force) return { skipped: true };
  const { buffer, source } = await mrms.fetchDailyMesh(date);
  const grid = decodeGrib2(buffer, { minValue: mesh.MIN_MM });
  const res = mesh.ingestGrid(date, grid, { force, source });
  stormDays.summarize(date);
  if (runAlerts && ctx) await afterRadarDay(date);
  return res;
}

async function afterRadarDay(date) {
  // Radar hail-algorithm probabilities for the day (used in alerts and recaps).
  try { await hailsig.ensureConvectiveDay(date); } catch (e) { log(`hail signatures ${date} not ready: ${e.message}`); }
  try {
    const a = await runPortfolio(date, 'radar');
    const b = await alerts.checkRegions(date, ctx.db);
    const c = ctx.freeAlertOps ? await alerts.checkFreeSubscribers(date, ctx.freeAlertOps) : { emails: 0 };
    log(`alerts ${date}: portfolio ${a.emails}, territory ${b.emails}, free ${c.emails}`);
  } catch (e) { log(`alerts ${date} error: ${e.message}`); }
  try {
    const r = await recaps.autoSend(date, ctx.db);
    if (r && r.sent) log(`storm recap ${date}: ${r.sent} emails`);
  } catch (e) { log(`storm recap ${date} error: ${e.message}`); }
}

/**
 * Hail-algorithm probabilities for past storm days (radar days with 1"+ hail),
 * newest first. Also re-checks recent days until NCEI's archive is final.
 */
let sigBackfilling = false;
async function backfillHailsig({ limit = Infinity } = {}) {
  if (sigBackfilling) return;
  sigBackfilling = true;
  let n = 0, failed = 0;
  try {
    const cutoff = retention.cutoffDate();
    const days = mesh.ingestedDays().reverse()
      .filter(d => (!cutoff || d >= cutoff) && ((mesh.dayInfo(d) || {}).maxIn || 0) >= 1);
    for (const date of days) {
      if (n >= limit) break;
      try {
        const r = await hailsig.ensureConvectiveDay(date);
        if (r.length) { n++; await new Promise(res => setTimeout(res, 1500)); }
        failed = 0;
      } catch (e) {
        log(`hail signatures ${date} failed: ${e.message}`);
        if (++failed >= 5) { log('hail signature backfill paused after repeated errors'); break; }
        await new Promise(res => setTimeout(res, 30000));
      }
    }
    if (n) log(`hail signatures: ${n} storm days updated`);
  } finally { sigBackfilling = false; status.hailsig = hailsig.coverage(); }
}

/** Newest-first radar backfill, one day at a time, until `from`. */
let backfilling = false;
async function backfillMesh(from) {
  if (backfilling) return;
  backfilling = true;
  try {
    let d = new Date(lastCompleteDay() + 'T00:00:00Z');
    const stop = new Date(from + 'T00:00:00Z');
    let n = 0;
    while (d >= stop) {
      const date = ds(d);
      if (!mesh.hasDay(date) && !failed(date)) {
        try {
          const r = await ingestMeshDay(date);
          n++;
          if (n % 25 === 0 || r.cells > 50000) log(`MESH ${date}: ${r.cells} cells, max ${r.maxIn}" (${n} days this run)`);
        } catch (e) { markFailed(date); log(`MESH ${date} failed: ${e.message}`); }
        await new Promise(r => setTimeout(r, 1500));
      }
      d = new Date(d.getTime() - 86400000);
    }
    log(`MESH backfill complete to ${from} (${n} new days)`);
  } finally { backfilling = false; status.mesh = mesh.coverage(); }
}

async function refreshRecentMesh() {
  const notReady = [];
  for (let i = 0; i < 4; i++) {
    const date = ds(new Date(Date.parse(lastCompleteDay() + 'T00:00:00Z') - i * 86400000));
    if (mesh.hasDay(date)) continue;
    try {
      const r = await ingestMeshDay(date, { runAlerts: true });
      log(`MESH ${date}: ${r.cells} cells, max ${r.maxIn}"`);
    } catch (e) { log(`MESH ${date} not ready: ${e.message}`); notReady.push(`${date}: ${e.message}`); }
  }
  status.mesh = mesh.coverage();
  return { checkedThrough: lastCompleteDay(), notReady: notReady.join(' | ') || null };
}

async function refreshSpc() {
  const r = await spc.sync({ backDays: 2, concurrency: 2 });
  status.spc = { ...spc.coverage(), lastRefresh: new Date().toISOString(), ...r };
  if (r.failed && !r.done) return { ok: false, error: `all ${r.failed} SPC day fetches failed`, ...r };
  if (ctx) {
    // Ground reports can confirm a portfolio hit before the radar day file posts.
    for (const date of spc.recentDays(2)) {
      try { await runPortfolio(date, 'ground'); } catch (e) { log(`portfolio ${date}: ${e.message}`); }
    }
  }
  return r;
}

async function syncNcei() {
  try {
    const cutoff = retention.cutoffDate();
    const fromYear = Math.max(parseInt(process.env.NCEI_FROM_YEAR || '1996', 10), cutoff ? +cutoff.slice(0, 4) : 0);
    const done = await ncei.syncAll({ fromYear, minDate: cutoff, log });
    status.ncei = { ...ncei.coverage(), lastSync: new Date().toISOString(), updatedYears: done.map(d => d.year) };
    return { updatedYears: done.map(d => d.year).join(',') || null };
  } catch (e) { log(`NCEI sync failed: ${e.message}`); return { ok: false, error: e.message }; }
}

/** Daily retention pass; drops in-memory copies of what it deleted. */
function pruneOld() {
  const r = retention.prune({ log });
  if (r.cutoff) { mesh._resetCache(); ncei._resetCache(); stormDays._resetCache(); hailsig._resetCache(); }
  return r;
}
const meshBackfillFrom = () => retention.laterDate(process.env.MESH_BACKFILL_FROM || '2020-10-15', retention.cutoffDate());

function start(context) {
  ctx = context;
  status.startedAt = new Date().toISOString();
  spc.loadFromDisk();
  status.mesh = mesh.coverage(); status.ncei = ncei.coverage(); status.spc = spc.coverage();
  if (process.env.DATA_JOBS === 'off') { log('Data jobs disabled (DATA_JOBS=off)'); return; }

  // Every 15 min: SPC reports for today/yesterday + portfolio check.
  cron.schedule('*/15 * * * *', () => track('spc', refreshSpc).catch(e => log('SPC refresh: ' + e.message)));
  // Every 5 min: NWS warnings heads-up for paid plans.
  cron.schedule('*/5 * * * *', () => track('warnings', () => alerts.checkWarnings(ctx.db, ctx.tierFeatures)).catch(e => log('warnings: ' + e.message)));
  // 7:15 am and 11:45 am Central: SPC severe weather outlook heads-up (today + tomorrow).
  // SPC updates Day 1 at ~7 am CT and Day 2 at ~noon CT.
  const outlook = () => track('outlook', () => require('./outlook-alerts').checkOutlooks(ctx.db, ctx.tierFeatures, { ledger: alerts.ledgerApi })).catch(e => log('outlook: ' + e.message));
  cron.schedule('15 7 * * *', outlook, { timezone: 'America/Chicago' });
  cron.schedule('45 11 * * *', outlook, { timezone: 'America/Chicago' });
  // Hourly at :25: pick up new radar days (posts shortly after 12Z).
  cron.schedule('25 * * * *', () => track('mesh', refreshRecentMesh).catch(e => log('MESH refresh: ' + e.message)));
  // Sundays 08:00 UTC: NCEI revisions and new months.
  cron.schedule('0 8 * * 0', () => track('ncei', syncNcei));
  // Daily 16:40 UTC: hail-algorithm probabilities for recent storm days.
  cron.schedule('40 16 * * *', () => track('hailsig', () => backfillHailsig({ limit: 10 })).catch(e => log('hail signatures: ' + e.message)));
  // Hourly at :50: retry storm-alert emails that failed to send.
  cron.schedule('50 * * * *', () => track('emailRetry', () => alerts.retryFailedEmails()).catch(e => log('email retry: ' + e.message)));
  // One-time resend of portfolio alert emails for listed storm days (RESEND_PORTFOLIO_DATES=2026-12-13,...).
  // Each owner gets it once per day; safe to leave set.
  const resendDates = String(process.env.RESEND_PORTFOLIO_DATES || '').split(',').map(s => s.trim()).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (resendDates.length) setTimeout(async () => {
    for (const d of resendDates) {
      try { const r = await alerts.resendPortfolio(d, ctx.db); log(`resend portfolio ${d}: ${r.emails} emailed, ${r.properties} properties, ${r.skipped} skipped`); }
      catch (e) { log(`resend portfolio ${d}: ${e.message}`); }
    }
  }, 60000);
  // Daily 07:10 UTC: delete storm data older than the retention window.
  cron.schedule('10 7 * * *', () => { try { pruneOld(); } catch (e) { log('Retention: ' + e.message); } });

  // Startup: fill gaps in the background, most useful data first.
  setTimeout(async () => {
    try { await track('spc', () => spc.sync({ backDays: 30, concurrency: 4, log })); } catch (e) { log('SPC startup: ' + e.message); }
    await track('mesh', refreshRecentMesh).catch(e => log('MESH startup: ' + e.message));
    if (!ncei.coverage().lastYear) await track('ncei', syncNcei);
    spc.sync({ backDays: 730, concurrency: 2, log }).then(r => log(`SPC backfill: ${r.done} days`)).catch(() => {});
    backfillMesh(meshBackfillFrom())
      .catch(e => log('MESH backfill: ' + e.message))
      .then(() => backfillHailsig())
      .catch(e => log('hail signature backfill: ' + e.message));
  }, 5000);
}

function getStatus() {
  return { ...status, mesh: mesh.coverage(), ncei: ncei.coverage(), spc: spc.coverage(), hailsig: hailsig.coverage(), backfilling, sigBackfilling };
}

const getRuns = () => JSON.parse(JSON.stringify(runs));
const getPortfolioRuns = () => JSON.parse(JSON.stringify(portfolioRuns));
const jobsEnabled = () => process.env.DATA_JOBS !== 'off';

module.exports = { start, getStatus, getRuns, getPortfolioRuns, _runPortfolio: runPortfolio, _setCtx: c => { ctx = c; }, jobsEnabled, lastCompleteDay, _track: track, ingestMeshDay, backfillMesh, backfillHailsig, syncNcei, refreshSpc, afterRadarDay, pruneOld };
