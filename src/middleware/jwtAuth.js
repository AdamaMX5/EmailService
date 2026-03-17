import jwt from 'jsonwebtoken';
import axios from 'axios';

let cachedPublicKey = null;
let keyFetchedAt = null;
const KEY_CACHE_TTL = 60 * 60 * 1000; // 1 hour

/**
 * Fetches and caches the RS256 public key from the auth server.
 */
export async function fetchPublicKey() {
  const url = process.env.AUTH_PUBLIC_KEY_URL || 'https://auth.freischule.info/jwt/public-key';
  const response = await axios.get(url);
  cachedPublicKey = response.data;
  keyFetchedAt = Date.now();
  return cachedPublicKey;
}

export async function getPublicKey() {
  if (!cachedPublicKey || Date.now() - keyFetchedAt > KEY_CACHE_TTL) {
    await fetchPublicKey();
  }
  return cachedPublicKey;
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

  try {
    const publicKey = await getPublicKey();
    const decoded = jwt.verify(token, publicKey, { algorithms: ['RS256'] });
    req.user = decoded;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Unauthorized', message: 'Token expired' });
    }
    return res.status(401).json({ error: 'Unauthorized', message: 'Invalid token' });
  }
}
