/**
 * App Store review demo account.
 *
 * Apple's reviewers need a working login with data already in it. Set
 * APP_REVIEW_ACCOUNT=email:password in Railway and this keeps that account
 * alive with Team-level access and a few saved Fort Worth-area properties.
 * It runs at startup and every 30 minutes, so if a reviewer tests
 * Settings > Delete account, the account comes back on its own.
 *
 * The sample properties are public landmarks, not anyone's home.
 */
const bcrypt = require('bcryptjs');

const DEMO_TIER = 'team';
const SAMPLE_PROPERTIES = [
  { name: 'Demo - Fort Worth City Hall', address: '200 Texas St, Fort Worth, TX 76102' },
  { name: 'Demo - Will Rogers Memorial Center', address: '3401 W Lancaster Ave, Fort Worth, TX 76107' },
  { name: 'Demo - Fort Worth Botanic Garden', address: '3220 Botanic Garden Blvd, Fort Worth, TX 76107' },
  { name: 'Demo - Fort Worth Zoo', address: '1989 Colonial Pkwy, Fort Worth, TX 76110' },
  { name: 'Demo - Stockyards Station', address: '140 E Exchange Ave, Fort Worth, TX 76164' },
  { name: 'Demo - Arlington Stadium', address: '1 AT&T Way, Arlington, TX 76011' },
];

function parseAccount(raw) {
  const s = String(raw || '').trim();
  const i = s.indexOf(':');
  if (i < 1) return null;
  const email = s.slice(0, i).trim().toLowerCase();
  const password = s.slice(i + 1);
  if (!email.includes('@') || password.length < 8) return null;
  return { email, password };
}

async function ensureReviewDemo(db, env = process.env, { geocode } = {}) {
  const acct = parseAccount(env.APP_REVIEW_ACCOUNT);
  if (!acct) return null;
  const { userOps, watchlistOps, tierLookupLimit } = db;

  let user = await userOps.findByEmail(acct.email);
  if (!user) {
    user = await userOps.create({
      email: acct.email,
      password: acct.password,
      name: 'App Review',
      company: 'StormCheck Pro Demo',
      role: 'subscriber',
      tier: DEMO_TIER,
      lookupLimit: tierLookupLimit(DEMO_TIER),
      notes: 'App Store review demo account (APP_REVIEW_ACCOUNT). Recreated automatically.',
    });
    console.log(`[review-demo] created ${acct.email}`);
  } else {
    // Keep the login and access level the reviewer was given, even if they
    // changed the password or turned on two-step sign-in while testing.
    const ok = await bcrypt.compare(acct.password, user.passwordHash || '');
    const set = { tier: DEMO_TIER, lookupLimit: tierLookupLimit(DEMO_TIER) };
    if (!ok) set.passwordHash = await bcrypt.hash(acct.password, 12);
    if (user.totpEnabled) Object.assign(set, { totpSecret: null, totpPending: null, totpEnabled: false, totpBackup: [] });
    await userOps.update(user._id, set);
  }

  const saved = await watchlistOps.getForUser(user._id);
  if (!saved.length) {
    await watchlistOps.bulkAdd(user._id, SAMPLE_PROPERTIES.map(p => ({ ...p, phone: '', email: '', lat: null, lon: null })));
    const run = geocode || require('../watchlist-routes')._geocodeMissing;
    run(watchlistOps, user._id).catch(e => console.error('[review-demo] geocode', e && e.message));
    console.log(`[review-demo] added ${SAMPLE_PROPERTIES.length} sample properties`);
  }
  return user._id;
}

function startReviewDemo(db, env = process.env) {
  if (!parseAccount(env.APP_REVIEW_ACCOUNT)) return;
  const tick = () => ensureReviewDemo(db, env).catch(e => console.error('[review-demo]', e && e.message));
  setTimeout(tick, 5000);
  setInterval(tick, 30 * 60 * 1000).unref();
}

module.exports = { ensureReviewDemo, startReviewDemo, parseAccount, SAMPLE_PROPERTIES };
