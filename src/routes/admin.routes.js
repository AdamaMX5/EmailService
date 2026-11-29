import { Router } from 'express';
import Settings from '../models/Settings.js';
import Email from '../models/Email.js';
import { jwtAuth, fetchPublicKey } from '../middleware/jwtAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { reportException } from '../services/exception.service.js';
import {
  SMTP_SETTINGS_KEY,
  getEnvSmtpConfig,
  getSmtpOverride,
  isEnvSmtpConfigured,
  maskSmtpConfig,
  resolveSmtpConfig,
  validateSmtpOverride,
} from '../services/smtpConfig.service.js';
import {
  ADMIN_SETTABLE_STATUSES,
  createAndSend,
  isValidId,
  listUnsent,
  sendAllUnsent,
  sendOne,
  setStatus,
} from '../services/adminSend.service.js';

const router = Router();

// All admin routes require a valid JWT with the 'ADMIN' role
router.use(jwtAuth, requireAdmin);

/**
 * GET /admin/settings
 * Returns all configuration settings.
 */
router.get('/settings', async (req, res) => {
  try {
    const settings = await Settings.find().lean();
    // Never leak the SMTP password through the generic settings listing
    res.json(
      settings.map((s) =>
        s.key === SMTP_SETTINGS_KEY ? { ...s, value: maskSmtpConfig(s.value) } : s
      )
    );
  } catch (error) {
    await reportException(error, { route: 'GET /admin/settings' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * PUT /admin/settings/:key
 * Creates or updates a setting by key.
 */
router.put('/settings/:key', rejectSmtpKey, async (req, res) => {
  try {
    const { value, description } = req.body;
    if (value === undefined) {
      return res.status(400).json({ error: 'Bad Request', message: 'value is required' });
    }
    const setting = await Settings.findOneAndUpdate(
      { key: req.params.key },
      { value, description },
      { upsert: true, new: true }
    );
    res.json(setting);
  } catch (error) {
    await reportException(error, { route: 'PUT /admin/settings/:key' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * DELETE /admin/settings/:key
 * Deletes a setting by key.
 */
router.delete('/settings/:key', rejectSmtpKey, async (req, res) => {
  try {
    const setting = await Settings.findOneAndDelete({ key: req.params.key });
    if (!setting) {
      return res.status(404).json({ error: 'Not Found', message: 'Setting not found' });
    }
    res.json({ message: 'Setting deleted' });
  } catch (error) {
    await reportException(error, { route: 'DELETE /admin/settings/:key' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * POST /admin/emails
 * Allows admins to queue an email directly.
 */
router.post('/emails', async (req, res) => {
  try {
    const { fields, error } = buildAdminEmail(req);
    if (error) return res.status(400).json({ error: 'Bad Request', message: error });
    const email = new Email(fields);
    await email.save();
    res.status(201).json({ id: email._id, priority: email.priority, status: email.status });
  } catch (error) {
    await reportException(error, { route: 'POST /admin/emails' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * GET /admin/emails/unsent
 * Lists emails that have not been sent yet (status pending or failed).
 */
router.get('/emails/unsent', async (req, res) => {
  try {
    const page = clampInt(req.query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = clampInt(req.query.limit, 20, 1, 100);
    res.json(await listUnsent({ page, limit }));
  } catch (error) {
    await reportException(error, { route: 'GET /admin/emails/unsent' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * POST /admin/emails/send-all
 * Sends all unsent emails immediately (bounded by ?limit, default 100, max 500).
 */
router.post('/emails/send-all', async (req, res) => {
  try {
    const limit = clampInt(req.query.limit ?? req.body?.limit, 100, 1, 500);
    const { code, ...summary } = await sendAllUnsent({ limit });
    if (code === 'busy') {
      return res.status(409).json({ error: 'Conflict', message: 'A send-all run is already in progress' });
    }
    res.json(summary);
  } catch (error) {
    await reportException(error, { route: 'POST /admin/emails/send-all' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * POST /admin/emails/send
 * Generates a new email from the body and sends it immediately.
 */
router.post('/emails/send', async (req, res) => {
  try {
    const { fields, error } = buildAdminEmail(req);
    if (error) return res.status(400).json({ error: 'Bad Request', message: error });
    const result = await createAndSend(fields);
    sendResult(res, result, 201);
  } catch (error) {
    await reportException(error, { route: 'POST /admin/emails/send' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * POST /admin/emails/:id/send
 * Sends a single unsent email immediately.
 */
router.post('/emails/:id/send', requireValidId, async (req, res) => {
  try {
    sendResult(res, await sendOne(req.params.id), 200);
  } catch (error) {
    await reportException(error, { route: 'POST /admin/emails/:id/send' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * PATCH /admin/emails/:id/status
 * Manually sets the status of an email (pending | sent | failed).
 */
router.patch('/emails/:id/status', requireValidId, async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!ADMIN_SETTABLE_STATUSES.includes(status)) {
      return res.status(400).json({
        error: 'Bad Request',
        message: `status must be one of: ${ADMIN_SETTABLE_STATUSES.join(', ')}`,
      });
    }
    const result = await setStatus(req.params.id, status);
    if (result.code === 'not_found') {
      return res.status(404).json({ error: 'Not Found', message: 'Email not found' });
    }
    if (result.code === 'conflict') {
      return res.status(409).json({
        error: 'Conflict',
        message: `Cannot change status while email is ${result.status}`,
      });
    }
    res.json(result.email);
  } catch (error) {
    await reportException(error, { route: 'PATCH /admin/emails/:id/status' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * GET /admin/smtp-settings
 * Returns the .env SMTP config, the admin override and the config admin sends would use.
 * Passwords are always masked.
 */
router.get('/smtp-settings', async (req, res) => {
  try {
    const [override, effective] = await Promise.all([
      getSmtpOverride(),
      resolveSmtpConfig({ forAdmin: true }),
    ]);
    res.json({
      envConfigured: isEnvSmtpConfigured(),
      env: maskSmtpConfig(getEnvSmtpConfig()),
      override: maskSmtpConfig(override),
      effective: {
        source: effective.source,
        testMode: effective.testMode,
        config: maskSmtpConfig(effective.config),
      },
    });
  } catch (error) {
    await reportException(error, { route: 'GET /admin/smtp-settings' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * PUT /admin/smtp-settings
 * Replaces the admin SMTP override. Fields: host, port, secure, user, pass, fromName.
 */
router.put('/smtp-settings', async (req, res) => {
  try {
    const { value, error } = validateSmtpOverride(req.body);
    if (error) return res.status(400).json({ error: 'Bad Request', message: error });
    await Settings.findOneAndUpdate(
      { key: SMTP_SETTINGS_KEY },
      { value, description: 'Admin SMTP override' },
      { upsert: true, new: true }
    );
    const effective = await resolveSmtpConfig({ forAdmin: true });
    res.json({
      override: maskSmtpConfig(value),
      effective: { source: effective.source, testMode: effective.testMode },
    });
  } catch (error) {
    await reportException(error, { route: 'PUT /admin/smtp-settings' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * DELETE /admin/smtp-settings
 * Removes the admin SMTP override (falls back to the .env config).
 */
router.delete('/smtp-settings', async (req, res) => {
  try {
    const deleted = await Settings.findOneAndDelete({ key: SMTP_SETTINGS_KEY });
    if (!deleted) {
      return res.status(404).json({ error: 'Not Found', message: 'No SMTP override set' });
    }
    res.json({ message: 'SMTP override removed' });
  } catch (error) {
    await reportException(error, { route: 'DELETE /admin/smtp-settings' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * POST /admin/refresh-key
 * Forces a refresh of the cached JWT public key (useful after key rotation).
 */
router.post('/refresh-key', async (req, res) => {
  try {
    await fetchPublicKey();
    res.json({ message: 'Public key refreshed' });
  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The SMTP override has its own validated endpoint; block raw writes via /settings. */
function rejectSmtpKey(req, res, next) {
  if (req.params.key === SMTP_SETTINGS_KEY) {
    return res.status(400).json({
      error: 'Bad Request',
      message: 'Use /admin/smtp-settings to manage SMTP settings',
    });
  }
  next();
}

function requireValidId(req, res, next) {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: 'Bad Request', message: 'Invalid email id' });
  }
  next();
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Builds Email fields from an admin request body (same body as POST /emails). */
function buildAdminEmail(req) {
  const { to, cc, bcc, from, replyTo, subject, body, isHtml, type, metadata, ignoreException } =
    req.body || {};
  if (!to || !subject || !body) {
    return { error: 'Fields to, subject, and body are required' };
  }
  const typeError = validateAdminEmailTypes({ to, cc, bcc, from, replyTo, subject, body, isHtml, type });
  if (typeError) return { error: typeError };
  const extraMetadata = metadata && typeof metadata === 'object' ? metadata : {};
  return {
    fields: {
      to,
      cc,
      bcc,
      from,
      replyTo,
      subject,
      body,
      isHtml: isHtml || false,
      type: type || 'single',
      ignoreException,
      metadata: { ...extraMetadata, sentByAdmin: req.user.sub || req.user.id || req.user.email },
    },
  };
}

const EMAIL_TYPES = Email.schema.path('type').enumValues;
const MAX_RECIPIENTS = 50;
const MAX_HEADER_LENGTH = 998; // RFC 5322 line length limit

/** Type/length checks so bad input yields 400 instead of a mongoose cast error. */
function validateAdminEmailTypes({ to, cc, bcc, from, replyTo, subject, body, isHtml, type }) {
  const isShortString = (v) => typeof v === 'string' && v.length <= MAX_HEADER_LENGTH;
  for (const [name, value] of Object.entries({ to, from, replyTo, subject })) {
    if (value !== undefined && !isShortString(value)) {
      return `${name} must be a string (max ${MAX_HEADER_LENGTH} chars)`;
    }
  }
  for (const [name, value] of Object.entries({ cc, bcc })) {
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > MAX_RECIPIENTS || !value.every(isShortString)) {
      return `${name} must be an array of at most ${MAX_RECIPIENTS} strings`;
    }
  }
  if (typeof body !== 'string') return 'body must be a string';
  if (isHtml !== undefined && typeof isHtml !== 'boolean') return 'isHtml must be a boolean';
  if (type !== undefined && !EMAIL_TYPES.includes(type)) {
    return `type must be one of: ${EMAIL_TYPES.join(', ')}`;
  }
  return null;
}

/** Maps an adminSend result to an HTTP response. */
function sendResult(res, result, successStatus) {
  if (result.code === 'not_found') {
    return res.status(404).json({ error: 'Not Found', message: 'Email not found' });
  }
  if (result.code === 'conflict') {
    return res.status(409).json({
      error: 'Conflict',
      message: `Email is not unsent (status: ${result.status})`,
    });
  }
  const { code, error, ...body } = result;
  if (code === 'send_failed') {
    return res.status(502).json({ error: 'Bad Gateway', message: error, ...body });
  }
  res.status(successStatus).json({ ...body, sent: true });
}

export default router;
