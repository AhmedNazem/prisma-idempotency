import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { hashRequest } from './stable-stringify';
import type { IdempotencyErrorCode, IdempotencyOptions, IdempotencyRow } from './types';

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_KEY_PATTERN = /^[A-Za-z0-9_:.-]{1,255}$/;
const MAX_WRITE_ATTEMPTS = 6;
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function isUniqueViolation(error: unknown): boolean {
  // Prisma signals a unique-constraint violation with code P2002. We check the code instead of
  // `instanceof Prisma.PrismaClientKnownRequestError` so this package needs no @prisma/client import.
  return hasCode(error, 'P2002');
}

/** Retries a write that the database rolled back because of a deadlock or write conflict (P2034). */
async function retryOnConflict<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (attempt === MAX_WRITE_ATTEMPTS || !hasCode(error, 'P2034')) throw error;
      // Random delay, so requests that collided do not collide again.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * attempt));
    }
  }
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

      /** Inserts the claim. Returns false if the key is already taken; other database errors are thrown. */
      const tryClaim = async (): Promise<boolean> => {
        try {
          await retryOnConflict(() =>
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
            }),
          );
          return true;
        } catch (error) {
          if (isUniqueViolation(error)) return false;
          throw error;
        }
      };

      let claimed = await tryClaim();

      if (!claimed) {
        let existing = await delegate.findUnique({ where: { key: storageKey } });
        if (existing && existing.status === 'completed' && existing.expiresAt.getTime() <= Date.now()) {
          // A completed record past its TTL is treated as absent. The filter cannot match a newer claim.
          await retryOnConflict(() =>
            delegate.deleteMany({
              where: { key: storageKey, status: 'completed', expiresAt: { lte: new Date() } },
            }),
          );
          existing = null;
        }
        if (!existing) {
          // Several requests can get here at once; the unique constraint still lets only one through.
          claimed = await tryClaim();
          if (!claimed) existing = await delegate.findUnique({ where: { key: storageKey } });
        }

        if (!claimed) {
          if (!existing) {
            return fail(res, 409, 'REQUEST_IN_PROGRESS', 'This request is still being processed - retry shortly.');
          }
          // MySQL compares strings case-insensitively by default, so the row found may belong to another
          // scope or key that differs only by case. Never replay it.
          if (existing.key !== storageKey || existing.requestHash !== requestHash) {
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
          const staleExpiresAt = existing.expiresAt;
          const taken = await retryOnConflict(() =>
            delegate.updateMany({
              where: { key: storageKey, status: 'processing', expiresAt: staleExpiresAt },
              data: { expiresAt: leaseExpiresAt, requestHash },
            }),
          );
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

      let persisted = false;
      const persistOutcome = (): void => {
        if (persisted) return;
        persisted = true;
        const where = { key: storageKey, requestHash, status: 'processing', expiresAt: leaseExpiresAt };
        // Read the response now; a retried write must not depend on its later state.
        const data = {
          status: 'completed',
          responseStatus: res.statusCode,
          responseBody: capturedBody ?? '',
          responseContentType: (res.getHeader('content-type') as string | undefined) ?? null,
          expiresAt: new Date(Date.now() + ttlMs),
        };
        // Server errors are not remembered: release the claim so the client's retry runs again.
        const release = res.statusCode >= 500;
        retryOnConflict(() =>
          release ? delegate.deleteMany({ where }) : delegate.updateMany({ where, data }),
        ).catch(onPersistError);
      };

      // 'finish' never fires if the client has disconnected, but once the handler ends the response its
      // outcome is known, so save it: that client is the one most likely to retry.
      let ended = false;
      let closed = false;
      const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;
      res.end = ((...args: unknown[]) => {
        const result = originalEnd(...args);
        ended = true;
        if (closed || req.socket?.destroyed) persistOutcome();
        return result;
      }) as Response['end'];
      res.on('finish', persistOutcome);
      res.on('close', () => {
        closed = true;
        if (ended) persistOutcome();
      });

      return next();
    } catch (error) {
      return next(error);
    }
  };
}
