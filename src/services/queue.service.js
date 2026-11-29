import Email from '../models/Email.js';
import { sendMail } from './mailer.service.js';
import { reportException } from './exception.service.js';
import { resolveSmtpConfig } from './smtpConfig.service.js';
import { toMailPayload, transportConfigFor } from './mailPayload.js';

const MAX_RETRIES = parseInt(process.env.MAX_RETRIES || '3');
const BATCH_SIZE = parseInt(process.env.QUEUE_BATCH_SIZE || '5');
const PROCESSING_TIMEOUT_MS = parseInt(process.env.PROCESSING_TIMEOUT_MS || '60000');

/**
 * Processes a batch of pending emails.
 * Single emails (priority 1) are always processed before newsletters (priority 2).
 * Atomically claims emails to prevent double-processing.
 * Recovers emails stuck in 'processing' state after a crash.
 */
export async function processBatch() {
  // Recover emails stuck in 'processing' (e.g. after a crash)
  const stuckBefore = new Date(Date.now() - PROCESSING_TIMEOUT_MS);
  await Email.updateMany(
    { status: 'processing', updatedAt: { $lt: stuckBefore } },
    { status: 'pending' }
  );

  // Fetch next batch sorted by priority ASC (1=single first), then createdAt ASC (FIFO)
  const candidates = await Email.find({ status: 'pending' })
    .sort({ priority: 1, createdAt: 1 })
    .limit(BATCH_SIZE);

  if (candidates.length === 0) return;

  // Atomically claim each email to prevent double-processing
  const claimed = [];
  for (const email of candidates) {
    const updated = await Email.findOneAndUpdate(
      { _id: email._id, status: 'pending' },
      { status: 'processing' },
      { new: true }
    );
    if (updated) claimed.push(updated);
  }

  // .env SMTP config wins; the DB override is only used when the .env has no SMTP host
  const smtp = await resolveSmtpConfig();
  const smtpConfig = transportConfigFor(smtp);

  await Promise.allSettled(claimed.map((email) => processEmail(email, smtpConfig)));
}

async function processEmail(email, smtpConfig) {
  try {
    await sendMail(toMailPayload(email), smtpConfig);

    await Email.findByIdAndUpdate(email._id, {
      status: 'sent',
      sentAt: new Date(),
    });
  } catch (error) {
    const attempts = email.attempts + 1;
    const permanentlyFailed = attempts >= MAX_RETRIES;

    await Email.findByIdAndUpdate(email._id, {
      status: permanentlyFailed ? 'failed' : 'pending',
      attempts,
      lastError: error.message,
    });

    if (permanentlyFailed) {
      await reportException(
        error,
        { emailId: email._id.toString(), to: email.to, subject: email.subject },
        email.ignoreException
      );
    }
  }
}
