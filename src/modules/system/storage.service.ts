import mongoose from 'mongoose';
import { env } from '../../config/env.js';

export type MongoStorageStatus =
  | {
      configured: false;
      warningThresholdPercent: number;
    }
  | {
      configured: true;
      usedBytes: number;
      limitBytes: number;
      usagePercent: number;
      warningThresholdPercent: number;
      nearCapacity: boolean;
    };

export function summarizeStorageUsage(
  usedBytes: number,
  limitBytes: number,
  warningThresholdPercent: number,
) {
  if (
    !Number.isFinite(usedBytes) ||
    usedBytes < 0 ||
    !Number.isFinite(limitBytes) ||
    limitBytes <= 0 ||
    !Number.isFinite(warningThresholdPercent) ||
    warningThresholdPercent < 1 ||
    warningThresholdPercent > 100
  ) {
    throw new Error('MongoDB storage usage values are invalid.');
  }

  const exactUsagePercent = (usedBytes / limitBytes) * 100;
  const usagePercent = Math.round(exactUsagePercent * 10) / 10;
  return {
    configured: true as const,
    usedBytes,
    limitBytes,
    usagePercent,
    warningThresholdPercent,
    nearCapacity: exactUsagePercent >= warningThresholdPercent,
  };
}

export async function getMongoStorageStatus(): Promise<MongoStorageStatus> {
  const limitMb = env.MONGODB_STORAGE_LIMIT_MB;
  if (limitMb === undefined) {
    return {
      configured: false,
      warningThresholdPercent: env.MONGODB_STORAGE_WARNING_PERCENT,
    };
  }

  const database = mongoose.connection.db;
  if (!database) throw new Error('MongoDB storage usage is unavailable while the database is disconnected.');

  const stats = await database.stats();
  const storageBytes = Number(stats.storageSize);
  const indexBytes = Number(stats.indexSize);
  if (!Number.isFinite(storageBytes) || !Number.isFinite(indexBytes)) {
    throw new Error('MongoDB did not return valid storage usage statistics.');
  }

  return summarizeStorageUsage(
    storageBytes + indexBytes,
    limitMb * 1024 * 1024,
    env.MONGODB_STORAGE_WARNING_PERCENT,
  );
}
