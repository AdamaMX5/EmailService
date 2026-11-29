/**
 * Success Tests – Email Service
 *
 * Tests the happy path of all major API features.
 * jwtAuth is mocked so that any Bearer token is accepted and req.user is set to an admin.
 * The mailer and exception service are mocked to avoid real network calls.
 * MongoDB is provided by an in-memory server.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// Mock jwtAuth to always pass with an admin user
vi.mock('../src/middleware/jwtAuth.js', () => ({
  jwtAuth: vi.fn((req, res, next) => {
    req.user = { sub: 'admin-user-1', roles: ['ADMIN'] };
    next();
  }),
  fetchPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
  getPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
}));

// Mock sendMail to avoid real SMTP calls
vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: '<success@test>' }),
  getTransporter: vi.fn(),
}));

// Mock exception service to avoid side effects
vi.mock('../src/services/exception.service.js', () => ({
  reportException: vi.fn().mockResolvedValue(undefined),
}));

process.env.API_KEY = 'test-api-key-0123456789abcdef0123456789';

import app from '../src/app.js';
import Email from '../src/models/Email.js';
import Settings from '../src/models/Settings.js';

let mongod;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await Email.deleteMany({});
  await Settings.deleteMany({});
});

// ---------------------------------------------------------------------------

describe('GET /health', () => {
  it('returns status ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('email-service');
  });
});

// ---------------------------------------------------------------------------

describe('POST /emails – Queue email (microservice)', () => {
  it('queues a single email and returns 201 with priority 1', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({ to: 'user@example.com', subject: 'Hello', body: 'World' });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.priority).toBe(1);
    expect(res.body.status).toBe('pending');
  });

  it('queues a newsletter with priority 2', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({
        to: 'subscribers@example.com',
        subject: 'Monthly Newsletter',
        body: '<h1>Hello</h1>',
        type: 'newsletter',
        isHtml: true,
      });

    expect(res.status).toBe(201);
    expect(res.body.priority).toBe(2);
  });

  it('persists the email to MongoDB', async () => {
    await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({ to: 'stored@example.com', subject: 'Persist test', body: 'Body' });

    const doc = await Email.findOne({ to: 'stored@example.com' });
    expect(doc).not.toBeNull();
    expect(doc.status).toBe('pending');
    expect(doc.subject).toBe('Persist test');
  });

  it('stores optional fields (cc, bcc, metadata)', async () => {
    await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({
        to: 'main@example.com',
        cc: ['copy@example.com'],
        bcc: ['blind@example.com'],
        subject: 'Full email',
        body: 'All fields',
        metadata: { orderId: '42' },
      });

    const doc = await Email.findOne({ to: 'main@example.com' });
    expect(doc.cc).toContain('copy@example.com');
    expect(doc.bcc).toContain('blind@example.com');
    expect(doc.metadata.orderId).toBe('42');
  });
});

// ---------------------------------------------------------------------------

describe('GET /emails – List emails (admin)', () => {
  it('returns all emails', async () => {
    await Email.create({ to: 'a@b.com', subject: 'S1', body: 'B1' });
    await Email.create({ to: 'c@d.com', subject: 'S2', body: 'B2' });

    const res = await request(app)
      .get('/emails')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.emails).toHaveLength(2);
    expect(res.body.total).toBe(2);
    expect(res.body.page).toBe(1);
  });

  it('filters by status', async () => {
    await Email.create({ to: 'a@b.com', subject: 'S', body: 'B', status: 'sent' });
    await Email.create({ to: 'b@c.com', subject: 'S', body: 'B', status: 'pending' });

    const res = await request(app)
      .get('/emails?status=sent')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.emails).toHaveLength(1);
    expect(res.body.emails[0].status).toBe('sent');
  });

  it('filters by type', async () => {
    await Email.create({ to: 'a@b.com', subject: 'S', body: 'B', type: 'newsletter' });
    await Email.create({ to: 'c@d.com', subject: 'S', body: 'B', type: 'single' });

    const res = await request(app)
      .get('/emails?type=newsletter')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.emails).toHaveLength(1);
    expect(res.body.emails[0].type).toBe('newsletter');
  });
});

// ---------------------------------------------------------------------------

describe('GET /emails/:id – Get single email (admin)', () => {
  it('returns the email document', async () => {
    const email = await Email.create({ to: 'x@y.com', subject: 'Find me', body: 'Here' });

    const res = await request(app)
      .get(`/emails/${email._id}`)
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.to).toBe('x@y.com');
    expect(res.body.subject).toBe('Find me');
  });
});

// ---------------------------------------------------------------------------

describe('DELETE /emails/:id – Cancel pending email (admin)', () => {
  it('deletes a pending email and returns 200', async () => {
    const email = await Email.create({
      to: 'cancel@test.com',
      subject: 'Cancel me',
      body: 'Bye',
      status: 'pending',
    });

    const res = await request(app)
      .delete(`/emails/${email._id}`)
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Email cancelled');

    const deleted = await Email.findById(email._id);
    expect(deleted).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe('POST /admin/emails – Admin sends email', () => {
  it('queues an email as admin and returns 201', async () => {
    const res = await request(app)
      .post('/admin/emails')
      .set('Authorization', 'Bearer any-token')
      .send({ to: 'recipient@test.com', subject: 'Admin email', body: 'From admin' });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.status).toBe('pending');
  });

  it('stores sentByAdmin metadata', async () => {
    await request(app)
      .post('/admin/emails')
      .set('Authorization', 'Bearer any-token')
      .send({ to: 'r@t.com', subject: 'Audit', body: 'Body' });

    const doc = await Email.findOne({ to: 'r@t.com' });
    expect(doc.metadata.sentByAdmin).toBe('admin-user-1');
  });
});

// ---------------------------------------------------------------------------

describe('GET /admin/settings – Retrieve settings', () => {
  it('returns all settings', async () => {
    await Settings.create({ key: 'maxBatchSize', value: 100 });
    await Settings.create({ key: 'retryDelay', value: 60 });

    const res = await request(app)
      .get('/admin/settings')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
  });

  it('returns empty array when no settings exist', async () => {
    const res = await request(app)
      .get('/admin/settings')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------

describe('PUT /admin/settings/:key – Create or update setting', () => {
  it('creates a new setting', async () => {
    const res = await request(app)
      .put('/admin/settings/smtpBatchSize')
      .set('Authorization', 'Bearer any-token')
      .send({ value: 50, description: 'Emails per SMTP batch' });

    expect(res.status).toBe(200);
    expect(res.body.key).toBe('smtpBatchSize');
    expect(res.body.value).toBe(50);
    expect(res.body.description).toBe('Emails per SMTP batch');
  });

  it('updates an existing setting', async () => {
    await Settings.create({ key: 'retries', value: 3 });

    const res = await request(app)
      .put('/admin/settings/retries')
      .set('Authorization', 'Bearer any-token')
      .send({ value: 5 });

    expect(res.status).toBe(200);
    expect(res.body.value).toBe(5);
  });
});

// ---------------------------------------------------------------------------

describe('DELETE /admin/settings/:key – Remove setting', () => {
  it('deletes an existing setting', async () => {
    await Settings.create({ key: 'obsoleteSetting', value: 'yes' });

    const res = await request(app)
      .delete('/admin/settings/obsoleteSetting')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Setting deleted');

    const setting = await Settings.findOne({ key: 'obsoleteSetting' });
    expect(setting).toBeNull();
  });
});
