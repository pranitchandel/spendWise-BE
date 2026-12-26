import { createHash, randomUUID } from 'node:crypto';
import mongoose, { type QueryFilter } from 'mongoose';
import { env } from '../../config/env.js';
import { ConflictError } from '../../shared/errors/AppError.js';
import { endOfDayIST, endOfMonthIST, formatDateIST, nowInIST, startOfDayIST, startOfMonthIST } from '../../shared/utils/date.js';
import { addPaise, toRupees } from '../../shared/utils/money.js';
import { logger } from '../../shared/utils/logger.js';
import { AccountModel } from '../accounts/account.model.js';
import { CategoryModel } from '../categories/category.model.js';
import { TransactionModel, type TransactionDocument } from '../transactions/transaction.model.js';
import { toTransactionDto } from '../transactions/transaction.mapper.js';
import { ActivityLogModel } from '../activity-logs/activity-log.model.js';
import {
  TransactionArchiveAggregateModel,
  TransactionArchiveBatchModel,
  TransactionArchiveLockModel,
  type TransactionArchiveBatchDocument,
} from './archive.model.js';
import { appendArchiveRows, readArchiveRows } from './google-sheets.service.js';

export const ARCHIVE_BATCH_LIMIT = 100;
const ARCHIVE_LOCK_DURATION_MS = 30 * 60 * 1000;

export function getArchiveCutoffDate(
  hotMonths = env.TRANSACTION_ARCHIVE_HOT_MONTHS,
  now = nowInIST(),
) {
  return now.startOf('month').subtract(hotMonths, 'month').toDate();
}

function cutoffDate() {
  return getArchiveCutoffDate();
}

function eligibleFilter(userId: string, before: Date): QueryFilter<TransactionDocument> {
  return {
    userId: new mongoose.Types.ObjectId(userId),
    isDeleted: false,
    type: { $in: ['INCOME', 'EXPENSE'] },
    transactionDate: { $lt: before },
    refundedPaise: 0,
    isCreditCardBillPayment: { $ne: true },
    idempotencyKey: { $not: /^recurring-/ },
    linkedRecordId: null,
    linkedRecordType: null,
    linkedTransactionId: null,
    plannedExpenseId: null,
    plannedExpenseItemId: null,
    plannedIncomeId: null,
    plannedIncomeOccurrenceDate: null,
    savingsGoalId: null,
    savingsAllocationId: null,
    savingsMovementDirection: null,
    transferGroupId: null,
    personId: null,
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeDocument(transaction: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(transaction)) as Record<string, unknown>;
}

function payloadHash(payload: string) {
  return sha256(payload);
}

function summarizeDocuments(transactions: Array<Record<string, unknown>>) {
  const groups = new Map<string, {
    month: string;
    type: 'INCOME' | 'EXPENSE';
    accountId: string;
    categoryId: string;
    transactionCount: number;
    amountPaise: number;
  }>();
  for (const transaction of transactions) {
    const month = formatDateIST(transaction.transactionDate as Date, 'YYYY-MM');
    const type = transaction.type as 'INCOME' | 'EXPENSE';
    const accountId = String(transaction.accountId);
    const categoryId = String(transaction.categoryId);
    const key = [month, type, accountId, categoryId].join(':');
    const group = groups.get(key) ?? { month, type, accountId, categoryId, transactionCount: 0, amountPaise: 0 };
    group.transactionCount += 1;
    group.amountPaise = addPaise(group.amountPaise, Number(transaction.amountPaise));
    groups.set(key, group);
  }
  return [...groups.values()];
}

function checksumEntries(entries: Array<{ recordType: string; recordId: string; hash: string }>) {
  return sha256(entries.map(({ recordType, recordId, hash }) => `${recordType}:${recordId}:${hash}`).join('\n'));
}

export async function getTransactionArchivePreview(userId: string) {
  const cutoff = cutoffDate();
  const groups = await TransactionModel.aggregate<{
    _id: { month: string; type: 'INCOME' | 'EXPENSE'; accountId: mongoose.Types.ObjectId; categoryId: mongoose.Types.ObjectId };
    transactionCount: number;
    amountPaise: number;
  }>([
    { $match: eligibleFilter(userId, cutoff) },
    {
      $group: {
        _id: {
          month: { $dateToString: { format: '%Y-%m', date: '$transactionDate', timezone: 'Asia/Kolkata' } },
          type: '$type',
          accountId: '$accountId',
          categoryId: '$categoryId',
        },
        transactionCount: { $sum: 1 },
        amountPaise: { $sum: '$amountPaise' },
      },
    },
    { $sort: { '_id.month': -1, '_id.type': 1, '_id.accountId': 1, '_id.categoryId': 1 } },
  ]);
  const accountIds = [...new Set(groups.map((group) => group._id.accountId.toString()))];
  const categoryIds = [...new Set(groups.map((group) => group._id.categoryId.toString()))];
  const [accounts, categories] = await Promise.all([
    AccountModel.find({ userId, _id: { $in: accountIds } }).select('_id name').lean(),
    CategoryModel.find({ userId, _id: { $in: categoryIds } }).select('_id name').lean(),
  ]);
  const accountNames = new Map(accounts.map((account) => [account._id.toString(), account.name]));
  const categoryNames = new Map(categories.map((category) => [category._id.toString(), category.name]));
  const totals = { transactionCount: 0, income: { transactionCount: 0, amountPaise: 0 }, expense: { transactionCount: 0, amountPaise: 0 } };
  const items = groups.map((group) => {
    const typeTotal = group._id.type === 'INCOME' ? totals.income : totals.expense;
    totals.transactionCount += group.transactionCount;
    typeTotal.transactionCount += group.transactionCount;
    typeTotal.amountPaise = addPaise(typeTotal.amountPaise, group.amountPaise);
    return {
      month: group._id.month,
      type: group._id.type,
      accountId: group._id.accountId.toString(),
      accountName: accountNames.get(group._id.accountId.toString()) ?? 'Archived account',
      categoryId: group._id.categoryId.toString(),
      categoryName: categoryNames.get(group._id.categoryId.toString()) ?? 'Archived category',
      transactionCount: group.transactionCount,
      amount: toRupees(group.amountPaise),
    };
  });
  return {
    cutoffDate: formatDateIST(cutoff),
    transactionCount: totals.transactionCount,
    totals: {
      transactionCount: totals.transactionCount,
      income: { transactionCount: totals.income.transactionCount, amount: toRupees(totals.income.amountPaise) },
      expense: { transactionCount: totals.expense.transactionCount, amount: toRupees(totals.expense.amountPaise) },
    },
    items,
  };
}

async function archiveOneBatch(userId: string) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const cutoff = cutoffDate();
  const filter = eligibleFilter(userId, cutoff);
  const earliest = await TransactionModel.findOne(filter)
    .sort({ transactionDate: 1, _id: 1 })
    .select('transactionDate')
    .lean();
  if (!earliest) return { archived: 0, remaining: 0, batchId: null };

  const month = formatDateIST(earliest.transactionDate, 'YYYY-MM');
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const monthFilter: QueryFilter<TransactionDocument> = {
    ...filter,
    transactionDate: {
      $gte: startOfMonthIST(year, monthNumber),
      $lte: endOfMonthIST(year, monthNumber),
      $lt: cutoff,
    },
  };
  const candidates = await TransactionModel.find(monthFilter)
    .sort({ transactionDate: 1, _id: 1 })
    .limit(ARCHIVE_BATCH_LIMIT)
    .lean();
  if (!candidates.length) {
    const remaining = await TransactionModel.countDocuments(filter);
    return { archived: 0, remaining, batchId: null };
  }

  const transactions = candidates.map((candidate) => normalizeDocument(candidate as unknown as Record<string, unknown>));
  const transactionPayloads = transactions.map(stableStringify);
  const transactionEntries = transactions.map((transaction, index) => ({
    recordType: 'TRANSACTION',
    recordId: String(transaction._id),
    payload: transactionPayloads[index],
    hash: payloadHash(transactionPayloads[index]),
  }));
  const activityLogs = await ActivityLogModel.find({
    userId: userObjectId,
    transactionId: { $in: candidates.map((candidate) => candidate._id) },
  }).lean();
  const activityEntries = activityLogs.map((activityLog) => {
    const payload = stableStringify(normalizeDocument(activityLog as unknown as Record<string, unknown>));
    return { recordType: 'ACTIVITY_LOG', recordId: String(activityLog._id), payload, hash: payloadHash(payload) };
  });
  const entries = [...transactionEntries, ...activityEntries];
  const checksum = checksumEntries(entries);
  const summaries = summarizeDocuments(transactions);
  const batchId = randomUUID();
  const dates = transactions.map((transaction) => new Date(transaction.transactionDate as string));
  const batch = await TransactionArchiveBatchModel.create({
    userId: userObjectId,
    batchId,
    month,
    spreadsheetId: 'pending',
    status: 'BACKING_UP',
    checksum,
    transactionCount: transactions.length,
    activityLogCount: activityEntries.length,
    recordCount: entries.length,
    transactionIds: transactions.map((transaction) => String(transaction._id)),
    minDate: new Date(Math.min(...dates.map(Number))),
    maxDate: new Date(Math.max(...dates.map(Number))),
    summaries,
  });

  try {
    const rows = entries.map((entry) => [batchId, entry.recordType, entry.recordId, entry.hash, entry.payload]);
    const spreadsheetId = await appendArchiveRows(userId, month, rows);
    batch.spreadsheetId = spreadsheetId;
    const backedUpRows = (await readArchiveRows(userId, [month])).filter((row) => row[0] === batchId);
    const backedUpEntries = backedUpRows.map((row) => ({ recordType: row[1] ?? '', recordId: row[2] ?? '', hash: row[3] ?? '' }));
    if (
      backedUpRows.length !== entries.length ||
      checksumEntries(backedUpEntries) !== checksum ||
      backedUpRows.some((row) => payloadHash(row[4] ?? '') !== row[3])
    ) {
      throw new ConflictError('Google Sheets backup verification failed; source transactions were retained.');
    }

    batch.status = 'VERIFIED';
    batch.verifiedAt = new Date();
    await batch.save();

    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const current = await TransactionModel.find({
        userId: userObjectId,
        _id: { $in: candidates.map((candidate) => candidate._id) },
        isDeleted: false,
      }).session(session).lean();
      const currentHashes = new Map(current.map((transaction) => {
        const payload = stableStringify(normalizeDocument(transaction as unknown as Record<string, unknown>));
        return [String(transaction._id), payloadHash(payload)];
      }));
      if (
        current.length !== transactionEntries.length ||
        transactionEntries.some((entry) => currentHashes.get(entry.recordId) !== entry.hash)
      ) {
        throw new ConflictError('Source transactions changed during backup; no rows were deleted.');
      }

      for (const summary of summaries) {
        await TransactionArchiveAggregateModel.updateOne(
          {
            userId: userObjectId,
            month: summary.month,
            type: summary.type,
            accountId: summary.accountId,
            categoryId: summary.categoryId,
          },
          { $inc: { transactionCount: summary.transactionCount, amountPaise: summary.amountPaise } },
          { upsert: true, session },
        );
      }
      const deletion = await TransactionModel.deleteMany({
        userId: userObjectId,
        _id: { $in: candidates.map((candidate) => candidate._id) },
        isDeleted: false,
      }).session(session);
      const logDeletion = await ActivityLogModel.deleteMany({
        userId: userObjectId,
        transactionId: { $in: candidates.map((candidate) => candidate._id) },
      }).session(session);
      if (deletion.deletedCount !== transactions.length || logDeletion.deletedCount !== activityEntries.length) {
        throw new ConflictError('Archive deletion count did not match the verified backup.');
      }
      batch.status = 'COMMITTED';
      batch.committedAt = new Date();
      batch.idempotencyKeys = transactions
        .map((transaction) => transaction.idempotencyKey)
        .filter((key): key is string => typeof key === 'string' && key.length > 0);
      await batch.save({ session });
      await session.commitTransaction();
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }

    const remaining = await TransactionModel.countDocuments(eligibleFilter(userId, cutoffDate()));
    return { archived: transactions.length, remaining, batchId };
  } catch (error) {
    if (batch.status !== 'COMMITTED') {
      batch.status = 'FAILED';
      batch.error = error instanceof Error ? error.message.slice(0, 500) : 'Archive failed';
      try {
        await batch.save();
      } catch (saveError) {
        logger.error({ batchId, error: saveError }, 'Failed to record transaction archive failure');
      }
    }
    throw error;
  }
}

export async function archiveEligibleTransactions(userId: string) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const ownerId = randomUUID();
  const now = new Date();
  try {
    const lock = await TransactionArchiveLockModel.findOneAndUpdate(
      { _id: userObjectId, lockedUntil: { $lte: now } },
      { $set: { ownerId, lockedUntil: new Date(now.getTime() + ARCHIVE_LOCK_DURATION_MS) } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    if (lock?.ownerId !== ownerId) {
      throw new ConflictError('A transaction archive is already running for this account.');
    }
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 11000
    ) {
      throw new ConflictError('A transaction archive is already running for this account.');
    }
    throw error;
  }

  try {
    return await archiveOneBatch(userId);
  } finally {
    await TransactionArchiveLockModel.deleteOne({ _id: userObjectId, ownerId });
  }
}

export function getArchivedAggregates(
  userId: string,
  query: { month?: string; accountId?: string; categoryId?: string; type?: 'INCOME' | 'EXPENSE' } = {},
) {
  return TransactionArchiveAggregateModel.find({ userId, ...query }).lean();
}

export async function hasArchivedTransactions(
  userId: string,
  filters: { from?: string; to?: string; accountId?: string; categoryId?: string; type?: 'INCOME' | 'EXPENSE' },
) {
  if (!filters.from && !filters.to) return false;
  const monthRange: Record<string, string> = {};
  if (filters.from) monthRange.$gte = filters.from.slice(0, 7);
  if (filters.to) monthRange.$lte = filters.to.slice(0, 7);
  return Boolean(await TransactionArchiveAggregateModel.exists({
    userId,
    month: monthRange,
    ...(filters.accountId ? { accountId: filters.accountId } : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.type ? { type: filters.type } : {}),
  }));
}

async function readCommittedArchiveRows(
  userId: string,
  filters: { transactionId?: string; from?: string; to?: string } = {},
) {
  const batchFilter: QueryFilter<TransactionArchiveBatchDocument> = {
    userId,
    status: 'COMMITTED',
  };
  if (filters.transactionId) {
    batchFilter.$or = [
      { transactionIds: filters.transactionId },
      { month: null },
    ];
  }
  if (filters.from) batchFilter.maxDate = { $gte: startOfDayIST(filters.from) };
  if (filters.to) batchFilter.minDate = { $lte: endOfDayIST(filters.to) };
  const batches = await TransactionArchiveBatchModel.find(batchFilter)
    .select('batchId month checksum recordCount')
    .lean();
  if (!batches.length) return [];
  const batchIds = new Set(batches.map((batch) => batch.batchId));
  const sheetNames = [...new Set(batches.map((batch) => batch.month ?? 'Transactions'))];
  const rows = (await readArchiveRows(userId, sheetNames)).filter((row) => batchIds.has(row[0] ?? ''));
  for (const batch of batches) {
    const batchRows = rows.filter((row) => row[0] === batch.batchId);
    const entries = batchRows.map((row) => ({
      recordType: row[1] ?? '',
      recordId: row[2] ?? '',
      hash: row[3] ?? '',
    }));
    if (
      batchRows.length !== batch.recordCount ||
      checksumEntries(entries) !== batch.checksum ||
      batchRows.some((row) => payloadHash(row[4] ?? '') !== row[3])
    ) {
      throw new ConflictError('Archived Google Sheets data failed integrity verification; records were not displayed.');
    }
  }
  return rows;
}

function archivedTransactionDto(transaction: Record<string, unknown>) {
  const dto = toTransactionDto({
    ...transaction,
    _id: new mongoose.Types.ObjectId(String(transaction._id)),
    transactionDate: new Date(transaction.transactionDate as string),
    createdAt: new Date(transaction.createdAt as string),
    updatedAt: new Date(transaction.updatedAt as string),
    accountId: new mongoose.Types.ObjectId(String(transaction.accountId)),
    categoryId: new mongoose.Types.ObjectId(String(transaction.categoryId)),
    toAccountId: transaction.toAccountId ? new mongoose.Types.ObjectId(String(transaction.toAccountId)) : null,
  } as unknown as Parameters<typeof toTransactionDto>[0]);
  return { ...dto, isArchived: true };
}

export async function getArchivedTransactionById(userId: string, transactionId: string) {
  const rows = await readCommittedArchiveRows(userId, { transactionId });
  const row = rows.find((candidate) => candidate[1] === 'TRANSACTION' && candidate[2] === transactionId);
  if (!row?.[4]) return null;
  return archivedTransactionDto(JSON.parse(row[4]) as Record<string, unknown>);
}

export async function listArchivedTransactionDtos(
  userId: string,
  filters: { type?: string; accountId?: string; categoryId?: string; search?: string; from?: string; to?: string; tags?: string },
) {
  const rows = await readCommittedArchiveRows(userId, { from: filters.from, to: filters.to });
  const search = filters.search?.toLocaleLowerCase();
  return rows.flatMap((row) => {
    if (row[1] !== 'TRANSACTION' || !row[4]) return [];
    const transaction = JSON.parse(row[4]) as Record<string, unknown>;
    const date = formatDateIST(transaction.transactionDate as string);
    if (filters.type && transaction.type !== filters.type) return [];
    if (filters.accountId && transaction.accountId !== filters.accountId) return [];
    if (filters.categoryId && transaction.categoryId !== filters.categoryId) return [];
    if (filters.from && date < filters.from) return [];
    if (filters.to && date > filters.to) return [];
    const tags = Array.isArray(transaction.tags) ? transaction.tags as string[] : [];
    if (filters.tags && !tags.some((tag) => filters.tags!.split(',').includes(tag))) return [];
    if (search) {
      const searchable = [transaction.description, transaction.note, ...tags].join(' ').toLocaleLowerCase();
      if (!searchable.includes(search)) return [];
    }
    return [archivedTransactionDto(transaction)];
  });
}

export function archiveCutoffForPeriod(year: number, month: number) {
  const cutoff = cutoffDate();
  const periodStart = startOfMonthIST(year, month);
  return periodStart < cutoff;
}

export async function listArchivedActivityLogDtos(
  userId: string,
  filters: {
    action?: string;
    transactionType?: string;
    source?: string;
    transactionId?: string;
    accountId?: string;
    from?: string;
    to?: string;
  },
) {
  const hasArchivedLogs = await TransactionArchiveBatchModel.exists({ userId, status: 'COMMITTED', activityLogCount: { $gt: 0 } });
  if (!hasArchivedLogs) return [];
  const rows = await readCommittedArchiveRows(userId, { transactionId: filters.transactionId });
  const from = filters.from ? startOfDayIST(filters.from) : null;
  const to = filters.to ? endOfDayIST(filters.to) : null;
  return rows.flatMap((row) => {
    if (row[1] !== 'ACTIVITY_LOG' || !row[4]) return [];
    const log = JSON.parse(row[4]) as Record<string, unknown>;
    const occurredAt = new Date(log.occurredAt as string);
    if (filters.action && log.action !== filters.action) return [];
    if (filters.transactionType && log.transactionType !== filters.transactionType) return [];
    if (filters.source && log.source !== filters.source) return [];
    if (filters.transactionId && String(log.transactionId) !== filters.transactionId) return [];
    if (from && occurredAt < from) return [];
    if (to && occurredAt > to) return [];
    const effects = log.effects as Array<{ accountId: string; deltaPaise: number }>;
    if (filters.accountId && !effects.some((effect) => String(effect.accountId) === filters.accountId)) return [];
    return [{
      id: String(log._id),
      transactionId: String(log.transactionId),
      action: log.action,
      transactionType: log.transactionType,
      source: log.source,
      amount: toRupees(Number(log.amountPaise)),
      effects: effects.map((effect) => ({ accountId: String(effect.accountId), delta: toRupees(effect.deltaPaise) })),
      changes: log.changes,
      snapshot: log.snapshot,
      context: log.context ?? null,
      occurredAt: occurredAt.toISOString(),
    }];
  });
}