/** Maps an Email document to the payload expected by sendMail. */
export function toMailPayload(email) {
  return {
    to: email.to,
    cc: email.cc?.length ? email.cc : undefined,
    bcc: email.bcc?.length ? email.bcc : undefined,
    from: email.from,
    replyTo: email.replyTo,
    subject: email.subject,
    body: email.body,
    isHtml: email.isHtml,
  };
}

/**
 * Returns the SMTP config to hand to sendMail for a resolved config:
 * undefined for plain .env (uses the cached transporter), otherwise the custom config.
 */
export function transportConfigFor({ source, config }) {
  return source === 'env' ? undefined : config;
}
