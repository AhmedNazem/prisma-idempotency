# prisma-idempotency

Race-safe **`Idempotency-Key`** middleware for **Express**, backed by **your own Prisma database**.

A mobile client sends a payment request, the server processes it, and the response never arrives. The client retries. Without protection, the customer is charged twice. This middleware makes the retry safe: the handler runs **once**, and every retry gets the **original response replayed verbatim**.

It was extracted from the billing backend of a production multi-tenant SaaS, where payments are submitted from unreliable mobile networks.

## Why another idempotency package?

Most Express idempotency middleware stores keys in memory or Redis. If your source of truth is already Postgres/MySQL, that means a second system that can disagree with your database. `prisma-idempotency` keeps the idempotency record in the same database you already operate, with these properties:

- **Atomic claim.** The key is claimed with an `INSERT` guarded by the primary key. Exactly one concurrent request wins; the database enforces it, not application code.
- **Request fingerprinting.** Method + URL + canonical JSON body (keys sorted recursively) are hashed. Retrying the same request is fine; reusing a key for a *different* request returns `422`.
- **Verbatim replay.** The stored status, body and content type are returned with an `Idempotent-Replayed: true` header.
- **Safe failure semantics.** `5xx` responses release the claim so the client can retry; `2xx`/`4xx` are remembered because their outcome is deterministic.
- **Scoped keys.** Partition by user or tenant so two callers can never collide or read each other's responses.
- **No hard dependency on `@prisma/client`.** It talks to a minimal delegate interface, so it works across Prisma versions.

## Install

```bash
npm install prisma-idempotency
```

Peer dependency: `express >= 4`.

## 1. Add the model

```prisma
model IdempotencyKey {
  key                 String   @id
  scope               String
  requestHash         String
  status              String   // "processing" | "completed"
  responseStatus      Int?
  responseBody        String?
  responseContentType String?
  expiresAt           DateTime
  createdAt           DateTime @default(now())

  @@index([expiresAt])
}
```

Run `prisma migrate dev` as usual.

**MySQL:** Prisma maps `String` to `VARCHAR(191)` there, which is too short for most response bodies. If a body does not fit, it cannot be saved and retries get `409` until the lease expires. Use `responseBody String? @db.LongText` and `key String @id @db.VarChar(512)`.

MySQL also compares strings case-insensitively by default. If two scopes or keys differ only by case, the second one gets `422` until the first record expires; it never receives the other's response. To treat them as different, give the `key` column a binary collation such as `utf8mb4_bin` in your migration.

## 2. Use the middleware

```ts
import express from 'express';
import { PrismaClient } from '@prisma/client';
import { idempotency } from 'prisma-idempotency';

const prisma = new PrismaClient();
const app = express();
app.use(express.json());

app.post(
  '/payments',
  authenticate, // so `scope` can use the user
  idempotency({
    delegate: prisma.idempotencyKey,
    scope: (req) => req.user.id,
  }),
  async (req, res) => {
    const payment = await chargeCustomer(req.body);
    res.status(201).json(payment);
  },
);
```

Client side, send a unique key per logical operation and reuse it on retries:

```http
POST /payments
Idempotency-Key: 6f1c2a52-0b1e-4c1e-8e43-6f0f5a9e7a10
```

## Behaviour reference

| Situation | Response |
| --- | --- |
| No key (and `required: true`) | `400 IDEMPOTENCY_KEY_REQUIRED` |
| Malformed key | `400 IDEMPOTENCY_KEY_INVALID` |
| First request with a key | Handler runs; response is stored |
| Same key, first request still running | `409 REQUEST_IN_PROGRESS` (+ `Retry-After`) |
| Same key, same request, already finished | Original response replayed, `Idempotent-Replayed: true` |
| Same key, different method/URL/body | `422 IDEMPOTENCY_KEY_REUSE` |
| Handler answered `5xx` | Claim released; a retry runs the handler again |
| Claim older than `processingLeaseMs` | `409 REQUEST_STATUS_UNKNOWN` (or `reclaim`, see below) |

## Options

| Option | Default | Description |
| --- | --- | --- |
| `delegate` | required | Prisma model delegate, e.g. `prisma.idempotencyKey` |
| `header` | `idempotency-key` | Header carrying the key |
| `required` | `true` | If `false`, requests without a key pass through |
| `methods` | `POST, PUT, PATCH, DELETE` | Methods that are protected |
| `ttlMs` | 24 h | How long a completed response is replayable |
| `processingLeaseMs` | 24 h | How long an in-flight claim is honoured |
| `onStaleProcessing` | `reject` | `reject` answers 409; `reclaim` lets a new request take over an expired lease |
| `scope` | global | Function returning a per-caller partition (user id, tenant id) |
| `validateKey` | 1-255 chars of `[A-Za-z0-9_:.-]` | Custom key validation (e.g. UUID only) |
| `formatError` | `{ error: { code, message } }` | Shape of error bodies |
| `onPersistError` | `console.error` | Called if saving the completed response fails |

### Why the default lease is long

The middleware cannot cancel business logic that outlives its request. A short lease could let a legitimately slow payment be run a second time. The default errs on the side of *not* duplicating side effects; lower `processingLeaseMs` and use `reclaim` only if your handlers are bounded and safe to re-run.

## Cleaning up old rows

Expired rows are replaced lazily when their key is reused. To reclaim space, run a periodic job:

```ts
await prisma.idempotencyKey.deleteMany({
  where: { status: 'completed', expiresAt: { lt: new Date() } },
});
```

Keep the `status: 'completed'` filter. An expired `processing` row means the outcome of that request is unknown; deleting it lets a retry run the handler again. Reconcile those rows first.

## Limitations

- Responses are captured through `res.send()` / `res.json()`. Streaming responses, `res.sendFile()`, `res.redirect()` and binary bodies are not replayable; keep those routes off this middleware.
- Bodies are stored as text (UTF-8).
- If the client disconnects, the key stays locked while the handler runs. The response is saved when the handler ends it, and retries get it. If the handler never ends the response, or the server crashes, the key stays locked until the lease expires.
- Fingerprinting covers method, full URL and JSON body, not other headers.

## Development

```bash
npm install
npm test      # fast tests with an in-memory fake
npm run build
npm run test:integration   # real SQLite database
```

To run the integration tests on PostgreSQL or MySQL, set `DB=postgresql` or `DB=mysql`, and point `DATABASE_URL` at an **empty throwaway database**. CI runs all three.

Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Ideas on the roadmap: a Fastify adapter, and an optional cleanup helper.

## License

MIT (c) Ahmed Nadhim Obaed
