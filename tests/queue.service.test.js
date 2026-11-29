/**
 * Queue tests – retry/failure path of processEmail, stuck-processing recovery, batch ordering.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

vi.mock('../src/services/mailer.service.js', () => ({
  sendMail: vi.fn().mockResolvedValue({ messageId: '<ok@test>' }),
  getTransporter: vi.fn(),
}));
vi.mock('../src/services/exception.service.js', () => ({
  reportException: vi.fn().mockResolvedValue(undefined),
}));

import Email from '../src/models/Email.js';
import Settings from '../src/models/Settings.js';
import { sendMail } from '../src/services/mailer.service.js';
import { reportException } from '../src/services/exception.service.js';
import { processBatch } from '../src/services/queue.service.js';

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
  sendMail.mockReset();
  sendMail.mockResolvedValue({ messageId: '<ok@test>' });
  reportException.mockClear();
});

const mk = (over = {}) => Email.create({ to: 'a@b.de', subject: 'S', body: 'B', ...over });

describe('processBatch', () => {
  it('marks successfully sent emails as sent with sentAt', async () => {
    const e = await mk();
    await processBatch();
    const db = await Email.findById(e._id);
    expect(db.status).toBe('sent');
    expect(db.sentAt).toBeInstanceOf(Date);
    expect(reportException).not.toHaveBeenCalled();
  });

  it('does nothing on an empty queue', async () => {
    await processBatch();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('failure below MAX_RETRIES returns to pending with attempts+1 and lastError', async () => {
    sendMail.mockRejectedValueOnce(new Error('smtp boom'));
    const e = await mk({ attempts: 0 });
    await processBatch();
    const db = await Email.findById(e._id);
    expect(db.status).toBe('pending');
    expect(db.attempts).toBe(1);
    expect(db.lastError).toBe('smtp boom');
    expect(reportException).not.toHaveBeenCalled();
  });

  it('final failure sets failed and reports the exception with ignoreException', async () => {
    sendMail.mockRejectedValueOnce(new Error('final'));
    const e = await mk({ attempts: 2, ignoreException: true });
    await processBatch();
    const db = await Email.findById(e._id);
    expect(db.status).toBe('failed');
    expect(db.attempts).toBe(3);
    expect(db.lastError).toBe('final');
    expect(reportException).toHaveBeenCalledTimes(1);
    const [err, ctx, ignore] = reportException.mock.calls[0];
    expect(err.message).toBe('final');
    expect(ctx).toMatchObject({ emailId: String(e._id), to: 'a@b.de', subject: 'S' });
    expect(ignore).toBe(true);
  });

  it('passes ignoreException=false by default on final failure', async () => {
    sendMail.mockRejectedValueOnce(new Error('x'));
    await mk({ attempts: 2 });
    await processBatch();
    expect(reportException.mock.calls[0][2]).toBe(false);
  });

  it('retries across batches until permanently failed', async () => {
    sendMail.mockRejectedValue(new Error('always'));
    const e = await mk();
    for (let i = 0; i < 3; i++) await processBatch();
    const db = await Email.findById(e._id);
    expect(db.status).toBe('failed');
    expect(db.attempts).toBe(3);
    expect(reportException).toHaveBeenCalledTimes(1);
    await processBatch(); // failed emails are not picked up again
    expect(sendMail).toHaveBeenCalledTimes(3);
  });

  it('passes cc/bcc only when non-empty', async () => {
    await mk({ cc: ['c@x.de'] });
    await processBatch();
    const mail = sendMail.mock.calls[0][0];
    expect(mail.cc).toEqual(['c@x.de']);
    expect(mail.bcc).toBeUndefined();
  });

  it('processes single emails before newsletters', async () => {
    await mk({ type: 'newsletter', subject: 'NL' });
    await mk({ type: 'single', subject: 'SG' });
    await processBatch();
    expect(sendMail.mock.calls[0][0].subject).toBe('SG');
  });

  it('recovers emails stuck in processing and sends them', async () => {
    const e = await mk({ status: 'processing' });
    await Email.collection.updateOne(
      { _id: e._id },
      { $set: { updatedAt: new Date(Date.now() - 10 * 60 * 1000) } }
    );
    await processBatch();
    expect((await Email.findById(e._id)).status).toBe('sent');
  });

  it('leaves recently claimed processing emails alone', async () => {
    const e = await mk({ status: 'processing' });
    await processBatch();
    expect((await Email.findById(e._id)).status).toBe('processing');
    expect(sendMail).not.toHaveBeenCalled();
  });
});
