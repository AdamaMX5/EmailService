import jwt from 'jsonwebtoken';
import axios from 'axios';

let cachedPublicKey = null;
let keyFetchedAt = null;
let inFlightFetch = null;
const KEY_CACHE_TTL = 60 * 60 * 1000; // 1 hour
const KEY_FETCH_TIMEOUT_MS = 5000;
const KEY_RETRY_AFTER_MS = 60 * 1000; // back-off after a failed refresh while a stale key exists
const EXPECTED_ALGORITHM = 'RS256';

/**
 * Extracts and validates the PEM public key from the AuthService response
 * `{ status, algorithm, public_key }`. Throws on anything unexpected so we fail closed.
 */
export function parsePublicKeyResponse(data) {
  const key = data?.public_key;
  if (typeof key !== 'string' || !/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(key.trim())) {
    throw new Error('AuthService returned no valid PEM public key');
  }
  if (data.algorithm && data.algorithm !== EXPECTED_ALGORITHM) {
    throw new Error(`Unexpected JWT algorithm from AuthService: ${data.algorithm}`);
  }
  return key;
}

/**
 * Fetches and caches the RS256 public key from the auth server.
 */
export async function fetchPublicKey() {
  const url = process.env.AUTH_PUBLIC_KEY_URL || 'https://auth.freischule.info/jwt/public-key';
  if (process.env.NODE_ENV === 'production' && !url.startsWith('https://')) {
    throw new Error('AUTH_PUBLIC_KEY_URL must use https in production');
  }
  const response = await axios.get(url, { timeout: KEY_FETCH_TIMEOUT_MS });
  cachedPublicKey = parsePublicKeyResponse(response.data);
  keyFetchedAt = Date.now();
  return cachedPublicKey;
}

/**
 * Returns the cached key, refreshing it after the TTL. Concurrent refreshes share one request.
 * If a refresh fails but an older key is cached, the stale key keeps being used.
 */
export async function getPublicKey() {
  if (cachedPublicKey && Date.now() - keyFetchedAt <= KEY_CACHE_TTL) return cachedPublicKey;

  inFlightFetch ??= fetchPublicKey().finally(() => {
    inFlightFetch = null;
  });
  try {
    return await inFlightFetch;
  } catch (error) {
    if (!cachedPublicKey) throw error;
    console.warn('[jwtAuth] Key refresh failed, using cached key:', error.message);
    // Retry in ~60s instead of making every request wait for another failing fetch
    keyFetchedAt = Date.now() - KEY_CACHE_TTL + KEY_RETRY_AFTER_MS;
    return cachedPublicKey;
  }
}

/**
 * Middleware: verifies a RS256 JWT from the Authorization Bearer header.
 * Attaches the decoded payload to req.user.
 */
export async function jwtAuth(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized', message: 'Bearer token required' });
  }

  const token = authHeader.slice(7);

  let publicKey;
  try {
    publicKey = await getPublicKey();
  } catch (error) {
    console.error('[jwtAuth] Public key unavailable:', error.message);
    return res.status(503).json({ error: 'Service Unavailable', message: 'Auth key unavailable' });
  }

  try {
    req.user = jwt.verify(token, publicKey, { algorithms: [EXPECTED_ALGORITHM] });
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Unauthorized', message: 'Token expired' });
    }
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
  }
}
