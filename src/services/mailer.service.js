import nodemailer from 'nodemailer';
import { getEnvSmtpConfig } from './smtpConfig.service.js';

let transporter = null;

// Keep well below PROCESSING_TIMEOUT_MS so a slow server can't outlive an email's claim
const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 };

/**
 * @param {object} config
 * @param {boolean} [isOverride] - admin overrides must use TLS so credentials never go out in cleartext
 */
function createTransport(config, isOverride = false) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    ...(isOverride && !config.secure ? { requireTLS: true } : {}),
    ...(config.user || config.pass ? { auth: { user: config.user, pass: config.pass } } : {}),
    ...TIMEOUTS,
  });
}

/** Returns the cached transporter built from the .env SMTP configuration. */
export function getTransporter() {
  if (!transporter) {
    transporter = createTransport(getEnvSmtpConfig());
  }
  return transporter;
}

/**
 * Sends an email.
 * @param {object} mail - to, cc, bcc, from, replyTo, subject, body, isHtml
 * @param {object} [smtpConfig] - optional SMTP config; when omitted the .env transporter is used.
 *   A custom config gets a fresh, non-cached transporter (admin overrides may change anytime).
 */
export async function sendMail({ to, cc, bcc, from, replyTo, subject, body, isHtml }, smtpConfig) {
  const config = smtpConfig || getEnvSmtpConfig();
  const transport = smtpConfig ? createTransport(smtpConfig, true) : getTransporter();
  try {
    return await transport.sendMail({
      from: from || `${config.fromName || 'EmailService'} <${config.user}>`,
      to,
      cc,
      bcc,
      replyTo,
      subject,
      ...(isHtml ? { html: body } : { text: body }),
    });
  } finally {
    if (smtpConfig) transport.close();
  }
}
