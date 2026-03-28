/**
 * Admin Logs Endpoint Tests
 *
 * Tests GET /admin/logs – the in-memory log buffer endpoint.
 * jwtAuth is mocked so any Bearer token is accepted as an admin.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// Mock jwtAuth to always pass with an admin user
vi.mock('../src/middleware/jwtAuth.js', () => ({
  jwtAuth: vi.fn((req, res, next) => {
    req.user = { sub: 'admin-user-1', roles: ['admin'] };
    next();
  }),
  fetchPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
  getPublicKey: vi.fn().mockResolvedValue('mock-public-key'),
}));

vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: '<test@test>' }),
  getTransporter: vi.fn(),
}));

vi.mock('../src/services/exception.service.js', () => ({
  reportException: vi.fn().mockResolvedValue(undefined),
}));

process.env.API_KEY = 'test-api-key';

import app from '../src/app.js';
import { clearLogs, addLog } from '../src/log_buffer.js';

beforeEach(() => {
  clearLogs();
});

// ---------------------------------------------------------------------------

describe('GET /admin/logs – response structure', () => {
  it('returns status ok with correct envelope fields', async () => {
    addLog('INFO', 'hello from test');

    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.total).toBe('number');
    expect(typeof res.body.returned).toBe('number');
    expect(res.body.returned).toBe(res.body.logs.length);
    expect(Array.isArray(res.body.logs)).toBe(true);
    expect(res.body.query).toMatchObject({ minutes: 5, limit: 200, offset: 0 });
  });

  it('each log entry has ts, level, message, and request_id fields', async () => {
    addLog('INFO', 'structured entry');

    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    const entry = res.body.logs.find((l) => l.message === 'structured entry');
    expect(entry).toBeDefined();
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(entry.level).toBe('INFO');
    expect('request_id' in entry).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('GET /admin/logs – level filtering', () => {
  it('filters by minimum level, excluding lower-level entries', async () => {
    addLog('DEBUG', 'debug message');
    addLog('INFO', 'info message');
    addLog('ERROR', 'error message');

    const res = await request(app)
      .get('/admin/logs?level=ERROR')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    const levels = res.body.logs.map((l) => l.level);
    expect(levels).toContain('ERROR');
    expect(levels).not.toContain('DEBUG');
    expect(levels).not.toContain('INFO');
  });

  it('returns all entries when no level filter is given', async () => {
    addLog('DEBUG', 'a');
    addLog('WARNING', 'b');
    addLog('CRITICAL', 'c');

    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThanOrEqual(3);
  });
});

// ---------------------------------------------------------------------------

describe('GET /admin/logs – pagination', () => {
  it('respects limit and offset', async () => {
    for (let i = 0; i < 10; i++) addLog('INFO', `msg-${i}`);

    const res = await request(app)
      .get('/admin/logs?limit=4&offset=2')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(200);
    expect(res.body.returned).toBe(4);
    expect(res.body.query.limit).toBe(4);
    expect(res.body.query.offset).toBe(2);
  });
});

// ---------------------------------------------------------------------------

describe('GET /admin/logs – parameter validation', () => {
  it('rejects minutes below 0.1', async () => {
    const res = await request(app)
      .get('/admin/logs?minutes=0')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
  });

  it('rejects an unknown log level', async () => {
    const res = await request(app)
      .get('/admin/logs?level=VERBOSE')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
  });

  it('rejects limit above 1000', async () => {
    const res = await request(app)
      .get('/admin/logs?limit=1001')
      .set('Authorization', 'Bearer any-token');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Bad Request');
  });
});

// ---------------------------------------------------------------------------

describe('GET /admin/logs – authentication guard', () => {
  it('returns 401 when no Authorization header is provided', async () => {
    // Use real jwtAuth for this test by temporarily un-mocking — instead we
    // rely on the fact that the mock passes through; to test the guard we
    // switch the mock to reject.
    const { jwtAuth } = await import('../src/middleware/jwtAuth.js');
    jwtAuth.mockImplementationOnce((req, res) => {
      res.status(401).json({ error: 'Unauthorized', message: 'Missing token' });
    });

    const res = await request(app).get('/admin/logs');
    expect(res.status).toBe(401);
  });
});
