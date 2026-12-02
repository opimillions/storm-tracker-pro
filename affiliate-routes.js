/**
 * Affiliate Routes — StormCheck Pro
 * Handles affiliate registration, dashboard, tracking, and admin management
 */
const path = require('path');
const { buildAffiliateReport, stripePaidFor } = require('./lib/affiliate-report');

// Real earnings for one or all affiliates (signups + actual Stripe payments).
async function report(affiliateOps, AFFILIATE_COMMISSION, only) {
  const db = require('./db');
  const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;
  const all = only ? [only] : await affiliateOps.getAll();
  const users = await db.userOps.getAll();
  const holdDays = parseInt(process.env.AFFILIATE_HOLD_DAYS, 10) >= 0 ? parseInt(process.env.AFFILIATE_HOLD_DAYS, 10) : 60;
  return buildAffiliateReport({ affiliates: all, users, rate: AFFILIATE_COMMISSION, paidFor: id => stripePaidFor(stripe, id), holdDays });
}

module.exports = function(app, { requireAuth, requireAdmin, affiliateOps, AFFILIATE_COMMISSION }) {

  // Affiliate dashboard page
  app.get('/affiliate', requireAuth, (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'affiliate.html'));
  });

  // Get my affiliate info
  app.get('/api/affiliate/me', requireAuth, async (req, res) => {
    let aff = await affiliateOps.findByUserId(req.user._id);
    if (aff) {
      try {
        const r = (await report(affiliateOps, AFFILIATE_COMMISSION, aff)).affiliates[0];
        aff = { ...aff, totalReferrals: r.signups, activeReferrals: r.payingNow, totalEarned: r.commission, pendingPayout: Math.max(0, r.owed), onHold: r.onHold, nextRelease: r.nextRelease };
      } catch (e) { console.error('[affiliate] earnings', e.message); }
    }
    res.json({ affiliate: aff, commissionRate: AFFILIATE_COMMISSION });
  });

  // Apply to become an affiliate
  app.post('/api/affiliate/apply', requireAuth, async (req, res) => {
    const existing = await affiliateOps.findByUserId(req.user._id);
    if (existing) return res.json({ affiliate: existing });
    try {
      const aff = await affiliateOps.create(req.user._id, req.user.name, req.user.email);
      res.json({ success: true, affiliate: aff });
    } catch (err) {
      res.status(500).json({ error: 'Failed to create affiliate account. ' + err.message });
    }
  });

  // Admin: get all affiliates
  app.get('/api/admin/affiliates', requireAuth, requireAdmin, async (req, res) => {
    const all = await affiliateOps.getAll();
    const stats = await affiliateOps.getStats();
    res.json({ affiliates: all, stats });
  });

  // Admin: approve/disable affiliate
  app.patch('/api/admin/affiliates/:code', requireAuth, requireAdmin, async (req, res) => {
    await affiliateOps.setEnabled(req.params.code, !!(req.body && req.body.enabled));
    res.json({ success: true });
  });

  // Admin: who signed up under each link, what they paid, commission earned and owed.
  app.get('/api/admin/affiliate-report', requireAuth, requireAdmin, async (req, res) => {
    try { res.json(await report(affiliateOps, AFFILIATE_COMMISSION)); }
    catch (e) { console.error('[affiliate-report]', e.message); res.status(500).json({ error: 'Could not build the report: ' + e.message }); }
  });

  app.get('/api/admin/affiliate-report.csv', requireAuth, requireAdmin, async (req, res) => {
    try {
      const r = await report(affiliateOps, AFFILIATE_COMMISSION);
      const d = v => { if (!v) return ''; const [y, m, dd] = String(v).slice(0, 10).split('-'); return `${m}-${dd}-${y}`; };
      const safe = v => { const s = v == null ? '' : String(v); return /^[=+\-@\t\r]/.test(s) ? "'" + s : s; };
      const rows = [['Affiliate', 'Code', 'Affiliate Email', 'Client', 'Client Email', 'Company', 'Signed Up', 'Plan', 'Status', 'Client Paid ($)', 'Commission ($)', 'On 60-Day Hold ($)', 'Affiliate Total Owed ($)']];
      for (const a of r.affiliates) {
        if (!a.referrals.length) rows.push([a.name, a.code, a.email, '(no sign-ups yet)', '', '', '', '', '', 0, 0, 0, a.owed]);
        for (const c of a.referrals) rows.push([a.name, a.code, a.email, c.name, c.email, c.company, d(c.joined), c.plan, c.status, c.paid.toFixed(2), c.commission.toFixed(2), c.onHold.toFixed(2), a.owed.toFixed(2)]);
      }
      const { toCsv } = require('./lib/csv');
      res.set('Content-Type', 'text/csv; charset=utf-8');
      const t = new Date(); const stamp = `${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}-${t.getFullYear()}`;
      res.set('Content-Disposition', `attachment; filename="affiliate-report-${stamp}.csv"`);
      res.send('\ufeff' + toCsv(rows.map(row => row.map(safe))));
    } catch (e) { res.status(500).send('Could not build the report: ' + e.message); }
  });

  // Admin: record money sent to an affiliate (lowers what's owed).
  app.post('/api/admin/affiliates/:code/payout', requireAuth, requireAdmin, async (req, res) => {
    const amount = parseFloat(req.body && req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) return res.status(400).json({ error: 'Enter the amount paid.' });
    const aff = await affiliateOps.findByCode(req.params.code) || (await affiliateOps.getAll()).find(a => a.code === String(req.params.code).toUpperCase());
    if (!aff) return res.status(404).json({ error: 'Affiliate not found.' });
    const entry = await affiliateOps.recordPayout(aff.code, amount, req.body.note, req.user.email);
    res.json({ success: true, payout: entry });
  });

  // Track referral link click (called from landing page JS when ?ref= is in URL)
  app.get('/api/ref/:code', async (req, res) => {
    const code = req.params.code.toUpperCase();
    const aff = await affiliateOps.findByCode(code);
    if (aff) {
      res.cookie('ref', code, { maxAge: 30*24*60*60*1000, httpOnly: false, path: '/' });
    }
    // ?plan=pro&billing=year sends them on to Stripe checkout right after sign-up.
    const plan = ['choose', 'starter', 'pro', 'team', 'enterprise'].includes(String(req.query.plan || '').toLowerCase()) ? String(req.query.plan).toLowerCase() : null;
    const billing = req.query.billing === 'year' ? 'year' : 'month';
    res.redirect('/register' + (plan ? `?plan=${plan}&billing=${billing}` : ''));
  });
};
