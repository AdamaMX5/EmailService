/**
 * reportException: outbound key handling, ignore flag, dev-team mail.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const axiosPost = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { post: axiosPost, get: vi.fn() } }));
vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({}),
  getTransporter: vi.fn(),
}));

import { reportException } from '../src/services/exception.service.js';
import { sendMail } from '../src/services/mailer.service.js';

const VARS = ['API_KEY', 'EXCEPTION_SERVICE_URL', 'EXCEPTION_SERVICE_API_KEY', 'DEV_TEAM_EMAIL'];
let saved;

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  VARS.forEach((k) => delete process.env[k]);
  axiosPost.mockReset();
  axiosPost.mockResolvedValue({});
  sendMail.mockReset();
  sendMail.mockResolvedValue({});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('reportException', () => {
  it('sends EXCEPTION_SERVICE_API_KEY, never the inbound API_KEY', async () => {
    process.env.EXCEPTION_SERVICE_URL = 'http://exc.test/report';
    process.env.EXCEPTION_SERVICE_API_KEY = 'outbound-key';
    process.env.API_KEY = 'inbound-secret';
    await reportException(new Error('boom'), { route: 'r' });
    expect(axiosPost).toHaveBeenCalledTimes(1);
    const [url, body, opts] = axiosPost.mock.calls[0];
    expect(url).toBe('http://exc.test/report');
    expect(body).toMatchObject({ service: 'email-service', message: 'boom', context: { route: 'r' } });
    expect(opts.headers['x-api-key']).toBe('outbound-key');
    expect(JSON.stringify(axiosPost.mock.calls[0])).not.toContain('inbound-secret');
    expect(opts.timeout).toBeGreaterThan(0);
  });

  it('skips the HTTP report when EXCEPTION_SERVICE_API_KEY is unset (even with API_KEY set)', async () => {
    process.env.EXCEPTION_SERVICE_URL = 'http://exc.test/report';
    process.env.API_KEY = 'inbound-secret';
    await reportException(new Error('boom'));
    expect(axiosPost).not.toHaveBeenCalled();
  });

  it('skips the HTTP report when the URL is unset', async () => {
    process.env.EXCEPTION_SERVICE_API_KEY = 'k';
    await reportException(new Error('boom'));
    expect(axiosPost).not.toHaveBeenCalled();
  });

  it('does nothing when ignore is true', async () => {
    process.env.EXCEPTION_SERVICE_URL = 'http://exc.test/report';
    process.env.EXCEPTION_SERVICE_API_KEY = 'k';
    process.env.DEV_TEAM_EMAIL = 'dev@x.de';
    await reportException(new Error('boom'), {}, true);
    expect(axiosPost).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('swallows ExceptionService failures', async () => {
    process.env.EXCEPTION_SERVICE_URL = 'http://exc.test/report';
    process.env.EXCEPTION_SERVICE_API_KEY = 'k';
    axiosPost.mockRejectedValueOnce(new Error('down'));
    await expect(reportException(new Error('boom'))).resolves.toBeUndefined();
  });

  it('emails the dev team and swallows mail failures', async () => {
    process.env.DEV_TEAM_EMAIL = 'dev@x.de';
    await reportException(new Error('boom'), { a: 1 });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'dev@x.de', subject: '[EmailService Error] boom' })
    );
    sendMail.mockRejectedValueOnce(new Error('smtp'));
    await expect(reportException(new Error('x'))).resolves.toBeUndefined();
  });
});
