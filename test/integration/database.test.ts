import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { idempotency } from '../../src';
import type { IdempotencyDelegate, IdempotencyOptions } from '../../src';

const db = process.env.DB || 'sqlite';
const clientPath = path.join(__dirname, '.generated', db, 'client');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PrismaClient } = require(clientPath);
const prisma: { idempotencyKey: IdempotencyDelegate; $disconnect(): Promise<void> } = new PrismaClient();
const table = prisma.idempotencyKey;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const servers: http.Server[] = [];

type Handler = (req: express.Request, res: express.Response, run: number) => unknown;

async function start(handler: Handler, options: Partial<IdempotencyOptions> = {}) {
  const counter = { runs: 0 };
  const app = express();
  app.use(express.json());
  app.use(idempotency({ delegate: table, scope: (req) => String(req.headers['x-user'] ?? 'global'), ...options }));
  app.post('/payments', (req, res, next) => {
    counter.runs += 1;
    Promise.resolve(handler(req, res, counter.runs)).catch(next);
  });
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ message: err.message });
  });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  servers.push(server);
  return { counter, port: (server.address() as AddressInfo).port };
}

async function pay(port: number, key: string, user = 'global', signal?: AbortSignal) {
  const res = await fetch(`http://127.0.0.1:${port}/payments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-user': user },
    body: '{"amount":10}',
    signal,
  });
  const text = await res.text();
  return { status: res.status, text, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

async function waitForStatus(key: string, status: string) {
  for (let i = 0; i < 100; i += 1) {
    const row = await table.findUnique({ where: { key } });
    if (row?.status === status) return row;
    await sleep(30);
  }
  throw new Error(`row ${key} never became ${status}`);
}

const expire = (key: string) =>
  table.updateMany({ where: { key }, data: { expiresAt: new Date(Date.now() - 60_000) } });

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  await prisma.$disconnect();
});

describe(`real ${db} database`, () => {
  it('runs the handler once for 20 simultaneous requests, then replays', async () => {
    const { port, counter } = await start(async (_req, res, run) => {
      await sleep(1000);
      res.status(201).json({ run });
    });
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 20 }, () => pay(port, key)));
    expect(all.filter((r) => r.status === 201 && !r.replayed)).toHaveLength(1);
    expect(all.filter((r) => r.status === 409 || r.replayed)).toHaveLength(19);
    await waitForStatus(`global:${key}`, 'completed');
    expect(await pay(port, key)).toEqual({ status: 201, text: '{"run":1}', replayed: true });
    expect(counter.runs).toBe(1);
  });

  it('replays a large non-ASCII body exactly', async () => {
    const body = JSON.stringify({ text: 'دفعة 💡 '.repeat(20_000) });
    const { port } = await start((_req, res) => res.type('json').send(body));
    const key = randomUUID();
    await pay(port, key);
    await waitForStatus(`global:${key}`, 'completed');
    const retry = await pay(port, key);
    expect(retry.replayed).toBe(true);
    expect(retry.text === body).toBe(true);
  });

  it('never gives one caller the response of a caller whose id differs only by case', async () => {
    const { port } = await start((req, res) => res.json({ secretOf: req.headers['x-user'] }));
    const key = randomUUID();
    const id = randomUUID().slice(0, 8);
    await pay(port, key, `Alice-${id}`);
    await waitForStatus(`Alice-${id}:${key}`, 'completed');
    const other = await pay(port, key, `alice-${id}`);
    expect(other.replayed).toBe(false);
    expect(other.text).not.toContain(`Alice-${id}`);
  });

  it('replaces an expired record once, without errors, under simultaneous retries', async () => {
    const { port, counter } = await start(async (_req, res, run) => {
      await sleep(300);
      res.status(201).json({ run });
    });
    for (let round = 1; round <= 10; round += 1) {
      const key = randomUUID();
      counter.runs = 0;
      await pay(port, key);
      await waitForStatus(`global:${key}`, 'completed');
      await expire(`global:${key}`);
      const all = await Promise.all(Array.from({ length: 10 }, () => pay(port, key)));
      expect(all.filter((r) => r.status >= 500)).toEqual([]);
      expect(counter.runs).toBe(2);
    }
  });

  it('saves the response when the client times out before the handler finishes', async () => {
    const { port, counter } = await start(async (_req, res, run) => {
      await sleep(1500);
      res.status(201).json({ run });
    });
    const key = randomUUID();
    await expect(pay(port, key, 'global', AbortSignal.timeout(700))).rejects.toThrow();
    expect(counter.runs).toBe(1); // the payment had started when the client gave up
    await waitForStatus(`global:${key}`, 'completed');
    expect(await pay(port, key)).toEqual({ status: 201, text: '{"run":1}', replayed: true });
    expect(counter.runs).toBe(1);
  });

  it('releases the key when the client times out and the handler then fails', async () => {
    const { port, counter } = await start(async (_req, res, run) => {
      if (run > 1) return res.status(201).json({ run });
      await sleep(1500);
      throw new Error('gateway down');
    });
    const key = randomUUID();
    await expect(pay(port, key, 'global', AbortSignal.timeout(700))).rejects.toThrow();
    expect(counter.runs).toBe(1);
    expect((await pay(port, key)).status).toBe(409); // still running
    await sleep(1500);
    expect((await pay(port, key)).status).toBe(201);
    expect(counter.runs).toBe(2);
  });

  it('does not let a slow handler that lost its lease overwrite the new owner', async () => {
    const { port, counter } = await start(
      async (_req, res, run) => {
        if (run === 1) await sleep(1500);
        res.status(201).json({ run });
      },
      { onStaleProcessing: 'reclaim' },
    );
    const key = randomUUID();
    const slow = pay(port, key);
    await waitForStatus(`global:${key}`, 'processing');
    await expire(`global:${key}`);
    expect((await pay(port, key)).text).toBe('{"run":2}');
    await slow;
    await sleep(300);
    expect(await pay(port, key)).toEqual({ status: 201, text: '{"run":2}', replayed: true });
    expect(counter.runs).toBe(2);
  });

  it('keeps the key locked after the server process is killed, and lets one retry reclaim it', async () => {
    const child = fork(path.join(__dirname, 'crash-server.js'), {
      env: { ...process.env, CLIENT_PATH: clientPath },
      execArgv: [],
    });
    const key = randomUUID();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('server exited early')));
      child.on('message', (message: 'handler-started' | { port: number }) => {
        if (message === 'handler-started') resolve();
        else pay(message.port, key).catch(() => undefined); // the connection dies with the process
      });
    }).finally(() => child.kill('SIGKILL'));
    await exited;

    const safe = await start((_req, res) => res.status(201).json({}));
    const during = await pay(safe.port, key);
    expect(during.status).toBe(409);
    await expire(`global:${key}`);
    expect((await pay(safe.port, key)).text).toContain('REQUEST_STATUS_UNKNOWN');
    expect(safe.counter.runs).toBe(0);

    const reclaim = await start(
      async (_req, res) => {
        await sleep(500);
        res.status(201).json({});
      },
      { onStaleProcessing: 'reclaim' },
    );
    await Promise.all(Array.from({ length: 10 }, () => pay(reclaim.port, key)));
    expect(reclaim.counter.runs).toBe(1);
  });
});
