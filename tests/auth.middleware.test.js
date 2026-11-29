/**
 * Auth middleware tests: requireAdmin, jwtAuth (key parsing/caching/verification), apiKey.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';

const axiosGet = vi.hoisted(() => vi.fn());
vi.mock('axios', () => ({ default: { get: axiosGet, post: vi.fn() } }));

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const other = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const mockRes = () => {
  const res = { statusCode: null, body: null };
  res.status = vi.fn((c) => { res.statusCode = c; return res; });
  res.json = vi.fn((b) => { res.body = b; return res; });
  return res;
};

// ---------------------------------------------------------------- requireAdmin
describe('requireAdmin', () => {
  let requireAdmin;
  beforeEach(async () => {
    ({ requireAdmin } = await import('../src/middleware/requireAdmin.js'));
  });
  const run = (user) => {
    const res = mockRes();
    const next = vi.fn();
    requireAdmin({ user }, res, next);
    return { res, next };
  };

  it('accepts roles containing ADMIN', () => {
    const { next, res } = run({ roles: ['CONSUMER', 'ADMIN'] });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each([
    ['lowercase admin', { roles: ['admin'] }],
    ['role string claim', { role: 'ADMIN' }],
    ['roles as string', { roles: 'ADMIN' }],
    ['roles as object', { roles: { ADMIN: true } }],
    ['empty roles', { roles: [] }],
    ['no user', undefined],
    ['null roles', { roles: null }],
  ])('rejects %s with 403', (_n, user) => {
    const { res, next } = run(user);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- jwtAuth
describe('jwtAuth', () => {
  let mod;
  beforeEach(async () => {
    vi.resetModules();
    axiosGet.mockReset();
    axiosGet.mockResolvedValue({ data: { status: 'ok', algorithm: 'RS256', public_key: publicKey } });
    mod = await import('../src/middleware/jwtAuth.js');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const sign = (payload = { sub: 'u1', roles: ['ADMIN'] }, opts = {}, key = privateKey) =>
    jwt.sign(payload, key, { algorithm: 'RS256', ...opts });
  const call = async (authorization) => {
    const req = { headers: authorization ? { authorization } : {} };
    const res = mockRes();
    const next = vi.fn();
    await mod.jwtAuth(req, res, next);
    return { req, res, next };
  };

  describe('parsePublicKeyResponse', () => {
    it('returns a valid PEM key', () => {
      expect(mod.parsePublicKeyResponse({ algorithm: 'RS256', public_key: publicKey })).toBe(publicKey);
    });
    it('accepts a response without algorithm field', () => {
      expect(mod.parsePublicKeyResponse({ public_key: publicKey })).toBe(publicKey);
    });
    it.each([
      ['missing key', { algorithm: 'RS256' }],
      ['non-string key', { public_key: 42 }],
      ['non-PEM key', { public_key: 'garbage' }],
      ['undefined data', undefined],
      ['wrong algorithm', { algorithm: 'HS256', public_key: publicKey }],
    ])('throws on %s', (_n, data) => {
      expect(() => mod.parsePublicKeyResponse(data)).toThrow();
    });
  });

  describe('fetchPublicKey / getPublicKey', () => {
    it('calls axios.get with a timeout and caches the key', async () => {
      await mod.getPublicKey();
      await mod.getPublicKey();
      expect(axiosGet).toHaveBeenCalledTimes(1);
      expect(axiosGet.mock.calls[0][1]).toMatchObject({ timeout: expect.any(Number) });
    });

    it('uses AUTH_PUBLIC_KEY_URL when set', async () => {
      process.env.AUTH_PUBLIC_KEY_URL = 'http://auth.test/key';
      try {
        await mod.fetchPublicKey();
        expect(axiosGet.mock.calls[0][0]).toBe('http://auth.test/key');
      } finally {
        delete process.env.AUTH_PUBLIC_KEY_URL;
      }
    });

    it('refetches after the cache TTL expired', async () => {
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(1_000);
      await mod.getPublicKey();
      now.mockReturnValue(1_000 + 61 * 60 * 1000);
      await mod.getPublicKey();
      expect(axiosGet).toHaveBeenCalledTimes(2);
    });

    it('rejects non-https key URL in production without fetching', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.AUTH_PUBLIC_KEY_URL = 'http://auth.test/key';
      process.env.NODE_ENV = 'production';
      try {
        await expect(mod.fetchPublicKey()).rejects.toThrow(/https/);
        expect(axiosGet).not.toHaveBeenCalled();
      } finally {
        delete process.env.AUTH_PUBLIC_KEY_URL;
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('allows an https URL in production', async () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await expect(mod.fetchPublicKey()).resolves.toBe(publicKey);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('propagates the failure when no key is cached', async () => {
      axiosGet.mockRejectedValueOnce(new Error('auth down'));
      await expect(mod.getPublicKey()).rejects.toThrow('auth down');
    });

    it('shares one request between concurrent refreshes', async () => {
      await Promise.all([mod.getPublicKey(), mod.getPublicKey(), mod.getPublicKey()]);
      expect(axiosGet).toHaveBeenCalledTimes(1);
    });

    it('keeps using the stale key when a refresh fails', async () => {
      const now = vi.spyOn(Date, 'now');
      now.mockReturnValue(1_000);
      await mod.getPublicKey();
      now.mockReturnValue(1_000 + 61 * 60 * 1000);
      axiosGet.mockRejectedValueOnce(new Error('auth down'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(mod.getPublicKey()).resolves.toBe(publicKey);
      expect(axiosGet).toHaveBeenCalledTimes(2);
    });

    it('does not cache a bad key', async () => {
      axiosGet.mockResolvedValueOnce({ data: { public_key: 'garbage' } });
      await expect(mod.getPublicKey()).rejects.toThrow();
      await expect(mod.getPublicKey()).resolves.toBe(publicKey);
      expect(axiosGet).toHaveBeenCalledTimes(2);
    });
  });

  describe('middleware', () => {
    it('401 without bearer header', async () => {
      expect((await call()).res.statusCode).toBe(401);
      expect((await call('Basic abc')).res.statusCode).toBe(401);
    });

    it('sets req.user for a valid token', async () => {
      const { req, next } = await call(`Bearer ${sign()}`);
      expect(next).toHaveBeenCalled();
      expect(req.user).toMatchObject({ sub: 'u1', roles: ['ADMIN'] });
    });

    it('401 for expired token', async () => {
      const { res, next } = await call(`Bearer ${sign({ sub: 'u' }, { expiresIn: -10 })}`);
      expect(res.statusCode).toBe(401);
      expect(res.body.message).toBe('Token expired');
      expect(next).not.toHaveBeenCalled();
    });

    it('401 for token signed with a different key', async () => {
      const { res } = await call(`Bearer ${sign({ sub: 'u' }, {}, other.privateKey)}`);
      expect(res.statusCode).toBe(401);
    });

    it('401 for garbage token', async () => {
      expect((await call('Bearer nonsense')).res.statusCode).toBe(401);
    });

    it('401 for HS256 token forged with the public key (algorithm confusion)', async () => {
      const forged = jwt.sign({ sub: 'evil', roles: ['ADMIN'] }, publicKey, { algorithm: 'HS256' });
      const { res, next } = await call(`Bearer ${forged}`);
      expect(res.statusCode).toBe(401);
      expect(next).not.toHaveBeenCalled();
    });

    it('401 for alg none token', async () => {
      const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'x', roles: ['ADMIN'] })}.`;
      expect((await call(`Bearer ${none}`)).res.statusCode).toBe(401);
    });

    it('503 when the key cannot be fetched', async () => {
      axiosGet.mockRejectedValue(new Error('network'));
      const { res, next } = await call(`Bearer ${sign()}`);
      expect(res.statusCode).toBe(503);
      expect(next).not.toHaveBeenCalled();
    });

    it('503 when the key response is invalid, and recovers afterwards', async () => {
      axiosGet.mockResolvedValueOnce({ data: { public_key: 'garbage' } });
      expect((await call(`Bearer ${sign()}`)).res.statusCode).toBe(503);
      expect((await call(`Bearer ${sign()}`)).next).toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------- apiKey
const LONG = (c) => c.repeat(40);

describe('apiKey', () => {
  let apiKey;
  let saved;
  const isKeyVar = (k) => k === 'API_KEY' || k.startsWith('INTERNAL_API_KEY_');

  beforeEach(async () => {
    saved = {};
    for (const k of Object.keys(process.env)) {
      if (isKeyVar(k)) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
    }
    ({ apiKey } = await import('../src/middleware/apiKey.js'));
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (isKeyVar(k)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  const run = (key) => {
    const req = { headers: key === undefined ? {} : { 'x-api-key': key } };
    const res = mockRes();
    const next = vi.fn();
    apiKey(req, res, next);
    return { req, res, next };
  };

  it('accepts INTERNAL_API_KEY_<NAME> and sets lowercase callerService', () => {
    process.env.INTERNAL_API_KEY_GIT_SERVICE = LONG('g');
    const { req, next } = run(LONG('g'));
    expect(next).toHaveBeenCalled();
    expect(req.callerService).toBe('git_service');
  });

  it('distinguishes multiple services', () => {
    process.env.INTERNAL_API_KEY_A = LONG('a');
    process.env.INTERNAL_API_KEY_B = LONG('b');
    expect(run(LONG('b')).req.callerService).toBe('b');
    expect(run(LONG('a')).req.callerService).toBe('a');
  });

  it('accepts legacy API_KEY as "legacy"', () => {
    process.env.API_KEY = LONG('o');
    expect(run(LONG('o')).req.callerService).toBe('legacy');
  });

  it('warns about the legacy key only once', async () => {
    vi.resetModules();
    const fresh = (await import('../src/middleware/apiKey.js')).apiKey;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.API_KEY = LONG('o');
    for (let i = 0; i < 3; i++) {
      fresh({ headers: { 'x-api-key': LONG('o') } }, mockRes(), vi.fn());
    }
    const legacyWarns = warn.mock.calls.filter((c) => String(c[0]).includes('Deprecated'));
    expect(legacyWarns).toHaveLength(1);
    warn.mockRestore();
  });

  it('does not warn for per-service keys', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.INTERNAL_API_KEY_Z = LONG('z');
    run(LONG('z'));
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('Deprecated'))).toHaveLength(0);
    warn.mockRestore();
  });

  it('403 for wrong key, no next', () => {
    process.env.INTERNAL_API_KEY_X = LONG('r');
    const { res, next } = run('wrong');
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('401 for missing or non-string key', () => {
    process.env.INTERNAL_API_KEY_X = LONG('r');
    expect(run(undefined).res.statusCode).toBe(401);
    expect(run('').res.statusCode).toBe(401);
    expect(run([LONG('r')]).res.statusCode).toBe(401);
  });

  it('ignores empty env values (empty key cannot match)', () => {
    process.env.INTERNAL_API_KEY_X = '';
    process.env.API_KEY = '';
    expect(run('anything').res.statusCode).toBe(403);
  });

  it('403 for everything when no keys are configured', () => {
    expect(run('x').res.statusCode).toBe(403);
  });

  it('does not accept a prefix or longer variant of a valid key', () => {
    process.env.INTERNAL_API_KEY_X = LONG('s');
    expect(run(LONG('s').slice(1)).res.statusCode).toBe(403);
    expect(run(LONG('s') + 'x').res.statusCode).toBe(403);
  });

  it('ignores keys shorter than 32 chars (they cannot be used even with exact match)', () => {
    process.env.INTERNAL_API_KEY_X = 'short-key';
    process.env.API_KEY = 'test-api-key';
    expect(run('short-key').res.statusCode).toBe(403);
    expect(run('test-api-key').res.statusCode).toBe(403);
  });

  it('ignores placeholder keys starting with changeme', () => {
    const weak = 'changeme' + 'x'.repeat(40);
    process.env.INTERNAL_API_KEY_X = weak;
    expect(run(weak).res.statusCode).toBe(403);
  });

  it('accepts a key of exactly 32 chars', () => {
    process.env.INTERNAL_API_KEY_X = 'k'.repeat(32);
    expect(run('k'.repeat(32)).req.callerService).toBe('x');
  });

  it('a weak key does not disable other valid keys', () => {
    process.env.INTERNAL_API_KEY_WEAK = 'weak';
    process.env.INTERNAL_API_KEY_GOOD = LONG('g');
    expect(run(LONG('g')).req.callerService).toBe('good');
  });
});
