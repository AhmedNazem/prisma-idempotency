// Creates the table and a Prisma client for one database: DB=sqlite|postgresql|mysql (default sqlite).
// PostgreSQL and MySQL also need DATABASE_URL. Point it at an empty throwaway database.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async () => {
  const db = process.env.DB || 'sqlite';
  if (!['sqlite', 'postgresql', 'mysql'].includes(db)) throw new Error(`Unknown DB "${db}"`);
  const dir = path.join(__dirname, '.generated', db);
  fs.mkdirSync(dir, { recursive: true });
  if (db === 'sqlite') process.env.DATABASE_URL = `file:${path.join(dir, 'test.db').replace(/\\/g, '/')}`;
  if (!process.env.DATABASE_URL) throw new Error(`DATABASE_URL is required for ${db}`);

  // Use the model from the README, so the documented schema is the one being tested.
  const readme = fs.readFileSync(path.join(__dirname, '../../README.md'), 'utf8');
  let model = /```prisma\r?\n([\s\S]*?)```/.exec(readme)[1];
  if (db === 'mysql') {
    model = model
      .replace(/(\n\s*responseBody\s+String\?)/, '$1 @db.LongText')
      .replace(/(\n\s*key\s+String\s+@id)/, '$1 @db.VarChar(512)');
  }
  const schema = path.join(dir, 'schema.prisma');
  fs.writeFileSync(
    schema,
    `generator client {\n  provider = "prisma-client-js"\n  output   = "./client"\n}\n` +
      `datasource db {\n  provider = "${db}"\n  url      = env("DATABASE_URL")\n}\n${model}`,
  );
  const cli = require.resolve('prisma/build/index.js');
  execFileSync(process.execPath, [cli, 'db', 'push', '--schema', schema], { stdio: ['ignore', 'ignore', 'inherit'] });
};
