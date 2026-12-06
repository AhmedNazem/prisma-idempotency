import type { IdempotencyDelegate } from './types';

/** Remove completed records past their TTL and return the number removed. */
export async function cleanupExpired(delegate: Pick<IdempotencyDelegate, 'deleteMany'>): Promise<number> {
  const result = await delegate.deleteMany({
    where: { status: 'completed', expiresAt: { lt: new Date() } },
  });
  return result.count;
}
