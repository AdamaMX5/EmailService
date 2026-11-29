/**
 * Admin send tests – unsent listing, manual send, send-all, generate-and-send,
 * status changes, SMTP settings and test mode (.env SMTP + admin override).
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
  fetchPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
  getPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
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
import { processBatch } from '../src/services/queue.service.js';
import {
  validateSmtpOverride,
  maskSmtpConfig,
  getEnvSmtpConfig,
  getSmtpOverride,
} from '../src/services/smtpConfig.service.js';

let mongod;
const SMTP_ENV = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM_NAME'];
let savedEnv;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  savedEnv = Object.fromEntries(SMTP_ENV.map((k) => [k, process.env[k]]));
  SMTP_ENV.forEach((k) => delete process.env[k]);
  await Email.deleteMany({});
  await Settings.deleteMany({});
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: '<ok@test>' });
});
afterEach(() => {
  for (const k of SMTP_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const auth = (r) => r.set('Authorization', 'Bearer x');
const mk = (over = {}) =>
  Email.create({ to: 'a@b.de', subject: 'S', body: 'B', ...over });
const OVERRIDE = { host: 'smtp.test', port: 2525, user: 'u', pass: 'secret', secure: false };
const setOverride = () => Settings.create({ key: 'smtp', value: OVERRIDE });

describe('GET /admin/emails/unsent', () => {
  it('lists only pending and failed emails', async () => {
    await mk({ status: 'pending' });
    await mk({ status: 'failed' });
    await mk({ status: 'sent' });
    await mk({ status: 'processing' });
    const res = await auth(request(app).get('/admin/emails/unsent'));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.emails.map((e) => e.status).sort()).toEqual(['failed', 'pending']);
  });

  it('paginates and clamps invalid params', async () => {
    for (let i = 0; i < 3; i++) await mk();
    const res = await auth(request(app).get('/admin/emails/unsent?limit=2&page=2'));
    expect(res.body.emails).toHaveLength(1);
    const bad = await auth(request(app).get('/admin/emails/unsent?limit=abc&page=-4'));
    expect(bad.body.page).toBe(1);
    expect(bad.body.limit).toBe(20);
  });
});

describe('POST /admin/emails/:id/send', () => {
  it('sends and marks as sent with sentAt', async () => {
    const e = await mk();
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(200);
    expect(res.body.sent).toBe(true);
    expect(res.body.status).toBe('sent');
    const db = await Email.findById(e._id);
    expect(db.status).toBe('sent');
    expect(db.sentAt).toBeInstanceOf(Date);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0].to).toBe('a@b.de');
  });

  it('also sends failed emails and clears lastError', async () => {
    const e = await mk({ status: 'failed', lastError: 'old' });
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(200);
    const db = await Email.findById(e._id);
    expect(db.status).toBe('sent');
    expect(db.lastError).toBeUndefined();
  });

  it('returns 502, keeps status and stores lastError on send failure', async () => {
    sendMail.mockRejectedValueOnce(new Error('smtp down'));
    const e = await mk();
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Bad Gateway');
    expect(res.body.message).toBe('smtp down');
    const db = await Email.findById(e._id);
    expect(db.status).toBe('pending');
    expect(db.lastError).toBe('smtp down');
  });

  it('returns 409 for already sent emails without sending', async () => {
    const e = await mk({ status: 'sent' });
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(409);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('returns 404 for unknown id and 400 for invalid id', async () => {
    const r1 = await auth(request(app).post(`/admin/emails/${new mongoose.Types.ObjectId()}/send`));
    expect(r1.status).toBe(404);
    const r2 = await auth(request(app).post('/admin/emails/nope/send'));
    expect(r2.status).toBe(400);
  });
});

describe('POST /admin/emails/send-all', () => {
  it('sends all unsent, skips sent, reports summary', async () => {
    await mk();
    await mk({ status: 'failed' });
    const sent = await mk({ status: 'sent' });
    const res = await auth(request(app).post('/admin/emails/send-all'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, sent: 2, failed: 0, skipped: 0, testMode: false });
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(await Email.countDocuments({ status: 'sent' })).toBe(3);
    expect((await Email.findById(sent._id)).status).toBe('sent');
  });

  it('counts failures and respects limit', async () => {
    await mk();
    await mk();
    await mk();
    sendMail.mockRejectedValueOnce(new Error('boom'));
    const res = await auth(request(app).post('/admin/emails/send-all?limit=2'));
    expect(res.body).toMatchObject({ total: 2, sent: 1, failed: 1 });
    expect(await Email.countDocuments({ status: 'sent' })).toBe(1);
    expect(await Email.countDocuments({ status: 'pending' })).toBe(2);
  });

  it('handles empty queue', async () => {
    const res = await auth(request(app).post('/admin/emails/send-all'));
    expect(res.body.total).toBe(0);
  });
});

describe('POST /admin/emails/send (generate and send)', () => {
  it('creates, persists and sends immediately', async () => {
    const res = await auth(request(app).post('/admin/emails/send')).send({
      to: 'x@y.de', subject: 'Hi', body: 'Yo', metadata: { a: 1 },
    });
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(true);
    const db = await Email.findById(res.body.id);
    expect(db.status).toBe('sent');
    expect(db.metadata).toMatchObject({ a: 1, sentByAdmin: 'admin-user-1' });
  });

  it('returns 400 on missing fields and creates nothing', async () => {
    const res = await auth(request(app).post('/admin/emails/send')).send({ to: 'x@y.de' });
    expect(res.status).toBe(400);
    expect(await Email.countDocuments()).toBe(0);
  });

  it('returns 502 on failure but keeps the email stored as pending', async () => {
    sendMail.mockRejectedValueOnce(new Error('nope'));
    const res = await auth(request(app).post('/admin/emails/send')).send({
      to: 'x@y.de', subject: 'Hi', body: 'Yo',
    });
    expect(res.status).toBe(502);
    const db = await Email.findOne();
    expect(db.status).toBe('pending');
    expect(db.lastError).toBe('nope');
  });
});

describe('PATCH /admin/emails/:id/status', () => {
  const patch = (id, status) =>
    auth(request(app).patch(`/admin/emails/${id}/status`)).send({ status });

  it('pending -> sent sets sentAt', async () => {
    const e = await mk();
    const res = await patch(e._id, 'sent');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('sent');
    expect(res.body.sentAt).toBeDefined();
  });

  it('sent -> pending resets attempts and clears sentAt', async () => {
    const e = await mk({ status: 'sent', attempts: 3, sentAt: new Date() });
    const res = await patch(e._id, 'pending');
    expect(res.status).toBe(200);
    const db = await Email.findById(e._id);
    expect(db.status).toBe('pending');
    expect(db.attempts).toBe(0);
    expect(db.sentAt).toBeUndefined();
  });

  it('sent -> failed and failed -> sent work', async () => {
    const e = await mk({ status: 'sent', sentAt: new Date() });
    expect((await patch(e._id, 'failed')).body.status).toBe('failed');
    expect((await patch(e._id, 'sent')).body.status).toBe('sent');
  });

  it('rejects invalid and processing statuses with 400', async () => {
    const e = await mk();
    expect((await patch(e._id, 'bogus')).status).toBe(400);
    expect((await patch(e._id, 'processing')).status).toBe(400);
    expect((await auth(request(app).patch(`/admin/emails/${e._id}/status`)).send({})).status).toBe(400);
  });

  it('returns 409 when email is currently processing', async () => {
    const e = await mk({ status: 'processing' });
    expect((await patch(e._id, 'sent')).status).toBe(409);
    expect((await Email.findById(e._id)).status).toBe('processing');
  });

  it('returns 404 / 400 for unknown / invalid id', async () => {
    expect((await patch(new mongoose.Types.ObjectId(), 'sent')).status).toBe(404);
    expect((await patch('bad', 'sent')).status).toBe(400);
  });
});

describe('/admin/smtp-settings', () => {
  it('GET masks the password everywhere', async () => {
    process.env.SMTP_HOST = 'env.host';
    process.env.SMTP_PASS = 'envsecret';
    await setOverride();
    const res = await auth(request(app).get('/admin/smtp-settings'));
    expect(res.status).toBe(200);
    expect(res.body.envConfigured).toBe(true);
    expect(res.body.env.pass).toBe('********');
    expect(res.body.override.pass).toBe('********');
    expect(res.body.effective).toMatchObject({ source: 'env+override', testMode: true });
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
  });

  it('GET without any override reports source env', async () => {
    const res = await auth(request(app).get('/admin/smtp-settings'));
    expect(res.body.override).toBeNull();
    expect(res.body.envConfigured).toBe(false);
    expect(res.body.effective.testMode).toBe(false);
  });

  it('PUT stores the override and masks the response', async () => {
    const res = await auth(request(app).put('/admin/smtp-settings')).send(OVERRIDE);
    expect(res.status).toBe(200);
    expect(res.body.override.pass).toBe('********');
    expect(res.body.effective).toMatchObject({ source: 'override', testMode: false });
    expect((await Settings.findOne({ key: 'smtp' })).value.pass).toBe('secret');
  });

  it.each([
    [{}],
    [{ host: '' }],
    [{ port: 70000 }],
    [{ port: 'x' }],
    [{ secure: 'yes' }],
    [{ evil: 1 }],
    [{ host: 5 }],
  ])('PUT rejects invalid payload %j', async (body) => {
    const res = await auth(request(app).put('/admin/smtp-settings')).send(body);
    expect(res.status).toBe(400);
    expect(await Settings.countDocuments()).toBe(0);
  });

  it('DELETE removes override, 404 if none', async () => {
    await setOverride();
    expect((await auth(request(app).delete('/admin/smtp-settings'))).status).toBe(200);
    expect((await auth(request(app).delete('/admin/smtp-settings'))).status).toBe(404);
  });
});

describe('generic /admin/settings and smtp key', () => {
  it('masks smtp pass in listing', async () => {
    await setOverride();
    await Settings.create({ key: 'other', value: 'v' });
    const res = await auth(request(app).get('/admin/settings'));
    const smtp = res.body.find((s) => s.key === 'smtp');
    expect(smtp.value.pass).toBe('********');
    expect(smtp.value.host).toBe('smtp.test');
    expect(res.body.find((s) => s.key === 'other').value).toBe('v');
  });

  it('rejects PUT and DELETE of key smtp', async () => {
    const put = await auth(request(app).put('/admin/settings/smtp')).send({ value: { host: 'x' } });
    expect(put.status).toBe(400);
    const del = await auth(request(app).delete('/admin/settings/smtp'));
    expect(del.status).toBe(400);
    expect(await Settings.countDocuments()).toBe(0);
  });
});

describe('test mode (.env SMTP set + override)', () => {
  beforeEach(() => {
    process.env.SMTP_HOST = 'env.host';
    process.env.SMTP_USER = 'envuser';
  });

  it('single send uses override and leaves status pending', async () => {
    await setOverride();
    const e = await mk();
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sent: true, testMode: true, status: 'pending' });
    expect(sendMail.mock.calls[0][1]).toMatchObject({ host: 'smtp.test', port: 2525, user: 'u' });
    const db = await Email.findById(e._id);
    expect(db.status).toBe('pending');
    expect(db.sentAt).toBeUndefined();
  });

  it('failed email stays failed after successful test send', async () => {
    await setOverride();
    const e = await mk({ status: 'failed' });
    await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect((await Email.findById(e._id)).status).toBe('failed');
  });

  it('test send can be repeated (not stuck in processing)', async () => {
    await setOverride();
    const e = await mk();
    await auth(request(app).post(`/admin/emails/${e._id}/send`));
    const again = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(again.status).toBe(200);
  });

  it('failure in test mode reports 502 and keeps status', async () => {
    await setOverride();
    sendMail.mockRejectedValueOnce(new Error('x'));
    const e = await mk();
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.status).toBe(502);
    expect((await Email.findById(e._id)).status).toBe('pending');
  });

  it('send-all in test mode keeps everything unsent', async () => {
    await setOverride();
    await mk();
    await mk();
    const res = await auth(request(app).post('/admin/emails/send-all'));
    expect(res.body).toMatchObject({ testMode: true, sent: 2 });
    expect(await Email.countDocuments({ status: 'sent' })).toBe(0);
    expect(await Email.countDocuments({ status: 'pending' })).toBe(2);
  });

  it('generate-and-send in test mode stores the email as unsent', async () => {
    await setOverride();
    const res = await auth(request(app).post('/admin/emails/send')).send({
      to: 'x@y.de', subject: 'T', body: 'B',
    });
    expect(res.status).toBe(201);
    expect((await Email.findById(res.body.id)).status).toBe('pending');
  });

  it('without override, admin send uses .env (no config arg) and marks sent', async () => {
    const e = await mk();
    await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(sendMail.mock.calls[0][1]).toBeUndefined();
    expect((await Email.findById(e._id)).status).toBe('sent');
  });

  it('queue ignores the override when .env has SMTP_HOST', async () => {
    await setOverride();
    const e = await mk();
    await processBatch();
    expect(sendMail.mock.calls[0][1]).toBeUndefined();
    expect((await Email.findById(e._id)).status).toBe('sent');
  });
});

describe('without .env SMTP_HOST', () => {
  it('override is the real config: status becomes sent', async () => {
    await setOverride();
    const e = await mk();
    const res = await auth(request(app).post(`/admin/emails/${e._id}/send`));
    expect(res.body.testMode).toBe(false);
    expect(sendMail.mock.calls[0][1]).toMatchObject({ host: 'smtp.test' });
    expect((await Email.findById(e._id)).status).toBe('sent');
  });

  it('queue uses the override', async () => {
    await setOverride();
    const e = await mk();
    await processBatch();
    expect(sendMail.mock.calls[0][1]).toMatchObject({ host: 'smtp.test', pass: 'secret' });
    expect((await Email.findById(e._id)).status).toBe('sent');
  });

  it('queue uses no config when no override exists', async () => {
    await mk();
    await processBatch();
    expect(sendMail.mock.calls[0][1]).toBeUndefined();
  });
});

describe('smtpConfig.service units', () => {
  it('getEnvSmtpConfig applies defaults and parses env', () => {
    expect(getEnvSmtpConfig()).toMatchObject({ host: undefined, port: 587, secure: false, fromName: 'EmailService' });
    process.env.SMTP_PORT = '465';
    process.env.SMTP_SECURE = 'true';
    expect(getEnvSmtpConfig()).toMatchObject({ port: 465, secure: true });
  });

  it('validateSmtpOverride handles non-objects and coerces port', () => {
    expect(validateSmtpOverride(null).error).toBeDefined();
    expect(validateSmtpOverride([]).error).toBeDefined();
    expect(validateSmtpOverride({ port: '25' }).value).toEqual({ port: 25 });
    expect(validateSmtpOverride({ host: 'a'.repeat(256) }).error).toBeDefined();
  });

  it('maskSmtpConfig handles null and missing pass', () => {
    expect(maskSmtpConfig(null)).toBeNull();
    expect(maskSmtpConfig({ host: 'h' }).pass).toBeUndefined();
  });

  it('getSmtpOverride ignores unknown fields and non-object values', async () => {
    await Settings.create({ key: 'smtp', value: { host: 'h', evil: 1 } });
    expect(await getSmtpOverride()).toEqual({ host: 'h' });
    await Settings.deleteMany({});
    await Settings.create({ key: 'smtp', value: 'str' });
    expect(await getSmtpOverride()).toBeNull();
    await Settings.deleteMany({});
    await Settings.create({ key: 'smtp', value: { evil: 1 } });
    expect(await getSmtpOverride()).toBeNull();
  });
});
