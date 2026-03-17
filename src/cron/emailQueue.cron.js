import cron from 'node-cron';
import { processBatch } from '../services/queue.service.js';

/**
 * Starts the email queue cron job.
 * Default schedule: every 30 seconds.
 * Override with CRON_SCHEDULE env var (supports 6-field cron with seconds).
 */
export function startEmailQueue() {
  const schedule = process.env.CRON_SCHEDULE || '*/30 * * * * *';

  if (!cron.validate(schedule)) {
    throw new Error(`Invalid cron schedule: ${schedule}`);
  }

  cron.schedule(schedule, async () => {
    try {
      await processBatch();
    } catch (error) {
      console.error('[EmailQueue] Unexpected cron error:', error.message);
    }
  });

  console.log(`Email queue started (schedule: ${schedule})`);
}
