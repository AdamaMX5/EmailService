import axios from 'axios';
import { sendMail } from './mailer.service.js';

/**
 * Reports an error to the ExceptionService and optionally emails the dev team.
 *
 * @param {Error} error - The error to report
 * @param {object} context - Additional context (route, emailId, etc.)
 * @param {boolean} ignore - If true, the error is silently ignored
 */
export async function reportException(error, context = {}, ignore = false) {
  if (ignore) return;

  const report = {
    service: 'email-service',
    message: error.message,
    stack: error.stack,
    context,
    timestamp: new Date().toISOString(),
  };

  console.error('[Exception]', report.message, context);

  const tasks = [];

  // Dedicated outbound key: never forward our own inbound API key to another service
  if (process.env.EXCEPTION_SERVICE_URL && process.env.EXCEPTION_SERVICE_API_KEY) {
    tasks.push(
      axios
        .post(process.env.EXCEPTION_SERVICE_URL, report, {
          headers: {
            'x-api-key': process.env.EXCEPTION_SERVICE_API_KEY,
            'Content-Type': 'application/json',
          },
          timeout: 5000,
        })
        .catch((err) => console.error('[Exception] Failed to reach ExceptionService:', err.message))
    );
  }

  if (process.env.DEV_TEAM_EMAIL) {
    tasks.push(
      sendMail({
        to: process.env.DEV_TEAM_EMAIL,
        subject: `[EmailService Error] ${error.message}`,
        body:
          `Error in EmailService\n\n` +
          `Message: ${error.message}\n` +
          `Time: ${report.timestamp}\n\n` +
          `Context:\n${JSON.stringify(context, null, 2)}\n\n` +
          `Stack:\n${error.stack}`,
        isHtml: false,
      }).catch((err) => console.error('[Exception] Failed to email dev team:', err.message))
    );
  }

  await Promise.allSettled(tasks);
}
