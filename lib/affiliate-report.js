/**
 * Affiliate earnings report, built from the real records rather than running
 * totals: who signed up under each code (users.referredBy) and what those
 * customers actually paid in Stripe. Commission = rate x amount paid on every
 * paid invoice (20% recurring), so renewals, yearly plans, discounts and
 * cancellations all come out right. Owed = commission - payouts recorded.
 */
const round2 = n => Math.round(n * 100) / 100;

// Total paid (dollars) per Stripe customer, from paid invoices minus refunds.
async function stripePaidFor(stripe, customerId) {
  if (!stripe || !customerId) return { paid: 0, payments: 0 };
  let cents = 0, payments = 0;
  for await (const inv of stripe.invoices.list({ customer: customerId, status: 'paid', limit: 100, expand: ['data.charge'] })) {
    const refunded = (inv.charge && typeof inv.charge === 'object' && inv.charge.amount_refunded) || 0;
    const net = (inv.amount_paid || 0) - refunded;
    if (net > 0) { cents += net; payments++; }
  }
  return { paid: cents / 100, payments };
}

async function buildAffiliateReport({ affiliates, users, rate, paidFor }) {
  const byCode = new Map();
  for (const u of users) if (u.referredBy) {
    const k = String(u.referredBy).toUpperCase();
    if (!byCode.has(k)) byCode.set(k, []);
    byCode.get(k).push(u);
  }
  const rows = [];
  for (const a of affiliates) {
    const refs = byCode.get(a.code) || [];
    const referrals = [];
    for (const u of refs) {
      const { paid, payments } = await paidFor(u.stripeCustomerId);
      const active = u.subscriptionStatus === 'active' || u.subscriptionStatus === 'trialing';
      referrals.push({
        name: u.name || '', email: u.email, company: u.company || '',
        joined: u.createdAt || null, plan: u.tier, paying: active,
        status: active ? 'Paying' : (payments ? 'Cancelled' : 'Signed up, not paying'),
        paid: round2(paid), payments, commission: round2(paid * rate),
      });
    }
    referrals.sort((x, y) => String(y.joined || '').localeCompare(String(x.joined || '')));
    const commission = round2(referrals.reduce((s, r) => s + r.commission, 0));
    const paidOut = round2((a.payouts || []).reduce((s, p) => s + (+p.amount || 0), 0));
    rows.push({
      code: a.code, name: a.name || '', email: a.email || '', enabled: a.enabled !== false, joined: a.createdAt || null,
      signups: referrals.length, payingNow: referrals.filter(r => r.paying).length,
      revenue: round2(referrals.reduce((s, r) => s + r.paid, 0)),
      commission, paidOut, owed: round2(commission - paidOut),
      payouts: a.payouts || [], referrals,
    });
  }
  rows.sort((x, y) => y.owed - x.owed || y.signups - x.signups);
  const sum = k => round2(rows.reduce((s, r) => s + r[k], 0));
  return {
    rate, generatedAt: new Date().toISOString(),
    totals: { affiliates: rows.length, signups: sum('signups'), payingNow: sum('payingNow'), revenue: sum('revenue'), commission: sum('commission'), paidOut: sum('paidOut'), owed: sum('owed') },
    affiliates: rows,
  };
}

module.exports = { buildAffiliateReport, stripePaidFor };
