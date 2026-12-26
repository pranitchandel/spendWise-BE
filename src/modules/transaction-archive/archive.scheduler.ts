import { archiveEligibleTransactions } from './archive.service.js';
import { GoogleArchiveConnectionModel } from './archive.model.js';
import { nowInIST } from '../../shared/utils/date.js';
import { logger } from '../../shared/utils/logger.js';
import { ConflictError } from '../../shared/errors/AppError.js';

const DAILY_ARCHIVE_HOUR_IST = 2;

export function getMillisecondsUntilNextArchiveRun(now = nowInIST()) {
  const todayRun = now.startOf('day').hour(DAILY_ARCHIVE_HOUR_IST);
  const nextRun = now.isBefore(todayRun)
    ? todayRun
    : now.add(1, 'day').startOf('day').hour(DAILY_ARCHIVE_HOUR_IST);
  return Math.max(1, nextRun.diff(now));
}

export async function archiveUserUntilClear(
  userId: string,
  archiveBatch = archiveEligibleTransactions,
) {
  let archived = 0;
  let batches = 0;
  let remaining = 1;
  while (remaining > 0) {
    const result = await archiveBatch(userId);
    batches += 1;
    archived += result.archived;
    remaining = result.remaining;
    if (result.archived === 0 && remaining > 0) {
      throw new ConflictError(`Archive stopped with ${remaining} eligible transactions remaining.`);
    }
  }
  return { archived, batches };
}

async function archiveConnectedUsers() {
  const connections = await GoogleArchiveConnectionModel.find({}).select('userId').lean();
  for (const connection of connections) {
    const userId = connection.userId.toString();
    try {
      const result = await archiveUserUntilClear(userId);
      logger.info({ userId, ...result }, 'Daily transaction archive completed for user');
    } catch (error) {
      logger.error({ userId, error }, 'Daily transaction archive failed for user');
    }
  }
}

export function startDailyTransactionArchiveScheduler() {
  let stopped = false;
  let timer: NodeJS.Timeout;

  const scheduleNextRun = () => {
    timer = setTimeout(() => {
      void archiveConnectedUsers()
        .catch((error: unknown) => {
          logger.error({ error }, 'Daily transaction archive failed to load connected users');
        })
        .finally(() => {
          if (!stopped) scheduleNextRun();
        });
    }, getMillisecondsUntilNextArchiveRun());
  };

  scheduleNextRun();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
