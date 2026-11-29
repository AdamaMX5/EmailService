/**
 * Exception & Edge-Case Tests – Email Service
 *
 * Tests authentication failures, validation errors, conflict states, and
 * edge cases. Uses real JWT verification (RS256) with test keys generated
 * at runtime. axios is mocked to return the test public key.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import jwt from 'jsonwebtoken';

// Generate RSA key pairs synchronously before any mocking
const { privateKey: testPrivateKey, publicKey: testPublicKey } = vi.hoisted(() => {
  const { generateKeyPairSync } = require('node:crypto');
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
});

const { privateKey: wrongPrivateKey } = vi.hoisted(() => {
  const { generateKeyPairSync } = require('node:crypto');
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
});

// Mock axios so jwtAuth fetches our test public key instead of the real server
vi.mock('axios', () => ({
  default: {
    get: vi.fn().mockResolvedValue({
      data: { status: 'ok', algorithm: 'RS256', public_key: testPublicKey },
    }),
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

// Mock sendMail to avoid real SMTP calls
vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: '<test@test>' }),
  getTransporter: vi.fn(),
}));

process.env.API_KEY = 'test-api-key-0123456789abcdef0123456789';
process.env.AUTH_PUBLIC_KEY_URL = 'https://mock.internal/jwt/public-key';

import app from '../src/app.js';
import Email from '../src/models/Email.js';
import Settings from '../src/models/Settings.js';

/** Signs a JWT with the given private key and optional options. */
function makeToken(payload, key = testPrivateKey, options = {}) {
  return jwt.sign(payload, key, { algorithm: 'RS256', expiresIn: '1h', ...options });
}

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
// Microservice API Key Errors
// ---------------------------------------------------------------------------

describe('POST /emails – API key errors', () => {
  const payload = { to: 'a@b.com', subject: 'S', body: 'B' };

  it('returns 401 when X-Api-Key header is missing', async () => {
    const res = await request(app).post('/emails').send(payload);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Unauthorized');
  });

  it('returns 403 when X-Api-Key is wrong', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'wrong-key')
      .send(payload);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Forbidden');
  });
});

// ---------------------------------------------------------------------------
// Request Validation Errors
// ---------------------------------------------------------------------------

describe('POST /emails – validation errors', () => {
  it('returns 400 when `to` is missing', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({ subject: 'S', body: 'B' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
  });

  it('returns 400 when `subject` is missing', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({ to: 'a@b.com', body: 'B' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when `body` is missing', async () => {
    const res = await request(app)
      .post('/emails')
      .set('x-api-key', 'test-api-key-0123456789abcdef0123456789')
      .send({ to: 'a@b.com', subject: 'S' });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// JWT Authentication Errors (real RS256 verification)
// ---------------------------------------------------------------------------

describe('GET /emails – JWT auth errors', () => {
  it('returns 401 when Authorization header is absent', async () => {
    const res = await request(app).get('/emails');
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/Bearer token required/i);
  });

  it('returns 401 when JWT is signed with the wrong private key', async () => {
    const token = makeToken({ sub: 'user', roles: ['ADMIN'] }, wrongPrivateKey);
    const res = await request(app)
      .get('/emails')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/invalid token/i);
  });

  it('returns 401 with "Token expired" message for an expired JWT', async () => {
    const token = makeToken({ sub: 'user', roles: ['ADMIN'] }, testPrivateKey, {
      expiresIn: '-1s',
    });
    const res = await request(app)
      .get('/emails')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/expired/i);
  });

  it('returns 401 for a completely malformed token string', async () => {
    const res = await request(app)
      .get('/emails')
      .set('Authorization', 'Bearer not.a.valid.jwt');
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Admin Role Errors
// ---------------------------------------------------------------------------

describe('GET /emails – role errors', () => {
  it('returns 403 when JWT role is "user" instead of "ADMIN"', async () => {
    const token = makeToken({ sub: 'user', roles: ['user'] });
    const res = await request(app)
      .get('/emails')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Forbidden');
  });

  it('returns 403 when JWT has no roles claim', async () => {
    const token = makeToken({ sub: 'user' });
    const res = await request(app)
      .get('/emails')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('returns 403 when JWT role claim is a string instead of array (non-admin)', async () => {
    const token = makeToken({ sub: 'user', role: 'user' });
    const res = await request(app)
      .get('/emails')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Not Found
// ---------------------------------------------------------------------------

describe('GET /emails/:id – not found', () => {
  it('returns 404 for a non-existent ObjectId', async () => {
    const fakeId = new mongoose.Types.ObjectId();
    const token = makeToken({ sub: 'admin', roles: ['ADMIN'] });

    const res = await request(app)
      .get(`/emails/${fakeId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Not Found');
  });
});

// ---------------------------------------------------------------------------
// Conflict – cancel non-pending email
// ---------------------------------------------------------------------------

describe('DELETE /emails/:id – conflict errors', () => {
  const token = () => makeToken({ sub: 'admin', roles: ['ADMIN'] });

  it('returns 409 when trying to cancel a sent email', async () => {
    const email = await Email.create({ to: 'x@y.com', subject: 'S', body: 'B', status: 'sent' });
    const res = await request(app)
      .delete(`/emails/${email._id}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Conflict');
  });

  it('returns 409 when trying to cancel a processing email', async () => {
    const email = await Email.create({
      to: 'x@y.com',
      subject: 'S',
      body: 'B',
      status: 'processing',
    });
    const res = await request(app)
      .delete(`/emails/${email._id}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(409);
  });

  it('returns 409 when trying to cancel a failed email', async () => {
    const email = await Email.create({ to: 'x@y.com', subject: 'S', body: 'B', status: 'failed' });
    const res = await request(app)
      .delete(`/emails/${email._id}`)
      .set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(409);
  });
});

// ---------------------------------------------------------------------------
// Admin route validation errors
// ---------------------------------------------------------------------------

describe('POST /admin/emails – validation errors', () => {
  const token = () => makeToken({ sub: 'admin', roles: ['ADMIN'] });

  it('returns 400 when `to` is missing', async () => {
    const res = await request(app)
      .post('/admin/emails')
      .set('Authorization', `Bearer ${token()}`)
      .send({ subject: 'S', body: 'B' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when `subject` is missing', async () => {
    const res = await request(app)
      .post('/admin/emails')
      .set('Authorization', `Bearer ${token()}`)
      .send({ to: 'a@b.com', body: 'B' });
    expect(res.status).toBe(400);
  });
});

describe('PUT /admin/settings/:key – validation errors', () => {
  const token = () => makeToken({ sub: 'admin', roles: ['ADMIN'] });

  it('returns 400 when `value` is missing', async () => {
    const res = await request(app)
      .put('/admin/settings/someKey')
      .set('Authorization', `Bearer ${token()}`)
      .send({ description: 'no value field' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/value is required/i);
  });
});

describe('DELETE /admin/settings/:key – not found', () => {
  const token = () => makeToken({ sub: 'admin', roles: ['ADMIN'] });

  it('returns 404 for a non-existent key', async () => {
    const res = await request(app)
      .delete('/admin/settings/doesNotExist')
      .set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(404);
  });
});

describe('Admin routes – unauthenticated access', () => {
  it('returns 401 when accessing /admin/settings without JWT', async () => {
    const res = await request(app).get('/admin/settings');
    expect(res.status).toBe(401);
  });

  it('returns 401 when accessing /admin/emails without JWT', async () => {
    const res = await request(app)
      .post('/admin/emails')
      .send({ to: 'a@b.com', subject: 'S', body: 'B' });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Unknown routes
// ---------------------------------------------------------------------------

describe('Unknown routes', () => {
  it('returns 404 for an unknown path', async () => {
    const res = await request(app).get('/this/does/not/exist');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Not Found');
  });
});
