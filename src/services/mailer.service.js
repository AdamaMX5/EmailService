import nodemailer from 'nodemailer';

let transporter = null;

export function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return transporter;
}

export async function sendMail({ to, cc, bcc, from, replyTo, subject, body, isHtml }) {
  const transport = getTransporter();
  return transport.sendMail({
    from: from || `${process.env.SMTP_FROM_NAME || 'EmailService'} <${process.env.SMTP_USER}>`,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    ...(isHtml ? { html: body } : { text: body }),
  });
}
