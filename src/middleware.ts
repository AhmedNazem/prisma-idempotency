import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { hashRequest } from './stable-stringify';
import type { IdempotencyErrorCode, IdempotencyOptions, IdempotencyRow } from './types';

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_KEY_PATTERN = /^[A-Za-z0-9_:.-]{1,255}$/;
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

function isUniqueViolation(error: unknown): boolean {
  // Prisma signals a unique-constraint violation with code P2002. We check the code instead of
  // `instanceof Prisma.PrismaClientKnownRequestError` so this package needs no @prisma/client import.
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/**
 * Express middleware that makes mutating endpoints safe to retry.
 *
 * 1. The first request with a given `Idempotency-Key` atomically claims it (unique-constraint insert).
 * 2. Concurrent duplicates get 409 while the first is in flight.
 * 3. After completion, duplicates get the original response replayed verbatim (header `Idempotent-Replayed: true`).
 * 4. Reusing a key with a different method/URL/body gets 422.
 * 5. 5xx responses release the claim so the client can retry.
 *
 * Mount it AFTER body parsing (and after authentication if you derive `scope` from the user).
 */
export function idempotency(options: IdempotencyOptions): RequestHandler {
  const {
    delegate,
    header = 'idempotency-key',
    required = true,
    methods = DEFAULT_METHODS,
    ttlMs = 24 * HOUR_MS,
    processingLeaseMs = 24 * HOUR_MS,
    onStaleProcessing = 'reject',
    scope = () => 'global',
    validateKey = (key: string) => DEFAULT_KEY_PATTERN.test(key),
    formatError = (code, message) => ({ error: { code, message } }),
    onPersistError = (error) => console.error('[prisma-idempotency] failed to persist response', error),
  } = options;

  const protectedMethods = new Set(methods.map((m) => m.toUpperCase()));

  const fail = (res: Response, status: number, code: IdempotencyErrorCode, message: string): void => {
    res.status(status).json(formatError(code, message));
  };

  const replay = (res: Response, row: IdempotencyRow): void => {
    res.setHeader('Idempotent-Replayed', 'true');
    if (row.responseContentType) res.setHeader('Content-Type', row.responseContentType);
    res.status(row.responseStatus ?? 200).send(row.responseBody ?? '');
  };

  return async function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!protectedMethods.has(req.method.toUpperCase())) return next();

      const rawKey = req.headers[header.toLowerCase()];
      if (rawKey === undefined || rawKey === '') {
        if (!required) return next();
        return fail(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', `This request requires an ${header} header.`);
      }
      if (typeof rawKey !== 'string' || !validateKey(rawKey)) {
        return fail(res, 400, 'IDEMPOTENCY_KEY_INVALID', `The ${header} header is not a valid key.`);
      }

      const callerScope = scope(req);
      // Encoding removes ':' from the scope, so scope "a" + key "b:c" cannot collide with scope "a:b" + key "c".
      const storageKey = `${encodeURIComponent(callerScope)}:${rawKey}`;
      const requestHash = hashRequest(req.method, req.originalUrl, req.body);
      const leaseExpiresAt = new Date(Date.now() + processingLeaseMs);

      const claim = (): Promise<unknown> =>
        delegate.create({
          data: {
            key: storageKey,
            scope: callerScope,
            requestHash,
            status: 'processing',
            responseStatus: null,
            responseBody: null,
            responseContentType: null,
            expiresAt: leaseExpiresAt,
          },
        });

      let claimed = false;
      try {
        await claim();
        claimed = true;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error; // a real DB failure, not a duplicate
      }

      if (!claimed) {
        let existing = await delegate.findUnique({ where: { key: storageKey } });
        if (!existing) {
          // Row vanished (expired and cleaned up) between the failed insert and the lookup: try once more.
          await claim();
          claimed = true;
        } else if (existing.expiresAt.getTime() <= Date.now() && existing.status === 'completed') {
          // A completed record past its TTL is treated as absent and is replaced atomically.
          const removed = await delegate.deleteMany({
            where: { key: storageKey, status: 'completed', expiresAt: { lte: new Date() } },
          });
          if (removed.count > 0) {
            await claim();
            claimed = true;
          } else {
            existing = await delegate.findUnique({ where: { key: storageKey } });
          }
        }

        if (!claimed) {
          if (!existing) {
            return fail(res, 409, 'REQUEST_IN_PROGRESS', 'This request is still being processed - retry shortly.');
          }
          if (existing.requestHash !== requestHash) {
            return fail(res, 422, 'IDEMPOTENCY_KEY_REUSE', 'This key was already used for a different request.');
          }
          if (existing.status === 'completed') return replay(res, existing);

          // status === 'processing'
          if (existing.expiresAt.getTime() > Date.now()) {
            res.setHeader('Retry-After', '1');
            return fail(res, 409, 'REQUEST_IN_PROGRESS', 'This request is still being processed - retry shortly.');
          }
          if (onStaleProcessing === 'reject') {
            return fail(
              res,
              409,
              'REQUEST_STATUS_UNKNOWN',
              'The original request may have completed; reconcile its status before retrying.',
            );
          }
          // reclaim: atomically take over the expired lease.
          const taken = await delegate.updateMany({
            where: { key: storageKey, status: 'processing', expiresAt: existing.expiresAt },
            data: { expiresAt: leaseExpiresAt, requestHash },
          });
          if (taken.count === 0) {
            return fail(res, 409, 'REQUEST_IN_PROGRESS', 'This request is still being processed - retry shortly.');
          }
        }
      }

      // We own the claim. Capture the response once the handler produces it (res.json() calls res.send()).
      let capturedBody: string | null = null;
      const originalSend = res.send.bind(res);
      res.send = ((body?: unknown) => {
        if (capturedBody === null) {
          if (typeof body === 'string') capturedBody = body;
          else if (Buffer.isBuffer(body)) capturedBody = body.toString('utf8');
          else if (body === undefined) capturedBody = '';
        }
        return originalSend(body as never);
      }) as Response['send'];

      res.on('finish', () => {
        const where = { key: storageKey, requestHash, status: 'processing', expiresAt: leaseExpiresAt };
        const persist =
          res.statusCode >= 500
            ? // Server errors are not remembered: release the claim so the client's retry runs again.
              delegate.deleteMany({ where })
            : delegate.updateMany({
                where,
                data: {
                  status: 'completed',
                  responseStatus: res.statusCode,
                  responseBody: capturedBody ?? '',
                  responseContentType: (res.getHeader('content-type') as string | undefined) ?? null,
                  expiresAt: new Date(Date.now() + ttlMs),
                },
              });
        persist.catch(onPersistError);
      });

      return next();
    } catch (error) {
      return next(error);
    }
  };
}
