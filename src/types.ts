/** A row of the idempotency table, as stored by `prisma-idempotency`. */
export interface IdempotencyRow {
  /** Primary key: `${encodeURIComponent(scope)}:${Idempotency-Key header}`. */
  key: string;
  scope: string;
  /** SHA-256 of method + URL + canonical JSON body. */
  requestHash: string;
  /** `processing` or `completed`. Typed as `string` because that is what a Prisma `String` column returns. */
  status: string;
  responseStatus: number | null;
  responseBody: string | null;
  responseContentType: string | null;
  expiresAt: Date;
}

/**
 * The subset of a Prisma model delegate (`prisma.idempotencyKey`) that this package needs.
 * Any Prisma model with the columns above satisfies it, so there is no hard dependency
 * on `@prisma/client` or on a specific Prisma major version.
 */
export interface IdempotencyDelegate {
  create(args: { data: IdempotencyRow }): Promise<unknown>;
  findUnique(args: { where: { key: string } }): Promise<IdempotencyRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
}

export type IdempotencyErrorCode =
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_INVALID'
  | 'IDEMPOTENCY_KEY_REUSE'
  | 'REQUEST_IN_PROGRESS'
  | 'REQUEST_STATUS_UNKNOWN';

export interface IdempotencyOptions {
  /** The Prisma model delegate, e.g. `prisma.idempotencyKey`. */
  delegate: IdempotencyDelegate;
  /** Request header carrying the key. Default: `idempotency-key`. */
  header?: string;
  /** Reject requests without a key with 400. Default: `true`. If `false`, they pass through untouched. */
  required?: boolean;
  /** Only these HTTP methods are protected. Default: POST, PUT, PATCH, DELETE. */
  methods?: string[];
  /** How long a completed response is replayable, in ms. Default: 24 hours. */
  ttlMs?: number;
  /**
   * How long an in-flight ("processing") claim is honoured, in ms. Default: 24 hours (conservative:
   * the middleware cannot cancel business logic that outlives its request).
   */
  processingLeaseMs?: number;
  /**
   * What to do with a "processing" claim whose lease has expired.
   * `reject` (default) answers 409 REQUEST_STATUS_UNKNOWN; `reclaim` lets the new request take over.
   */
  onStaleProcessing?: 'reject' | 'reclaim';
  /** Partition keys per caller (user id, tenant id...). Default: a single global scope. */
  scope?: (req: import('express').Request) => string;
  /** Custom key validation. Default: 1-255 chars of `[A-Za-z0-9_:.-]`. */
  validateKey?: (key: string) => boolean;
  /** Shape of error bodies. Default: `{ error: { code, message } }`. */
  formatError?: (code: IdempotencyErrorCode, message: string) => unknown;
  /** Called when persisting a completed response fails. Default: `console.error`. */
  onPersistError?: (error: unknown) => void;
}
