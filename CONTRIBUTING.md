# Contributing

Thanks for helping! This project is small on purpose, so the bar for a good contribution is clarity and tests.

## Getting started

```bash
git clone https://github.com/AhmedNazem/prisma-idempotency.git
cd prisma-idempotency
npm install
npm test
```

## Guidelines

- Open an issue before large changes so we can agree on the approach.
- Every behaviour change needs a test in `test/`.
- Run `npm run lint && npm test` before opening a pull request.
- Keep the public API small and the package free of runtime dependencies.

## Good first issues

- Integration tests against real PostgreSQL / MySQL / SQLite through Prisma.
- A Fastify or Hono adapter sharing the same core.
- A `cleanupExpired()` helper.
- Docs: an end-to-end example project.

## Reporting bugs

Please include the Prisma version, the database, and a minimal request sequence that reproduces the problem.
