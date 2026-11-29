/**
 * Hardening tests for admin send: credential scoping, port allow-list, claim safety,
 * conditional release, send-all mutex and input type validation.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

vi.mock('../src/middleware/jwtAuth.js', () => ({
  jwtAuth: vi.fn((req, res, next) => {
    req.user = { sub: 'admin-user-1', roles: ['ADMIN'] };
    next();
  }),
  fetchPublicKey: vi.fn().mockResolvedValue('k'),
  getPublicKey: vi.fn().mockResolvedValue('k'),
}));
vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: '<ok@test>' }),
  getTransporter: vi.fn(),
}));
vi.mock('../src/services/exception.service.js', () => ({
  reportException: vi.fn().mockResolvedValue(undefined),
}));
process.env.API_KEY = 'test-api-key-0123456789abcdef0123456789';

import app from '../src/app.js';
import Email from '../src/models/Email.js';
import Settings from '../src/models/Settings.js';
import { sendMail } from '../src/services/mailer.service.js';

let mongod;
const SMTP_ENV = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM_NAME'];
let saved;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  saved = Object.fromEntries(SMTP_ENV.map((k) => [k, process.env[k]]));
  SMTP_ENV.forEach((k) => delete process.env[k]);
  await Email.deleteMany({});
  await Settings.deleteMany({});
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: '<ok@test>' });
});
afterEach(() => {
  for (const k of SMTP_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const auth = (r) => r.set('Authorization', 'Bearer x');
const mk = (over = {}) => Email.create({ to: 'a@b.de', subject: 'S', body: 'B', ...over });
const setOverride = (value) => Settings.create({ key: 'smtp', value });
const sendOne = (id) => auth(request(app).post(`/admin/emails/${id}/send`));

describe('(a) env credentials are scoped to the env host', () => {
  beforeEach(() => {
    process.env.SMTP_HOST = 'env.host';
    process.env.SMTP_USER = 'envuser';
    process.env.SMTP_PASS = 'envpass';
  });

  it('drops env user/pass when override host differs', async () => {
    await setOverride({ host: 'evil.host', port: 587 });
    const e = await mk();
    await sendOne(e._id);
    const cfg = sendMail.mock.calls[0][1];
    expect(cfg.host).toBe('evil.host');
    expect(cfg.user).toBeUndefined();
    expect(cfg.pass).toBeUndefined();
  });

  it('keeps override-supplied credentials for a different host', async () => {
    await setOverride({ host: 'other.host', user: 'ou', pass: 'op' });
    const e = await mk();
    await sendOne(e._id);
    expect(sendMail.mock.calls[0][1]).toMatchObject({ user: 'ou', pass: 'op' });
  });

  it('keeps env creds when override host equals env host', async () => {
    await setOverride({ host: 'env.host', port: 465 });
    const e = await mk();
    await sendOne(e._id);
    expect(sendMail.mock.calls[0][1]).toMatchObject({ user: 'envuser', pass: 'envpass', port: 465 });
  });

  it('keeps env creds when override has no host', async () => {
    await setOverride({ port: 2525 });
    const e = await mk();
    await sendOne(e._id);
    expect(sendMail.mock.calls[0][1]).toMatchObject({ host: 'env.host', user: 'envuser', pass: 'envpass' });
  });
});

describe('(a2) env credentials are never inherited without SMTP_HOST', () => {
  it('drops env user/pass when env has no SMTP_HOST (override without host)', async () => {
    process.env.SMTP_USER = 'envuser';
    process.env.SMTP_PASS = 'envpass';
    await setOverride({ port: 2525 });
    const e = await mk();
    await sendOne(e._id);
    const cfg = sendMail.mock.calls[0][1];
    expect(cfg.user).toBeUndefined();
    expect(cfg.pass).toBeUndefined();
  });

  it('drops env creds when env has no SMTP_HOST (override with host)', async () => {
    process.env.SMTP_USER = 'envuser';
    process.env.SMTP_PASS = 'envpass';
    await setOverride({ host: 'smtp.test', port: 587 });
    const e = await mk();
    await sendOne(e._id);
    const cfg = sendMail.mock.calls[0][1];
    expect(cfg.host).toBe('smtp.test');
    expect(cfg.user).toBeUndefined();
    expect(cfg.pass).toBeUndefined();
  });

  it('queue also never inherits env creds without SMTP_HOST', async () => {
    process.env.SMTP_USER = 'envuser';
    process.env.SMTP_PASS = 'envpass';
    await setOverride({ host: 'smtp.test', port: 587 });
    await mk();
    const { processBatch } = await import('../src/services/queue.service.js');
    await processBatch();
    const cfg = sendMail.mock.calls[0][1];
    expect(cfg.user).toBeUndefined();
    expect(cfg.pass).toBeUndefined();
  });
});

describe('(b) port allow-list', () => {
  const put = (port) => auth(request(app).put('/admin/smtp-settings')).send({ host: 'h', port });

  it.each([2526, 65535, 22, 0])('rejects port %i', async (port) => {
    expect((await put(port)).status).toBe(400);
    expect(await Settings.countDocuments()).toBe(0);
  });

  it.each([25, 465, 587, 2525])('accepts port %i', async (port) => {
    expect((await put(port)).status).toBe(200);
  });
});

describe('(c) createAndSend claim', () => {
  const post = () =>
    auth(request(app).post('/admin/emails/send')).send({ to: 'x@y.de', subject: 'S', body: 'B' });

  it('is never pending while the send is in flight', async () => {
    let seen;
    sendMail.mockImplementationOnce(async () => {
      seen = (await Email.findOne()).status;
    });
    const res = await post();
    expect(seen).toBe('processing');
    expect(res.status).toBe(201);
    expect((await Email.findById(res.body.id)).status).toBe('sent');
  });

  it('ends pending on failure', async () => {
    sendMail.mockRejectedValueOnce(new Error('bad'));
    const res = await post();
    expect(res.status).toBe(502);
    const db = await Email.findOne();
    expect(db.status).toBe('pending');
    expect(db.lastError).toBe('bad');
  });

  it('ends pending in test mode', async () => {
    process.env.SMTP_HOST = 'env.host';
    await setOverride({ host: 'env.host', port: 2525 });
    const res = await post();
    expect(res.status).toBe(201);
    expect((await Email.findById(res.body.id)).status).toBe('pending');
  });
});

describe('(d) conditional release never clobbers a concurrent change', () => {
  const markSentDuringSend = (id) =>
    sendMail.mockImplementationOnce(async () => {
      await Email.collection.updateOne({ _id: id }, { $set: { status: 'sent' } });
    });

  it('failure path keeps externally set status', async () => {
    const e = await mk();
    sendMail.mockImplementationOnce(async () => {
      await Email.collection.updateOne({ _id: e._id }, { $set: { status: 'sent' } });
      throw new Error('late failure');
    });
    const res = await sendOne(e._id);
    expect(res.status).toBe(502);
    const db = await Email.findById(e._id);
    expect(db.status).toBe('sent');
    expect(db.lastError).toBeUndefined();
  });

  it('test-mode path keeps externally set status', async () => {
    process.env.SMTP_HOST = 'env.host';
    await setOverride({ host: 'env.host', port: 2525 });
    const e = await mk();
    markSentDuringSend(e._id);
    await sendOne(e._id);
    expect((await Email.findById(e._id)).status).toBe('sent');
  });

  it('success path does not write sentAt over an externally set status', async () => {
    const e = await mk();
    sendMail.mockImplementationOnce(async () => {
      await Email.collection.updateOne({ _id: e._id }, { $set: { status: 'failed' } });
    });
    await sendOne(e._id);
    const db = await Email.findById(e._id);
    expect(db.status).toBe('failed');
    expect(db.sentAt).toBeUndefined();
  });
});

describe('(e) send-all mutex', () => {
  it('second concurrent call gets 409; lock is released afterwards', async () => {
    await mk();
    let release;
    let started;
    const startedP = new Promise((r) => (started = r));
    sendMail.mockImplementationOnce(
      () => new Promise((resolve) => {
        started();
        release = () => resolve({ messageId: 'x' });
      })
    );
    const first = auth(request(app).post('/admin/emails/send-all')).then((r) => r);
    await startedP;
    const second = await auth(request(app).post('/admin/emails/send-all'));
    expect(second.status).toBe(409);
    release();
    const firstRes = await first;
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.sent).toBe(1);
    const third = await auth(request(app).post('/admin/emails/send-all'));
    expect(third.status).toBe(200);
  });
});

describe('(f) buildAdminEmail type validation', () => {
  const post = (body) => auth(request(app).post('/admin/emails/send')).send(body);
  const base = { to: 'x@y.de', subject: 'S', body: 'B' };

  it.each([
    ['object to', { to: { $ne: null } }],
    ['object subject', { subject: { a: 1 } }],
    ['object body', { body: { a: 1 } }],
    ['cc > 50', { cc: Array.from({ length: 51 }, (_, i) => `c${i}@x.de`) }],
    ['bcc non-array', { bcc: 'a@b.de' }],
    ['cc non-string entries', { cc: [1] }],
    ['non-boolean isHtml', { isHtml: 'true' }],
    ['overlong subject', { subject: 'x'.repeat(999) }],
  ])('rejects %s with 400', async (_n, patch) => {
    const res = await post({ ...base, ...patch });
    expect(res.status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
    expect(await Email.countDocuments()).toBe(0);
  });

  it('also validates POST /admin/emails', async () => {
    const res = await auth(request(app).post('/admin/emails')).send({ ...base, to: { a: 1 } });
    expect(res.status).toBe(400);
  });

  it('accepts exactly 50 cc entries', async () => {
    const res = await post({ ...base, cc: Array.from({ length: 50 }, (_, i) => `c${i}@x.de`) });
    expect(res.status).toBe(201);
  });
});
