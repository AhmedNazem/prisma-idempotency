import { cleanupExpired } from '../src';
import { FakeDelegate } from './fake-delegate';

describe('cleanupExpired', () => {
  it('removes only completed rows strictly older than now', async () => {
    const now = new Date('2026-01-10T00:00:00Z');
    jest.useFakeTimers().setSystemTime(now);
    try {
      const delegate = new FakeDelegate();
      for (const [key, status, offset] of [
        ['expired', 'completed', -1],
        ['older', 'completed', -1000],
        ['at-cutoff', 'completed', 0],
        ['future', 'completed', 1],
        ['in-flight', 'processing', -1],
      ] as const) {
        await delegate.create({ data: {
          key, status, scope: 'test', requestHash: 'hash', responseStatus: null,
          responseBody: null, responseContentType: null, expiresAt: new Date(now.getTime() + offset),
        } });
      }

      expect(await cleanupExpired(delegate)).toBe(2);
      expect(await delegate.findUnique({ where: { key: 'expired' } })).toBeNull();
      for (const key of ['at-cutoff', 'future', 'in-flight']) {
        expect(await delegate.findUnique({ where: { key } })).not.toBeNull();
      }
      expect(await cleanupExpired(delegate)).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
