import { describe, expect, it } from 'vitest';
import { getArchiveCutoffDate } from '../../src/modules/transaction-archive/archive.service.js';
import {
  archiveUserUntilClear,
  getMillisecondsUntilNextArchiveRun,
} from '../../src/modules/transaction-archive/archive.scheduler.js';
import { startOfMonthIST, toIST } from '../../src/shared/utils/date.js';

describe('transaction archive policy', () => {
  it('keeps the configured number of completed months hot', () => {
    const now = toIST(new Date('2026-06-15T00:00:00.000Z'));

    expect(getArchiveCutoffDate(1, now)).toEqual(startOfMonthIST(2026, 5));
    expect(getArchiveCutoffDate(0, now)).toEqual(startOfMonthIST(2026, 6));
    expect(getArchiveCutoffDate(2, now)).toEqual(startOfMonthIST(2026, 4));
  });

  it('schedules the next archive for 2:00 a.m. IST', () => {
    const beforeRun = toIST(new Date('2026-06-14T19:30:00.000Z'));
    const atRun = toIST(new Date('2026-06-14T20:30:00.000Z'));

    expect(getMillisecondsUntilNextArchiveRun(beforeRun)).toBe(60 * 60 * 1000);
    expect(getMillisecondsUntilNextArchiveRun(atRun)).toBe(24 * 60 * 60 * 1000);
  });

  it('keeps processing verified batches until the eligible backlog is clear', async () => {
    const results = [
      { archived: 100, remaining: 25, batchId: 'first' },
      { archived: 25, remaining: 0, batchId: 'second' },
    ];
    const archiveBatch = vi.fn(async () => results.shift()!);

    await expect(archiveUserUntilClear('user-id', archiveBatch)).resolves.toEqual({
      archived: 125,
      batches: 2,
    });
    expect(archiveBatch).toHaveBeenCalledTimes(2);
  });

  it('does not report completion while eligible transactions remain unprocessed', async () => {
    const archiveBatch = vi.fn(async () => ({ archived: 0, remaining: 3, batchId: null }));

    await expect(archiveUserUntilClear('user-id', archiveBatch))
      .rejects.toThrow('3 eligible transactions remaining');
  });
});
