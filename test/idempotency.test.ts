import express from 'express';
import request from 'supertest';
import { idempotency, stableStringify } from '../src';
import type { IdempotencyDelegate, IdempotencyOptions, IdempotencyRow } from '../src';
import { FakeDelegate } from './fake-delegate';

function build(options: Partial<IdempotencyOptions> = {}, handlerDelayMs = 0) {
  const delegate = new FakeDelegate();
  const counter = { calls: 0 };
  const app = express();
  app.use(express.json());
  app.use(idempotency({ delegate, ...options }));
  app.post('/payments', async (req, res) => {
    counter.calls += 1;
    if (handlerDelayMs) await new Promise((r) => setTimeout(r, handlerDelayMs));
    res.status(201).json({ id: counter.calls, amount: req.body.amount });
  });
  app.post('/boom', (_req, res) => {
    counter.calls += 1;
    res.status(500).json({ error: 'server exploded' });
  });
  app.post('/invalid', (_req, res) => {
    counter.calls += 1;
    res.status(422).json({ error: 'bad input' });
  });
  app.get('/payments', (_req, res) => res.json({ ok: true }));
  return { app, delegate, counter };
}

// The completion write happens after the response is flushed; give it a tick.
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('idempotency middleware', () => {
  it('rejects a protected request without a key (400)', async () => {
    const { app } = build();
    const res = await request(app).post('/payments').send({ amount: 5 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('rejects an invalid key (400)', async () => {
    const { app } = build();
    const res = await request(app).post('/payments').set('Idempotency-Key', 'bad key!').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('lets requests without a key through when required=false', async () => {
    const { app, counter } = build({ required: false });
    const res = await request(app).post('/payments').send({ amount: 1 });
    expect(res.status).toBe(201);
    expect(counter.calls).toBe(1);
  });

  it('ignores unprotected methods', async () => {
    const { app } = build();
    const res = await request(app).get('/payments');
    expect(res.status).toBe(200);
  });

  it('runs the handler once and replays the identical response on retry', async () => {
    const { app, counter } = build();
    const first = await request(app).post('/payments').set('Idempotency-Key', 'k-1').send({ amount: 10 });
    await settle();
    const second = await request(app).post('/payments').set('Idempotency-Key', 'k-1').send({ amount: 10 });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(counter.calls).toBe(1);
  });

  it('treats reordered JSON keys as the same request', async () => {
    const { app, counter } = build();
    await request(app).post('/payments').set('Idempotency-Key', 'k-2').send({ amount: 1, note: 'a' });
    await settle();
    const res = await request(app).post('/payments').set('Idempotency-Key', 'k-2').send({ note: 'a', amount: 1 });
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(counter.calls).toBe(1);
  });

  it('returns 422 when a key is reused with a different payload', async () => {
    const { app, counter } = build();
    await request(app).post('/payments').set('Idempotency-Key', 'k-3').send({ amount: 1 });
    await settle();
    const res = await request(app).post('/payments').set('Idempotency-Key', 'k-3').send({ amount: 999 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSE');
    expect(counter.calls).toBe(1);
  });

  it('lets exactly one of several concurrent duplicates run (others get 409)', async () => {
    const { app, counter } = build({}, 80);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post('/payments').set('Idempotency-Key', 'race').send({ amount: 7 }),
      ),
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);
    expect(counter.calls).toBe(1);
  });

  it('does not remember 5xx responses, so the retry runs again', async () => {
    const { app, counter } = build();
    const first = await request(app).post('/boom').set('Idempotency-Key', 'k-5').send({});
    await settle();
    const second = await request(app).post('/boom').set('Idempotency-Key', 'k-5').send({});
    expect(first.status).toBe(500);
    expect(second.status).toBe(500);
    expect(second.headers['idempotent-replayed']).toBeUndefined();
    expect(counter.calls).toBe(2);
  });

  it('replays 4xx responses (the outcome is deterministic)', async () => {
    const { app, counter } = build();
    await request(app).post('/invalid').set('Idempotency-Key', 'k-6').send({});
    await settle();
    const res = await request(app).post('/invalid').set('Idempotency-Key', 'k-6').send({});
    expect(res.status).toBe(422);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(counter.calls).toBe(1);
  });

  it('keeps different scopes independent', async () => {
    const { app, counter } = build({ scope: (req) => String(req.headers['x-user'] ?? 'anon') });
    await request(app).post('/payments').set('Idempotency-Key', 'same').set('x-user', 'alice').send({ amount: 1 });
    await request(app).post('/payments').set('Idempotency-Key', 'same').set('x-user', 'bob').send({ amount: 1 });
    expect(counter.calls).toBe(2);
  });

  it('does not let a colon in the key or scope cross into another scope', async () => {
    const { app, counter } = build({ scope: (req) => String(req.headers['x-user']) });
    await request(app).post('/payments').set('Idempotency-Key', 'xyz').set('x-user', 't1:u2').send({ amount: 1 });
    await settle();
    const res = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'u2:xyz')
      .set('x-user', 't1')
      .send({ amount: 1 });
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(counter.calls).toBe(2);
  });

  it('accepts a delegate whose status column is a plain string, as Prisma generates it', () => {
    // Compile-time check: ts-jest and `npm run lint` fail here if the types stop matching Prisma's.
    type PrismaRow = Omit<IdempotencyRow, 'status'> & { status: string; createdAt: Date };
    type PrismaLike = Omit<IdempotencyDelegate, 'findUnique'> & {
      findUnique(args: { where: { key: string } }): Promise<PrismaRow | null>;
    };
    const accept = (delegate: PrismaLike): IdempotencyDelegate => delegate;
    expect(accept).toBeInstanceOf(Function);
  });

  it('replaces an expired completed record', async () => {
    const { app, delegate, counter } = build();
    await request(app).post('/payments').set('Idempotency-Key', 'k-7').send({ amount: 1 });
    await settle();
    const row = delegate.rows.get('global:k-7')!;
    row.expiresAt = new Date(Date.now() - 1000);
    const res = await request(app).post('/payments').set('Idempotency-Key', 'k-7').send({ amount: 1 });
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(counter.calls).toBe(2);
  });

  it('answers 409 REQUEST_STATUS_UNKNOWN for a stale processing claim by default', async () => {
    const { app, delegate } = build();
    await delegate.create({
      data: {
        key: 'global:stale',
        scope: 'global',
        requestHash: (await import('../src')).hashRequest('POST', '/payments', { amount: 1 }),
        status: 'processing',
        responseStatus: null,
        responseBody: null,
        responseContentType: null,
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    const res = await request(app).post('/payments').set('Idempotency-Key', 'stale').send({ amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('REQUEST_STATUS_UNKNOWN');
  });

  it('reclaims a stale processing claim when onStaleProcessing=reclaim', async () => {
    const { app, delegate, counter } = build({ onStaleProcessing: 'reclaim' });
    await delegate.create({
      data: {
        key: 'global:stale2',
        scope: 'global',
        requestHash: (await import('../src')).hashRequest('POST', '/payments', { amount: 1 }),
        status: 'processing',
        responseStatus: null,
        responseBody: null,
        responseContentType: null,
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    const res = await request(app).post('/payments').set('Idempotency-Key', 'stale2').send({ amount: 1 });
    expect(res.status).toBe(201);
    expect(counter.calls).toBe(1);
  });

  it('retries writes the database rolled back because of a deadlock (P2034)', async () => {
    const { app, delegate, counter } = build();
    const failOnce = <A, R>(write: (args: A) => Promise<R>) => {
      let failed = false;
      return async (args: A): Promise<R> => {
        if (failed) return write(args);
        failed = true;
        throw Object.assign(new Error('deadlock'), { code: 'P2034' });
      };
    };
    delegate.create = failOnce(delegate.create.bind(delegate));
    delegate.updateMany = failOnce(delegate.updateMany.bind(delegate));
    const first = await request(app).post('/payments').set('Idempotency-Key', 'k-8').send({ amount: 1 });
    expect(first.status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    const retry = await request(app).post('/payments').set('Idempotency-Key', 'k-8').send({ amount: 1 });
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(counter.calls).toBe(1);
  });

  it('forwards unexpected database errors to Express error handling', async () => {
    const delegate = new FakeDelegate();
    delegate.create = async () => {
      throw new Error('connection lost');
    };
    const app = express();
    app.use(express.json());
    app.use(idempotency({ delegate }));
    app.post('/payments', (_req, res) => res.json({}));
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ message: err.message });
    });
    const res = await request(app).post('/payments').set('Idempotency-Key', 'k-9').send({});
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('connection lost');
  });
});

describe('stableStringify', () => {
  it('is independent of key order, recursively', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      stableStringify({ a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }),
    );
  });
});
