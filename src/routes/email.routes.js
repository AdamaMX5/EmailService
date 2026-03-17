import { Router } from 'express';
import Email from '../models/Email.js';
import { apiKey } from '../middleware/apiKey.js';
import { jwtAuth } from '../middleware/jwtAuth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
import { reportException } from '../services/exception.service.js';

const router = Router();

/**
 * POST /api/emails
 * Queue a new email. Only microservices (API key) may call this.
 */
router.post('/', apiKey, async (req, res) => {
  try {
    const { to, cc, bcc, from, replyTo, subject, body, isHtml, type, metadata, ignoreException } =
      req.body;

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
      from,
      replyTo,
      subject,
      body,
      isHtml,
      type,
      metadata,
      ignoreException,
    });
    await email.save();

    res.status(201).json({ id: email._id, priority: email.priority, status: email.status });
  } catch (error) {
    await reportException(error, { route: 'POST /api/emails' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * GET /api/emails
 * List emails with optional filters. Admin only.
 */
router.get('/', jwtAuth, requireAdmin, async (req, res) => {
  try {
    const { status, type, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (type) filter.type = type;

    const [emails, total] = await Promise.all([
      Email.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(parseInt(limit)),
      Email.countDocuments(filter),
    ]);

    res.json({ emails, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (error) {
    await reportException(error, { route: 'GET /api/emails' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * GET /api/emails/:id
 * Get a specific email by ID. Admin only.
 */
router.get('/:id', jwtAuth, requireAdmin, async (req, res) => {
  try {
    const email = await Email.findById(req.params.id);
    if (!email) {
      return res.status(404).json({ error: 'Not Found', message: 'Email not found' });
    }
    res.json(email);
  } catch (error) {
    await reportException(error, { route: 'GET /api/emails/:id' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

/**
 * DELETE /api/emails/:id
 * Cancel a pending email. Admin only.
 */
router.delete('/:id', jwtAuth, requireAdmin, async (req, res) => {
  try {
    const email = await Email.findById(req.params.id);
    if (!email) {
      return res.status(404).json({ error: 'Not Found', message: 'Email not found' });
    }
    if (email.status !== 'pending') {
      return res.status(409).json({
        error: 'Conflict',
        message: `Cannot cancel email with status: ${email.status}`,
      });
    }
    await email.deleteOne();
    res.json({ message: 'Email cancelled' });
  } catch (error) {
    await reportException(error, { route: 'DELETE /api/emails/:id' });
    res.status(500).json({ error: 'Internal Server Error', message: error.message });
  }
});

export default router;
