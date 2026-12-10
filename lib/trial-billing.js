/**
 * 10-day free trial with a card up front, the trial-ending reminder, and
 * self-serve cancellation (with a call option and exit feedback).
 *
 * - A person's first subscription gets TRIAL_DAYS free (default 10). Stripe
 *   holds the card and charges it when the trial ends unless they cancel.
 * - Stripe sends `customer.subscription.trial_will_end` 3 days before the end;
 *   we email the date, the amount and how to cancel.
 * - Cancelling from Settings sets cancel_at_period_end: in a trial that means
 *   no charge at all; on a paid plan, access runs to the end of the period.
 */
const mailer = require('./mailer');

const PHONE = process.env.SUPPORT_PHONE || '(817) 618-9884';
const trialDays = (env = process.env) => {
  const n = parseInt(env.TRIAL_DAYS, 10);
  return Number.isFinite(n) && n >= 0 && n <= 60 ? n : 10;
};

// Only a first subscription gets the free trial.
function eligibleForTrial(user) {
  return !!user && !user.trialStartedAt && !user.stripeSubscriptionId && !['admin', 'client', 'partner'].includes(user.tier);
}

const money = cents => '$' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
const mdY = d => { const x = new Date(d); return `${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}-${x.getFullYear()}`; };
const PLAN = { starter: 'Starter', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' };

function subPrice(sub) {
  const it = sub && sub.items && sub.items.data && sub.items.data[0];
  const p = it && it.price;
  if (!p || p.unit_amount == null) return null;
  return { amount: p.unit_amount, interval: (p.recurring && p.recurring.interval) || 'month' };
}

async function sendTrialEndingEmail(user, sub, base) {
  if (!user || !user.email || !mailer.isConfigured()) return false;
  const when = sub.trial_end ? mdY(sub.trial_end * 1000) : 'soon';
  const price = subPrice(sub);
  const amount = price ? `${money(price.amount)} per ${price.interval}` : 'your plan price';
  await mailer.sendMail({
    to: user.email,
    subject: `Your StormCheck Pro trial ends ${when}`,
    html: mailer.layout('Your free trial ends soon', `
      <p>Hi ${mailer.escapeHtml(user.name || 'there')},</p>
      <p>Your 10-day free trial of StormCheck Pro ends on <strong>${when}</strong>. On that day your card will be charged <strong>${amount}</strong>, and your plan continues month to month.</p>
      <p>Want to keep it? You don't need to do anything.</p>
      <p>Not for you? Cancel before ${when} and you won't be charged: go to <a href="${base}/settings#billing">Settings → Plan &amp; billing</a> and tap <strong>Cancel subscription</strong>, or call us at <strong>${PHONE}</strong>.</p>`),
  });
  return true;
}

async function sendCancelConfirmation(user, endsAt, inTrial) {
  if (!user || !user.email || !mailer.isConfigured()) return;
  await mailer.sendMail({
    to: user.email,
    subject: 'Your StormCheck Pro subscription is canceled',
    html: mailer.layout('Subscription canceled', `
      <p>Hi ${mailer.escapeHtml(user.name || 'there')},</p>
      <p>Your subscription is canceled. ${inTrial ? 'You will not be charged.' : 'You will not be charged again.'} You keep access until <strong>${mdY(endsAt)}</strong>.</p>
      <p>Changed your mind? Go to Settings → Plan &amp; billing and tap <strong>Keep my subscription</strong> before then, or call ${PHONE}.</p>`),
  });
}

async function sendFeedbackToOwner(user, fb) {
  const to = process.env.ADMIN_EMAIL;
  if (!to || !mailer.isConfigured()) return;
  const e = mailer.escapeHtml;
  await mailer.sendMail({
    to,
    subject: `Cancellation: ${user.email}${fb.wantsCall ? ' (wants a call)' : ''}`,
    html: mailer.layout('A customer canceled', `
      <p><strong>${e(user.name || '')}</strong> · ${e(user.email)}${user.phone ? ' · ' + e(user.phone) : ''}${user.company ? ' · ' + e(user.company) : ''}</p>
      <p>Plan: ${e(PLAN[user.tier] || user.tier)} · Status: ${e(user.subscriptionStatus || '')}</p>
      <p><strong>Reason:</strong> ${e(fb.reason || 'none given')}</p>
      ${fb.comments ? `<p><strong>Comments:</strong> ${e(fb.comments)}</p>` : ''}
      ${fb.wantsCall ? `<p><strong>They asked for a call back${fb.callPhone ? ' at ' + e(fb.callPhone) : ''}.</strong></p>` : ''}`),
  });
}

const REASONS = ['Too expensive', 'Not enough storms in my area right now', 'Missing a feature I need', 'Hard to use', 'Using another hail service', 'Only needed it for one job', 'Other'];

/**
 * routes(app, { requireAuth, db, stripeFactory })
 *  POST /api/billing/cancel   { reason, comments, wantsCall, callPhone, feedbackOnly }
 *  POST /api/billing/resume
 *  GET  /api/billing/status
 */
function routes(app, { requireAuth, db, stripeFactory }) {
  const { userOps } = db;
  const stripe = () => stripeFactory();

  app.get('/api/billing/status', requireAuth, async (req, res) => {
    const u = req.user;
    const out = { tier: u.tier, status: u.subscriptionStatus || null, hasSubscription: !!u.stripeSubscriptionId, phone: PHONE, reasons: REASONS };
    if (u.stripeSubscriptionId && process.env.STRIPE_SECRET_KEY) {
      try {
        const sub = await stripe().subscriptions.retrieve(u.stripeSubscriptionId);
        const price = subPrice(sub);
        Object.assign(out, {
          status: sub.status,
          trialEnd: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
          periodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
          cancelAtPeriodEnd: !!sub.cancel_at_period_end,
          price: price ? `${money(price.amount)}/${price.interval === 'year' ? 'yr' : 'mo'}` : null,
        });
      } catch (e) { out.error = 'Could not load billing details right now.'; }
    }
    res.json(out);
  });

  app.post('/api/billing/cancel', requireAuth, async (req, res) => {
    const u = req.user, b = req.body || {};
    const fb = {
      reason: REASONS.includes(b.reason) ? b.reason : null,
      comments: typeof b.comments === 'string' ? b.comments.trim().slice(0, 2000) : '',
      wantsCall: !!b.wantsCall,
      callPhone: typeof b.callPhone === 'string' ? b.callPhone.trim().slice(0, 40) : '',
      at: new Date().toISOString(),
    };
    const history = Array.isArray(u.cancelFeedback) ? u.cancelFeedback.slice(-9) : [];
    await userOps.update(u._id, { cancelFeedback: [...history, { ...fb, feedbackOnly: !!b.feedbackOnly }] });
    sendFeedbackToOwner(u, fb).catch(e => console.error('[cancel] feedback email', e.message));
    if (b.feedbackOnly) return res.json({ success: true, feedbackOnly: true });
    if (!u.stripeSubscriptionId) return res.status(400).json({ error: `No active subscription to cancel. Questions? Call ${PHONE}.` });
    try {
      const sub = await stripe().subscriptions.update(u.stripeSubscriptionId, { cancel_at_period_end: true });
      const endsAt = new Date((sub.trial_end && sub.status === 'trialing' ? sub.trial_end : sub.current_period_end) * 1000).toISOString();
      await userOps.update(u._id, { cancelAt: endsAt });
      sendCancelConfirmation(u, endsAt, sub.status === 'trialing').catch(e => console.error('[cancel] confirm email', e.message));
      res.json({ success: true, endsAt, inTrial: sub.status === 'trialing' });
    } catch (e) {
      console.error('[cancel] stripe', e.message);
      res.status(502).json({ error: `We couldn't cancel online just now. Please try again or call ${PHONE} and we'll cancel it for you.` });
    }
  });

  app.post('/api/billing/resume', requireAuth, async (req, res) => {
    const u = req.user;
    if (!u.stripeSubscriptionId) return res.status(400).json({ error: 'No subscription found.' });
    try {
      await stripe().subscriptions.update(u.stripeSubscriptionId, { cancel_at_period_end: false });
      await userOps.update(u._id, { cancelAt: null });
      res.json({ success: true });
    } catch (e) {
      res.status(502).json({ error: `Couldn't update your subscription. Call ${PHONE}.` });
    }
  });
}

module.exports = { routes, trialDays, eligibleForTrial, sendTrialEndingEmail, subPrice, REASONS, PHONE, mdY, money };
