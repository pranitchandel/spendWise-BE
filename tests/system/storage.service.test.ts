import { describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { getMongoStorageStatus, summarizeStorageUsage } from '../../src/modules/system/storage.service.js';

describe('MongoDB storage warning threshold', () => {
  it('warns at the configured threshold and reports rounded usage', () => {
    expect(summarizeStorageUsage(799, 1_000, 80)).toMatchObject({
      usagePercent: 79.9,
      nearCapacity: false,
    });
    expect(summarizeStorageUsage(800, 1_000, 80)).toMatchObject({
      usagePercent: 80,
      nearCapacity: true,
    });
    expect(summarizeStorageUsage(1_200, 1_000, 80)).toMatchObject({
      usagePercent: 120,
      nearCapacity: true,
    });
  });

  it('rejects invalid usage metrics instead of returning a false status', () => {
    expect(() => summarizeStorageUsage(Number.NaN, 1_000, 80)).toThrow('values are invalid');
  });

  it('leaves monitoring inactive when no database limit is configured', async () => {
    const originalLimit = env.MONGODB_STORAGE_LIMIT_MB;
    env.MONGODB_STORAGE_LIMIT_MB = undefined;
    try {
      await expect(getMongoStorageStatus()).resolves.toEqual({
        configured: false,
        warningThresholdPercent: env.MONGODB_STORAGE_WARNING_PERCENT,
      });
    } finally {
      env.MONGODB_STORAGE_LIMIT_MB = originalLimit;
    }
  });
});
