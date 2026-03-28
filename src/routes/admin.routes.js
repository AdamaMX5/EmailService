import { Router } from 'express';
import Settings from '../models/Settings.js';
import Email from '../models/Email.js';
import { jwtAuth, fetchPublicKey } from '../middleware/jwtAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { reportException } from '../services/exception.service.js';
import { queryLogs } from '../log_buffer.js';

const VALID_LOG_LEVELS = new Set(['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL']);

const router = Router();

// All admin routes require a valid JWT with the 'admin' role
router.use(jwtAuth, requireAdmin);

/**
 * GET /admin/settings
 * Returns all configuration settings.
 */
router.get('/settings', async (req, res) => {
  try {
    const settings = await Settings.find();
    res.json(settings);
  } catch (error) {
    await reportException(error, { route: 'GET /admin/settings' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * PUT /admin/settings/:key
 * Creates or updates a setting by key.
 */
router.put('/settings/:key', async (req, res) => {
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
router.delete('/settings/:key', async (req, res) => {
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
    const { to, cc, bcc, subject, body, isHtml, type } = req.body;
    if (!to || !subject || !body) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Fields to, subject, and body are required',
      });
    }
    const email = new Email({
      to,
      cc,
      bcc,
      subject,
      body,
      isHtml: isHtml || false,
      type: type || 'single',
      metadata: { sentByAdmin: req.user.sub || req.user.id || req.user.email },
    });
    await email.save();
    res.status(201).json({ id: email._id, priority: email.priority, status: email.status });
  } catch (error) {
    await reportException(error, { route: 'POST /admin/emails' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * GET /admin/logs
 * Returns recent in-memory log entries, optionally filtered by time window and level.
 */
router.get('/logs', (req, res) => {
  const minutes = parseFloat(req.query.minutes ?? '5');
  const level = req.query.level ? String(req.query.level).toUpperCase() : null;
  const limit = parseInt(req.query.limit ?? '200', 10);
  const offset = parseInt(req.query.offset ?? '0', 10);

  if (isNaN(minutes) || minutes < 0.1 || minutes > 1440) {
    return res.status(400).json({ error: 'Bad Request', message: 'minutes must be between 0.1 and 1440' });
  }
  if (level && !VALID_LOG_LEVELS.has(level)) {
    return res.status(400).json({
      error: 'Bad Request',
      message: `level must be one of: ${[...VALID_LOG_LEVELS].join(', ')}`,
    });
  }
  if (isNaN(limit) || limit < 1 || limit > 1000) {
    return res.status(400).json({ error: 'Bad Request', message: 'limit must be between 1 and 1000' });
  }
  if (isNaN(offset) || offset < 0) {
    return res.status(400).json({ error: 'Bad Request', message: 'offset must be >= 0' });
  }

  const { logs, total } = queryLogs(minutes, level, limit, offset);

  res.json({
    status: 'ok',
    total,
    returned: logs.length,
    query: { minutes, level: level ?? null, limit, offset },
    logs,
  });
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

export default router;
