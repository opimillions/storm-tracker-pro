/**
 * Turns the way people type addresses into spellings the address databases
 * (U.S. Census, OpenStreetMap) can match.
 *
 *   "1287 Rains Cr 1308 emory 75440"  ->  "1287 County Road 1308 emory TX 75440"
 *
 * - County roads: "CR 1308", "Cr 1308", "Co Rd 1308", "C.R. 1308",
 *   "Cnty Rd #1308" all become "County Road 1308".
 * - A county name in front of the road ("Rains County Road 1308",
 *   "RS County Road 1308") is tried both with and without it.
 * - A missing state is filled in from the ZIP code.
 */

// First three ZIP digits -> state. Ranges from the USPS ZIP prefix table.
const ZIP3 = [
  [5, 5, 'NY'], [6, 7, 'PR'], [8, 8, 'VI'], [9, 9, 'PR'], [10, 27, 'MA'], [28, 29, 'RI'], [30, 38, 'NH'],
  [39, 49, 'ME'], [50, 59, 'VT'], [60, 69, 'CT'], [70, 89, 'NJ'], [90, 99, 'AE'], [100, 149, 'NY'],
  [150, 196, 'PA'], [197, 199, 'DE'], [200, 205, 'DC'], [206, 219, 'MD'], [220, 246, 'VA'],
  [247, 268, 'WV'], [270, 289, 'NC'], [290, 299, 'SC'], [300, 319, 'GA'], [320, 349, 'FL'],
  [350, 369, 'AL'], [370, 385, 'TN'], [386, 397, 'MS'], [398, 399, 'GA'], [400, 427, 'KY'],
  [430, 459, 'OH'], [460, 479, 'IN'], [480, 499, 'MI'], [500, 528, 'IA'], [530, 549, 'WI'],
  [550, 567, 'MN'], [569, 569, 'DC'], [570, 577, 'SD'], [580, 588, 'ND'], [590, 599, 'MT'],
  [600, 629, 'IL'], [630, 658, 'MO'], [660, 679, 'KS'], [680, 693, 'NE'], [700, 715, 'LA'],
  [716, 729, 'AR'], [730, 731, 'OK'], [733, 733, 'TX'], [734, 749, 'OK'], [750, 799, 'TX'],
  [800, 816, 'CO'], [820, 831, 'WY'], [832, 838, 'ID'], [840, 847, 'UT'], [850, 865, 'AZ'],
  [870, 884, 'NM'], [885, 885, 'TX'], [889, 898, 'NV'], [900, 961, 'CA'], [962, 966, 'AP'],
  [967, 968, 'HI'], [969, 969, 'GU'], [970, 979, 'OR'], [980, 994, 'WA'], [995, 999, 'AK'],
];
const STATES = new Set('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' '));
const STATE_NAMES = /\b(alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|washington|west virginia|wisconsin|wyoming)\b/i;

function zipToState(zip) {
  const n = parseInt(String(zip || '').slice(0, 3), 10);
  if (!Number.isFinite(n)) return null;
  const hit = ZIP3.find(([a, b]) => n >= a && n <= b);
  return hit && STATES.has(hit[2]) ? hit[2] : null;
}

// Is there a state just before the ZIP? ("... Emory, TX 75440", "... emory texas 75440")
function hasState(beforeZip) {
  const last = beforeZip.replace(/[\s,]+$/, '').split(/[\s,]+/).pop() || '';
  return STATES.has(last.toUpperCase()) || STATE_NAMES.test(beforeZip.slice(-16));
}

function normalizeAddress(address) {
  let q = String(address || '').replace(/\s+/g, ' ').trim();
  if (!q) return q;
  // County road shorthand, only when a road number follows (so "Oak Cr" = Creek/Circle is left alone).
  q = q.replace(/\b(?:c(?:ou)?n?ty\.?\s*r(?:oa)?d\.?|co\.?\s*r(?:oa)?d\.?|c\.\s?r\.?|cr)\s*#?\s*(\d+[a-z]?)\b/gi, 'County Road $1');
  q = q.replace(/\bCounty Road\s+#\s*/gi, 'County Road ');
  // Fill in the state from the ZIP when it's missing: "emory 75440" -> "emory TX 75440".
  const zip = q.match(/\b(\d{5})(?:-\d{4})?\s*$/);
  if (zip && !hasState(q.slice(0, zip.index))) {
    const st = zipToState(zip[1]);
    if (st) q = q.slice(0, zip.index).replace(/[\s,]+$/, '') + ' ' + st + ' ' + q.slice(zip.index);
  }
  return q;
}

/** Spellings to try, best first, no duplicates. */
function addressCandidates(address) {
  const raw = String(address || '').replace(/\s+/g, ' ').trim();
  const norm = normalizeAddress(raw);
  const out = [raw, norm];
  // "1287 Rains County Road 1308 ..." -> "1287 County Road 1308 ..." (county name prefix dropped)
  const noCounty = norm.replace(/^(\d+[a-z]?\s+)(?:[a-z.]+\s+){1,2}(County Road\b)/i, '$1$2');
  out.push(noCounty);
  return [...new Set(out.filter(Boolean))];
}

/** "1287 County Road 1308 Emory TX 75440" -> "County Road 1308 Emory TX 75440" */
function streetOnly(address) {
  const s = String(address || '').replace(/^\s*\d+[a-z]?(?:-\d+)?\s+/i, '');
  return s === address ? null : s;
}

module.exports = { normalizeAddress, addressCandidates, streetOnly, zipToState };
