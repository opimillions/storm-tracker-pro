/**
 * Auth middleware — JWT-based authentication
 */
const jwt = require('jsonwebtoken');
const { userOps } = require('./db');

const { jwtSecret } = require('./lib/app-secret');
const { clearSessionCookie } = require('./lib/security');
const JWT_EXPIRES = '7d';

// `tv` (token version) lets us end every session for a user at once:
// bump user.tokenVersion and older tokens stop working.
function generateToken(user) {
  return jwt.sign(
    { id: user._id, email: user.email, role: user.role, tier: user.tier, tv: user.tokenVersion || 0 },
    jwtSecret(),
    { expiresIn: JWT_EXPIRES, algorithm: 'HS256' }
  );
}

/** Short-lived ticket between a correct password and the two-step code. */
function generateMfaTicket(user) {
  return jwt.sign({ id: user._id, purpose: 'mfa', tv: user.tokenVersion || 0 }, jwtSecret(), { expiresIn: '5m', algorithm: 'HS256' });
}
function readMfaTicket(ticket) {
  try {
    const d = jwt.verify(String(ticket || ''), jwtSecret(), { algorithms: ['HS256'] });
    return d.purpose === 'mfa' ? d : null;
  } catch { return null; }
}

const ENDED_MSG = 'Your StormCheck Pro access has ended. Choose a plan to keep using StormCheck Pro.';
const ENDED_ALLOWED = [/^\/upgrade$/, /^\/api\/me$/, /^\/api\/stripe\/(checkout|portal)$/, /^\/api\/billing\/status$/, /^\/api\/auth\//];

function requireAuth(req, res, next) {
  const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');
  if (!token) {
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Not authenticated' });
    return res.redirect('/login');
  }

  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] });
    if (decoded.purpose) throw new Error('not a session token');
  } catch (err) {
    clearSessionCookie(req, res);
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Session expired' });
    return res.redirect('/login');
  }

  userOps.findById(decoded.id).then(user => {
    if (!user || (decoded.tv || 0) !== (user.tokenVersion || 0)) {
      clearSessionCookie(req, res);
      if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'User not found' });
      return res.redirect('/login');
    }
    if (user.tier === 'suspended') {
      clearSessionCookie(req, res);
      if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Account suspended. Contact support.' });
      return res.redirect('/login?error=suspended');
    }
    // Subscription ended: only the plan page, billing and sign-out work until they subscribe again.
    if (user.accessEnded && user.role !== 'admin' && !ENDED_ALLOWED.some(r => r.test(req.path))) {
      if (req.path.startsWith('/api/')) return res.status(402).json({ error: ENDED_MSG, upgrade: true, accessEnded: true });
      return res.redirect('/upgrade?ended=1');
    }
    req.user = user;
    next();
  }).catch(err => {
    if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Auth error' });
    return res.redirect('/login');
  });
}

async function requireAdmin(req, res, next) {
  // Re-check role from DB (not just JWT) to handle role changes after token issued
  if (!req.user) {
    if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Admin access required' });
    return res.redirect('/dashboard');
  }
  // req.user is loaded fresh from the database by requireAuth.
  if (req.user.role === 'admin') {
    // Admin pages need two-step sign-in, so a stolen or guessed password alone
    // can't reach customer data. ADMIN_REQUIRE_2FA=off turns this off (not advised).
    if (!req.user.totpEnabled && String(process.env.ADMIN_REQUIRE_2FA || '').toLowerCase() !== 'off') {
      if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Turn on two-step sign-in (Settings → Account security) to use admin tools.', need2fa: true });
      return res.redirect('/settings?need2fa=1#security');
    }
    return next();
  }
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Admin access required' });
  return res.redirect('/dashboard');
}

function requireActiveSubscription(req, res, next) {
  const user = req.user;
  if (!userOps.canLookup(user)) {
    const msg = user.tier === 'trial'
      ? (user.lookupLimit === 0
        ? 'Start your 10-day free trial to run reports. Card required; you won\'t be charged until day 11, and you can cancel anytime.'
        : 'Your 1 free report has been used. Upgrade for unlimited reports (from $39/mo).')
      : 'Subscription required.';
    if (req.path.startsWith('/api/')) return res.status(402).json({ error: msg, upgrade: true });
    return res.redirect('/upgrade');
  }
  next();
}

module.exports = { generateMfaTicket, readMfaTicket, generateToken, requireAuth, requireAdmin, requireActiveSubscription };
