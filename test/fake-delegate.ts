import type { IdempotencyDelegate, IdempotencyRow } from '../src';

/** An in-memory stand-in for a Prisma model delegate, mimicking P2002 on duplicate primary keys. */
export class FakeDelegate implements IdempotencyDelegate {
  rows = new Map<string, IdempotencyRow>();

  async create({ data }: { data: IdempotencyRow }): Promise<unknown> {
    // Yield once so concurrent callers genuinely interleave around the check-then-set.
    await Promise.resolve();
    if (this.rows.has(data.key)) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    }
    this.rows.set(data.key, { ...data });
    return data;
  }

  async findUnique({ where }: { where: { key: string } }): Promise<IdempotencyRow | null> {
    const row = this.rows.get(where.key);
    return row ? { ...row } : null;
  }

  private matches(row: IdempotencyRow, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([field, expected]) => {
      const actual = (row as unknown as Record<string, unknown>)[field];
      if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
      if (expected && typeof expected === 'object' && 'lt' in expected) {
        return (actual as Date).getTime() < ((expected as { lt: Date }).lt).getTime();
      }
      if (expected && typeof expected === 'object' && 'lte' in expected) {
        return (actual as Date).getTime() <= ((expected as { lte: Date }).lte as Date).getTime();
      }
      return actual === expected;
    });
  }

  async updateMany({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
    let count = 0;
    for (const [key, row] of this.rows) {
      if (this.matches(row, where)) {
        this.rows.set(key, { ...row, ...data } as IdempotencyRow);
        count += 1;
      }
    }
    return { count };
  }

  async deleteMany({ where }: { where: Record<string, unknown> }) {
    let count = 0;
    for (const [key, row] of this.rows) {
      if (this.matches(row, where)) {
        this.rows.delete(key);
        count += 1;
      }
    }
    return { count };
  }
}
