import mongoose from 'mongoose';
import Email from '../models/Email.js';
import { sendMail } from './mailer.service.js';
import { resolveSmtpConfig } from './smtpConfig.service.js';
import { toMailPayload, transportConfigFor } from './mailPayload.js';

/** Statuses that count as "not sent" and may be sent manually by an admin. */
export const UNSENT_STATUSES = ['pending', 'failed'];

/** Statuses an admin may set manually ('processing' is reserved for the queue). */
export const ADMIN_SETTABLE_STATUSES = ['pending', 'sent', 'failed'];

const SEND_ALL_DEFAULT_LIMIT = 100;
const SEND_ALL_MAX_LIMIT = 500;

// Only one send-all run per process at a time
let sendAllRunning = false;

export function isValidId(id) {
  return mongoose.isValidObjectId(id);
}

/** Lists unsent emails, highest priority and oldest first. */
export async function listUnsent({ page = 1, limit = 20 } = {}) {
  const filter = { status: { $in: UNSENT_STATUSES } };
  const [emails, total] = await Promise.all([
    Email.find(filter)
      .sort({ priority: 1, createdAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Email.countDocuments(filter),
  ]);
  return { emails, total, page, limit };
}

/**
 * Sends one unsent email immediately.
 * @returns {Promise<{ code: 'not_found'|'conflict'|'sent'|'send_failed', ... }>}
 */
export async function sendOne(id) {
  const smtp = await resolveSmtpConfig({ forAdmin: true });
  return sendClaimed(id, smtp);
}

/**
 * Sends all unsent emails sequentially (bounded by limit) and returns a summary.
 * Returns { code: 'busy' } if another send-all run is still in progress.
 */
export async function sendAllUnsent({ limit = SEND_ALL_DEFAULT_LIMIT } = {}) {
  if (sendAllRunning) return { code: 'busy' };
  sendAllRunning = true;
  try {
    return await runSendAll(limit);
  } finally {
    sendAllRunning = false;
  }
}

async function runSendAll(limit) {
  const max = Math.min(Math.max(limit, 1), SEND_ALL_MAX_LIMIT);
  const smtp = await resolveSmtpConfig({ forAdmin: true });
  const candidates = await Email.find({ status: { $in: UNSENT_STATUSES } }, { _id: 1 })
    .sort({ priority: 1, createdAt: 1 })
    .limit(max)
    .lean();

  const results = [];
  // Sequential on purpose: avoids hammering the SMTP server with parallel connections.
  for (const { _id } of candidates) {
    results.push(await sendClaimed(_id, smtp));
  }

  return {
    code: 'done',
    testMode: smtp.testMode,
    total: results.length,
    sent: results.filter((r) => r.code === 'sent').length,
    failed: results.filter((r) => r.code === 'send_failed').length,
    skipped: results.filter((r) => r.code === 'conflict' || r.code === 'not_found').length,
    results: results.map(({ code, ...rest }) => ({ result: code, ...rest })),
  };
}

/**
 * Creates an email from admin input and sends it immediately.
 * The email is created already claimed ('processing') so the cron can't grab it first;
 * afterwards it ends up 'sent', or 'pending' (send failed / test mode).
 */
export async function createAndSend(fields) {
  const smtp = await resolveSmtpConfig({ forAdmin: true });
  const email = new Email({ ...fields, status: 'processing' });
  await email.save();
  return deliver(email, 'pending', smtp);
}

/**
 * Manually sets the status of an email.
 * @returns {Promise<{ code: 'not_found'|'conflict'|'updated', email?: object, status?: string }>}
 */
export async function setStatus(id, status) {
  const update = { status };
  const unset = {};
  if (status === 'sent') {
    update.sentAt = new Date();
  } else {
    unset.sentAt = 1;
    // Re-queued emails get a fresh retry budget
    if (status === 'pending') update.attempts = 0;
  }

  // Never touch an email the queue is currently processing
  const email = await Email.findOneAndUpdate(
    { _id: id, status: { $ne: 'processing' } },
    { $set: update, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { new: true }
  );
  if (email) return { code: 'updated', email };

  const existing = await Email.findById(id, { status: 1 }).lean();
  return existing ? { code: 'conflict', status: existing.status } : { code: 'not_found' };
}

/**
 * Atomically claims an unsent email, then delivers it.
 */
async function sendClaimed(id, smtp) {
  // Returns the document *before* the update so the previous status can be restored
  const original = await Email.findOneAndUpdate(
    { _id: id, status: { $in: UNSENT_STATUSES } },
    { status: 'processing' },
    { new: false }
  );

  if (!original) {
    const existing = await Email.findById(id, { status: 1 }).lean();
    return existing
      ? { code: 'conflict', id: String(id), status: existing.status }
      : { code: 'not_found', id: String(id) };
  }

  return deliver(original, original.status, smtp);
}

/**
 * Sends a claimed email and stores the outcome.
 * In test mode (admin SMTP override active while .env is configured) a successful send
 * does NOT mark the email as sent — it goes back to previousStatus.
 * All writes are conditional on 'processing' so we never clobber a state someone else set
 * in the meantime (e.g. the cron after a stuck-recovery).
 */
async function deliver(email, previousStatus, smtp) {
  const { testMode } = smtp;
  const id = String(email._id);
  const release = (update) =>
    Email.findOneAndUpdate({ _id: email._id, status: 'processing' }, update);

  try {
    await sendMail(toMailPayload(email), transportConfigFor(smtp));
  } catch (error) {
    await release({ status: previousStatus, lastError: error.message });
    return { code: 'send_failed', id, status: previousStatus, testMode, error: error.message };
  }

  if (testMode) {
    await release({ status: previousStatus });
    return { code: 'sent', id, status: previousStatus, testMode };
  }

  await release({ $set: { status: 'sent', sentAt: new Date() }, $unset: { lastError: 1 } });
  return { code: 'sent', id, status: 'sent', testMode };
}
