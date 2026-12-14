/**
 * Sensitive-data guard.
 *
 * StormCheck Pro never needs card numbers, bank details, Social Security
 * numbers or government ID numbers from a customer. Payments go through
 * Stripe Checkout, so card data never reaches this server.
 *
 * This middleware looks at every text value sent to the API and refuses the
 * request when one looks like one of those, so they can't end up stored in
 * notes, comments, feedback, report footers or any other free-text box.
 *
 * Fields that are supposed to hold secrets (passwords, sign-in codes, API keys
 * the customer pastes in for a CRM connection) are skipped by name.
 */

const MESSAGE = "For your security, don't enter card numbers, bank account numbers, Social Security numbers or ID numbers in StormCheck Pro. Remove it and try again.";

// Field names that are meant to hold secrets or codes; never scanned.
const SKIP_KEY = /pass(word)?|token|secret|api_?key|apikey|^key$|code|otp|totp|signature|trialTermsText/i;

// Routes that don't carry customer-typed text.
const SKIP_PATH = /^\/api\/(stripe\/webhook|monitor\/)/;

function luhnOk(digits) {
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

function abaOk(d) {
  if (!/^\d{9}$/.test(d)) return false;
  const n = d.split('').map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) + (n[2] + n[5] + n[8])) % 10 === 0;
}

// Returns a short reason when the text looks sensitive, else null.
function findSensitive(text) {
  if (typeof text !== 'string' || text.length < 9) return null;
  const s = text;

  // Payment card: 13 to 19 digits (spaces or dashes allowed) that start like a
  // real card (3, 4, 5 or 6) and pass the Luhn check.
  const cardRe = /(?:\d[ -]?){12,18}\d/g;
  let m;
  while ((m = cardRe.exec(s))) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && /^[3456]/.test(digits) && !/^(\d)\1+$/.test(digits) && luhnOk(digits)) return 'card';
  }

  // Social Security number written 123-45-6789 (or with spaces).
  const ssnRe = /\b(\d{3})[- ](\d{2})[- ](\d{4})\b/g;
  while ((m = ssnRe.exec(s))) {
    const [, a, b, c] = m;
    if (a !== '000' && a !== '666' && a[0] !== '9' && b !== '00' && c !== '0000') return 'ssn';
  }
  // Nine digits right after "SSN" or "social security".
  if (/\b(ssn|social\s*security|soc\s*sec)\b[^0-9]{0,20}\d{3}[- ]?\d{2}[- ]?\d{4}\b/i.test(s)) return 'ssn';

  // Bank: a routing number or account number named as such.
  if (/\b(routing|aba)\b[^0-9]{0,20}(\d{9})\b/i.test(s)) {
    const r = s.match(/\b(routing|aba)\b[^0-9]{0,20}(\d{9})\b/i)[2];
    if (abaOk(r)) return 'bank';
  }
  if (/\b(bank\s*)?(account|acct)\s*(number|no\.?|num|#)?\s*[:#]?\s*\d{6,17}\b/i.test(s) && /\b(bank|checking|savings|routing|acct|account\s*(number|no|#))\b/i.test(s)) return 'bank';

  // Government ID numbers named as such.
  if (/\b(passport|driver'?s?\s*licen[cs]e|\bDL)\s*(number|no\.?|num|#)?\s*[:#]?\s*[A-Z0-9]{6,12}\b/i.test(s)) {
    const idm = s.match(/\b(passport|driver'?s?\s*licen[cs]e|\bDL)\s*(number|no\.?|num|#)?\s*[:#]?\s*([A-Z0-9]{6,12})\b/i);
    if (idm && /\d{4,}/.test(idm[3])) return 'id';
  }
  return null;
}

// Walks a parsed body (objects and arrays) and returns the first hit.
function scan(value, key, depth) {
  if (depth > 6 || value == null) return null;
  if (key && SKIP_KEY.test(key)) return null;
  if (typeof value === 'string') { const r = findSensitive(value); return r ? { field: key || null, kind: r } : null; }
  if (Array.isArray(value)) {
    for (const v of value.slice(0, 5000)) { const r = scan(v, key, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof value === 'object') {
    for (const k of Object.keys(value)) { const r = scan(value[k], k, depth + 1); if (r) return r; }
  }
  return null;
}

function middleware() {
  return (req, res, next) => {
    if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
    if (!req.path.startsWith('/api/') || SKIP_PATH.test(req.path)) return next();
    if (!req.body || typeof req.body !== 'object' || Buffer.isBuffer(req.body)) return next();
    const hit = scan(req.body, null, 0);
    if (!hit) return next();
    // Log the field and kind only, never the value.
    console.warn('[sensitive-guard] blocked ' + hit.kind + ' in field "' + (hit.field || '?') + '" on ' + req.method + ' ' + req.path);
    return res.status(400).json({ error: MESSAGE, field: hit.field || undefined, sensitive: hit.kind });
  };
}

module.exports = { middleware, findSensitive, scan, MESSAGE };
