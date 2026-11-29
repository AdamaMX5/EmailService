import Settings from '../models/Settings.js';

/** Settings key under which admin SMTP overrides are stored. */
export const SMTP_SETTINGS_KEY = 'smtp';

const ALLOWED_FIELDS = ['host', 'port', 'secure', 'user', 'pass', 'fromName'];

/** Standard SMTP ports; anything else would turn the override into a port scanner. */
export const ALLOWED_SMTP_PORTS = [25, 465, 587, 2525];

/** Reads the SMTP configuration from environment variables (may be incomplete). */
export function getEnvSmtpConfig() {
  return {
    host: process.env.SMTP_HOST || undefined,
    port: process.env.SMTP_PORT ? parseInt(process.env.SMTP_PORT, 10) : 587,
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || undefined,
    pass: process.env.SMTP_PASS || undefined,
    fromName: process.env.SMTP_FROM_NAME || 'EmailService',
  };
}

/** True when the .env provides an SMTP host, i.e. the .env is the source of truth. */
export function isEnvSmtpConfigured() {
  return Boolean(process.env.SMTP_HOST);
}

/** Returns the admin SMTP override stored in the DB, or null if none is set. */
export async function getSmtpOverride() {
  const doc = await Settings.findOne({ key: SMTP_SETTINGS_KEY }).lean();
  if (!doc || !doc.value || typeof doc.value !== 'object') return null;
  const override = pickAllowed(doc.value);
  return Object.keys(override).length ? override : null;
}

/**
 * Resolves which SMTP config to use.
 *
 * - .env configured: the queue always uses .env. Admin sends use .env merged with the
 *   admin override; if an override exists the send is a *test send* (testMode = true),
 *   meaning the email must stay unsent in the DB.
 * - .env not configured: the admin override is the real config for everyone (no test mode).
 *
 * @param {{ forAdmin?: boolean }} options
 * @returns {Promise<{ config: object, testMode: boolean, source: 'env'|'override'|'env+override' }>}
 */
export async function resolveSmtpConfig({ forAdmin = false } = {}) {
  const env = getEnvSmtpConfig();
  const envConfigured = isEnvSmtpConfigured();

  if (envConfigured && !forAdmin) {
    return { config: env, testMode: false, source: 'env' };
  }

  const override = await getSmtpOverride();
  if (!override) {
    return { config: env, testMode: false, source: 'env' };
  }

  const config = mergeOverride(env, override);
  if (envConfigured) {
    return { config, testMode: true, source: 'env+override' };
  }
  return { config, testMode: false, source: 'override' };
}

/**
 * Validates and normalizes an SMTP override payload.
 * @returns {{ value?: object, error?: string }}
 */
export function validateSmtpOverride(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body must be an object' };
  }
  const unknown = Object.keys(body).filter((k) => !ALLOWED_FIELDS.includes(k));
  if (unknown.length) {
    return { error: `Unknown fields: ${unknown.join(', ')}` };
  }

  const value = {};
  for (const field of ['host', 'user', 'pass', 'fromName']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string' || body[field].length === 0 || body[field].length > 255) {
      return { error: `${field} must be a non-empty string (max 255 chars)` };
    }
    value[field] = body[field];
  }
  if (body.port !== undefined) {
    const port = Number(body.port);
    if (!ALLOWED_SMTP_PORTS.includes(port)) {
      return { error: `port must be one of ${ALLOWED_SMTP_PORTS.join(', ')}` };
    }
    value.port = port;
  }
  if (body.secure !== undefined) {
    if (typeof body.secure !== 'boolean') return { error: 'secure must be a boolean' };
    value.secure = body.secure;
  }
  if (!Object.keys(value).length) {
    return { error: `At least one of ${ALLOWED_FIELDS.join(', ')} is required` };
  }
  return { value };
}

/** Returns a copy of the config with the password masked, safe for API responses. */
export function maskSmtpConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const { pass, ...rest } = config;
  return { ...rest, pass: pass ? '********' : undefined };
}

/**
 * Merges the override onto the env config. The .env credentials are only inherited when the
 * override targets the same host — otherwise an admin-chosen host could harvest them.
 */
function mergeOverride(env, override) {
  const sameHost = Boolean(env.host) && (!override.host || override.host === env.host);
  const base = sameHost ? env : { ...env, user: undefined, pass: undefined };
  return { ...base, ...override };
}

function pickAllowed(obj) {
  return Object.fromEntries(
    Object.entries(obj).filter(([k, v]) => ALLOWED_FIELDS.includes(k) && v !== undefined)
  );
}
