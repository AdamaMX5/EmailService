import { createHash, timingSafeEqual } from 'node:crypto';

const KEY_PREFIX = 'INTERNAL_API_KEY_';
const MIN_KEY_LENGTH = 32;
const warned = new Set();

function warnOnce(id, message) {
  if (warned.has(id)) return;
  warned.add(id);
  console.warn(message);
}

/** Rejects placeholder or too-short keys so a copied .env.example can't open the service. */
function isUsableKey(name, value) {
  if (value.length >= MIN_KEY_LENGTH && !value.startsWith('changeme')) return true;
  warnOnce(`weak:${name}`, `[apiKey] Ignoring ${name}: placeholder or shorter than ${MIN_KEY_LENGTH} chars`);
  return false;
}

/**
 * Collects the accepted API keys: one per calling service via INTERNAL_API_KEY_<SERVICE>
 * (e.g. INTERNAL_API_KEY_GIT_SERVICE), plus the deprecated shared API_KEY as 'legacy'.
 * Rotation/revocation: change the env var and restart the service.
 */
function getConfiguredKeys() {
  const keys = Object.entries(process.env)
    .filter(([name, value]) => name.startsWith(KEY_PREFIX) && value && isUsableKey(name, value))
    .map(([name, value]) => ({ caller: name.slice(KEY_PREFIX.length).toLowerCase(), value }));
  if (process.env.API_KEY && isUsableKey('API_KEY', process.env.API_KEY)) {
    keys.push({ caller: 'legacy', value: process.env.API_KEY });
  }
  return keys;
}

/** Constant-time comparison; hashing first makes the lengths equal. */
function safeEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Middleware: verifies the X-Api-Key header.
 * Only microservices with a valid API key may access protected routes.
 * Sets req.callerService to the matched service name.
 */
export function apiKey(req, res, next) {
  const key = req.headers['x-api-key'];

  if (!key || typeof key !== 'string') {
    return res.status(401).json({ error: 'Unauthorized', message: 'X-Api-Key header required' });
  }

  // Compare against every key (no early exit) to keep timing independent of the match
  let caller = null;
  for (const { caller: name, value } of getConfiguredKeys()) {
    if (safeEqual(key, value) && !caller) caller = name;
  }

  if (!caller) {
    return res.status(403).json({ error: 'Forbidden', message: 'Invalid API key' });
  }

  if (caller === 'legacy') {
    warnOnce('legacy', '[apiKey] Deprecated shared API_KEY used — migrate caller to INTERNAL_API_KEY_<SERVICE>');
  }
  req.callerService = caller;
  next();
}
