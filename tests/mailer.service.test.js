import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sendMailFn, closeFn, createTransport } = vi.hoisted(() => {
  const sendMailFn = vi.fn().mockResolvedValue({ messageId: 'm' });
  const closeFn = vi.fn();
  return { sendMailFn, closeFn, createTransport: vi.fn(() => ({ sendMail: sendMailFn, close: closeFn })) };
});
vi.mock('nodemailer', () => ({ default: { createTransport } }));

import { sendMail, getTransporter } from '../src/services/mailer.service.js';

beforeEach(() => {
  sendMailFn.mockClear();
  closeFn.mockClear();
  createTransport.mockClear();
});

describe('mailer.service', () => {
  it('uses a fresh, closed transport for a custom config and its fromName/user', async () => {
    await sendMail(
      { to: 'a@b.de', subject: 's', body: 'b', isHtml: true },
      { host: 'h', port: 1, secure: false, user: 'u', pass: 'p', fromName: 'N' }
    );
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: 'h', port: 1 }));
    expect(sendMailFn.mock.calls[0][0]).toMatchObject({ from: 'N <u>', html: 'b' });
    expect(closeFn).toHaveBeenCalled();
  });

  it('closes the custom transport even when sending fails', async () => {
    sendMailFn.mockRejectedValueOnce(new Error('x'));
    await expect(
      sendMail({ to: 'a', subject: 's', body: 'b' }, { host: 'h', port: 1 })
    ).rejects.toThrow('x');
    expect(closeFn).toHaveBeenCalled();
  });

  it('caches the env transporter and sends plain text', async () => {
    await sendMail({ to: 'a', subject: 's', body: 'b', from: 'f@x' });
    await sendMail({ to: 'a', subject: 's', body: 'b' });
    expect(getTransporter()).toBeDefined();
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(sendMailFn.mock.calls[0][0]).toMatchObject({ from: 'f@x', text: 'b' });
    expect(closeFn).not.toHaveBeenCalled();
  });

  it('override transport: requireTLS when not secure, timeouts set', async () => {
    await sendMail({ to: 'a', subject: 's', body: 'b' }, { host: 'h', port: 587, secure: false, user: 'u', pass: 'p' });
    const opts = createTransport.mock.calls[0][0];
    expect(opts.requireTLS).toBe(true);
    expect(opts.auth).toEqual({ user: 'u', pass: 'p' });
    expect(opts.connectionTimeout).toBeGreaterThan(0);
    expect(opts.greetingTimeout).toBeGreaterThan(0);
    expect(opts.socketTimeout).toBeGreaterThan(0);
  });

  it('override transport: no requireTLS when secure, no auth without credentials', async () => {
    await sendMail({ to: 'a', subject: 's', body: 'b' }, { host: 'h', port: 465, secure: true });
    const opts = createTransport.mock.calls[0][0];
    expect(opts.requireTLS).toBeUndefined();
    expect(opts).not.toHaveProperty('auth');
  });
});
