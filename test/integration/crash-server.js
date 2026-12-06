// Started by the crash test and killed while its handler is running. Uses the built package.
const express = require('express');
const { idempotency } = require('../../dist');
const { PrismaClient } = require(process.env.CLIENT_PATH);

const app = express();
app.use(express.json());
app.use(idempotency({ delegate: new PrismaClient().idempotencyKey, processingLeaseMs: 3000 }));
app.post('/payments', () => process.send('handler-started')); // never answers
const server = app.listen(0, () => process.send({ port: server.address().port }));
