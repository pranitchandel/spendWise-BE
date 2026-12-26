import mongoose, { Types } from 'mongoose';
import { createCipheriv, randomBytes } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env.js';
import { AccountModel } from '../../src/modules/accounts/account.model.js';
import { accountService } from '../../src/modules/accounts/account.service.js';
import { BorrowingRecordModel } from '../../src/modules/borrowing/borrowing.model.js';
import { CategoryModel } from '../../src/modules/categories/category.model.js';
import { LendingRecordModel } from '../../src/modules/lending/lending.model.js';
import { RepaymentModel } from '../../src/modules/repayments/repayment.model.js';
import { TransactionModel } from '../../src/modules/transactions/transaction.model.js';
import { ActivityLogModel } from '../../src/modules/activity-logs/activity-log.model.js';
import {
  GoogleArchiveConnectionModel,
  TransactionArchiveAggregateModel,
  TransactionArchiveBatchModel,
  TransactionArchiveLockModel,
} from '../../src/modules/transaction-archive/archive.model.js';
import {
  archiveEligibleTransactions,
  getArchivedTransactionById,
  listArchivedActivityLogDtos,
} from '../../src/modules/transaction-archive/archive.service.js';
import { getMonthlySpendingByCategory } from '../../src/modules/budgets/budget.service.js';
import { listActivityLogs } from '../../src/modules/activity-logs/activity-log.service.js';
import {
  createTransaction,
  deleteTransaction,
  getMonthlySummary,
  getTransactionArchivePreview,
  listTransactions,
  updateTransaction,
} from '../../src/modules/transactions/transaction.service.js';

let replicaSet: MongoMemoryReplSet;
let userId: Types.ObjectId;
let accountId: string;
let destinationAccountId: string;
let expenseCategoryId: string;
let lendingCategoryId: string;
let borrowingCategoryId: string;
let transferCategoryId: string;

beforeAll(async () => {
  replicaSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replicaSet.getUri());
  await Promise.all([
    AccountModel.init(),
    ActivityLogModel.init(),
    BorrowingRecordModel.init(),
    CategoryModel.init(),
    LendingRecordModel.init(),
    RepaymentModel.init(),
    GoogleArchiveConnectionModel.init(),
    TransactionArchiveAggregateModel.init(),
    TransactionArchiveBatchModel.init(),
    TransactionArchiveLockModel.init(),
    TransactionModel.init(),
  ]);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await replicaSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    AccountModel.deleteMany({}),
    ActivityLogModel.deleteMany({}),
    BorrowingRecordModel.deleteMany({}),
    CategoryModel.deleteMany({}),
    LendingRecordModel.deleteMany({}),
    RepaymentModel.deleteMany({}),
    GoogleArchiveConnectionModel.deleteMany({}),
    TransactionArchiveAggregateModel.deleteMany({}),
    TransactionArchiveBatchModel.deleteMany({}),
    TransactionArchiveLockModel.deleteMany({}),
    TransactionModel.deleteMany({}),
  ]);
  userId = new Types.ObjectId();
  const account = await AccountModel.create({
    userId,
    name: 'Cash',
    type: 'CASH',
    openingBalancePaise: 100_000,
    openingBalanceDate: new Date('2026-11-01T00:00:00.000Z'),
  });
  const destination = await AccountModel.create({
    userId,
    name: 'Savings',
    type: 'SAVINGS',
    openingBalancePaise: 0,
    openingBalanceDate: new Date('2026-11-01T00:00:00.000Z'),
  });
  accountId = account._id.toString();
  destinationAccountId = destination._id.toString();
  const categories = await CategoryModel.create([
    { userId, name: 'Groceries', type: 'EXPENSE' },
    { userId, name: 'Loans given', type: 'LENDING' },
    { userId, name: 'Loans received', type: 'BORROWING' },
    { userId, name: 'Transfers', type: 'TRANSFER' },
  ]);
  expenseCategoryId = categories[0]._id.toString();
  lendingCategoryId = categories[1]._id.toString();
  borrowingCategoryId = categories[2]._id.toString();
  transferCategoryId = categories[3]._id.toString();
});

describe('transaction CRUD consistency', () => {
  it('retains eligible transactions when Google Drive is not connected', async () => {
    const transaction = await TransactionModel.create({
      userId,
      amountPaise: 5_000,
      transactionDate: new Date('2000-01-15T12:00:00.000Z'),
      type: 'EXPENSE',
      categoryId: expenseCategoryId,
      paymentMode: 'CASH',
      accountId,
    });
    await expect(archiveEligibleTransactions(userId.toString())).rejects.toThrow('Connect Google Drive');

    expect(await TransactionModel.findById(transaction._id)).not.toBeNull();
    expect(await TransactionArchiveBatchModel.findOne({ userId })).toMatchObject({ status: 'FAILED' });
  });

  it('archives only after Sheet read-back verification and preserves balance and detail', async () => {
    const transaction = await TransactionModel.create({
      userId,
      amountPaise: 5_000,
      transactionDate: new Date('2000-01-15T12:00:00.000Z'),
      type: 'EXPENSE',
      categoryId: expenseCategoryId,
      paymentMode: 'CASH',
      accountId,
      idempotencyKey: 'archived-idempotency-key',
    });
    await ActivityLogModel.create({
      userId,
      transactionId: transaction._id,
      action: 'CREATED',
      transactionType: 'EXPENSE',
      source: 'MANUAL',
      amountPaise: 5_000,
      effects: [{ accountId: new Types.ObjectId(accountId), deltaPaise: -5_000 }],
      changes: [],
      snapshot: { id: transaction._id.toString(), type: 'EXPENSE', amountPaise: 5_000 },
      context: null,
      occurredAt: new Date('2000-01-15T12:00:00.000Z'),
    });
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encryptedToken = Buffer.concat([cipher.update('refresh-token', 'utf8'), cipher.final()]);
    const originalEncryptionKey = env.ARCHIVE_TOKEN_ENCRYPTION_KEY;
    env.ARCHIVE_TOKEN_ENCRYPTION_KEY = key.toString('base64');
    const rowsBySheet = new Map<string, string[][]>();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'access-token' }), { status: 200 });
      }
      if (url.includes('?fields=sheets.properties.title')) {
        return new Response(JSON.stringify({ sheets: [{ properties: { title: 'Transactions' } }] }), { status: 200 });
      }
      if (url.includes(':batchUpdate')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/values/') && init?.method === 'PUT') {
        return new Response('{}', { status: 200 });
      }
      if (url.includes(':append')) {
        const range = decodeURIComponent(url.split('/values/')[1].split(':append')[0]);
        const sheetName = range.split('!')[0].replaceAll("'", '');
        const rows = rowsBySheet.get(sheetName) ?? [];
        rowsBySheet.set(
          sheetName,
          [...rows, ...((JSON.parse(String(init?.body)) as { values: string[][] }).values)],
        );
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/values:batchGet')) {
        const ranges = new URL(url).searchParams.getAll('ranges');
        return new Response(JSON.stringify({
          valueRanges: ranges.map((range) => {
            const sheetName = range.split('!')[0].replaceAll("'", '');
            return {
              values: [
                ['Archive batch ID', 'Record type', 'Record ID', 'Payload SHA-256', 'JSON payload'],
                ...(rowsBySheet.get(sheetName) ?? []),
              ],
            };
          }),
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));

    try {
      await GoogleArchiveConnectionModel.create({
        userId,
        encryptedRefreshToken: encryptedToken.toString('base64'),
        encryptionIv: iv.toString('base64'),
        encryptionTag: cipher.getAuthTag().toString('base64'),
        spreadsheetId: 'test-sheet',
      });

      const result = await archiveEligibleTransactions(userId.toString());

      expect(result.archived).toBe(1);
      expect(rowsBySheet.has('2000-01')).toBe(true);
      expect(rowsBySheet.has('Transactions')).toBe(false);
      expect(await TransactionModel.findById(transaction._id)).toBeNull();
      expect(await ActivityLogModel.countDocuments({ transactionId: transaction._id })).toBe(0);
      expect(await TransactionArchiveBatchModel.findOne({ batchId: result.batchId })).toMatchObject({
        status: 'COMMITTED',
        month: '2000-01',
        transactionCount: 1,
        activityLogCount: 1,
        recordCount: 2,
      });
      expect(await accountService.getBalancePaise(userId.toString(), accountId)).toBe(95_000);
      expect((await getMonthlySummary(userId.toString(), 2000, 1)).totals.expense).toBe(50);
      expect((await getMonthlySpendingByCategory(userId.toString(), 2000, 1))[0]).toMatchObject({
        categoryId: expenseCategoryId,
        actualSpent: 50,
        transactionCount: 1,
      });
      expect((await listTransactions(userId.toString(), {
        page: 1,
        limit: 20,
        type: 'EXPENSE',
        from: '2000-01-01',
        to: '2000-01-31',
        sortBy: 'transactionDate',
        sortOrder: 'desc',
      })).items).toMatchObject([{ id: transaction._id.toString(), isArchived: true, amount: 50 }]);
      expect((await accountService.listTransactions(userId.toString(), accountId, {
        page: 1,
        limit: 20,
        from: '2000-01-01',
        to: '2000-01-31',
      })).items).toMatchObject([{ id: transaction._id.toString(), isArchived: true }]);
      expect(await getArchivedTransactionById(userId.toString(), transaction._id.toString())).toMatchObject({
        id: transaction._id.toString(),
        amount: 50,
        isArchived: true,
      });
      expect(await listArchivedActivityLogDtos(userId.toString(), { transactionId: transaction._id.toString() })).toMatchObject([
        { transactionId: transaction._id.toString(), action: 'CREATED', amount: 50 },
      ]);
      expect((await listActivityLogs(userId.toString(), {
        page: 1,
        limit: 20,
        transactionId: transaction._id.toString(),
      })).items).toMatchObject([{ transactionId: transaction._id.toString(), action: 'CREATED' }]);
      await expect(updateTransaction(userId.toString(), transaction._id.toString(), { note: 'change' }))
        .rejects.toThrow('Archived transactions are read-only');
      await expect(deleteTransaction(userId.toString(), transaction._id.toString()))
        .rejects.toThrow('Archived transactions are read-only');
      await expect(createTransaction(userId.toString(), {
        amount: 50,
        transactionDate: '2026-11-14',
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
        idempotencyKey: 'archived-idempotency-key',
      })).rejects.toThrow('Duplicate financial request');
      const committedBatch = await TransactionArchiveBatchModel.findOne({ batchId: result.batchId });
      const monthlyRows = rowsBySheet.get('2000-01')!;
      rowsBySheet.set('Transactions', monthlyRows);
      rowsBySheet.delete('2000-01');
      committedBatch!.month = null;
      await committedBatch!.save();
      expect(await getArchivedTransactionById(userId.toString(), transaction._id.toString()))
        .toMatchObject({ id: transaction._id.toString(), isArchived: true });

      const rows = rowsBySheet.get('Transactions')!;
      rows[0][4] = 'tampered payload';
      await expect(getArchivedTransactionById(userId.toString(), transaction._id.toString()))
        .rejects.toThrow('integrity verification');
    } finally {
      vi.unstubAllGlobals();
      env.ARCHIVE_TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
    }
  });

  it('previews only old isolated income and expenses with month, account, and category totals', async () => {
    const transactions = await TransactionModel.create([
      {
        userId,
        amountPaise: 5_000,
        transactionDate: new Date('2000-01-15T12:00:00.000Z'),
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
      },
      {
        userId,
        amountPaise: 2_500,
        transactionDate: new Date('2000-01-20T12:00:00.000Z'),
        type: 'INCOME',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
      },
      {
        userId,
        amountPaise: 9_000,
        transactionDate: new Date('2000-01-21T12:00:00.000Z'),
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
        plannedExpenseId: new Types.ObjectId(),
      },
      {
        userId,
        amountPaise: 8_000,
        refundedPaise: 1_000,
        transactionDate: new Date('2000-01-22T12:00:00.000Z'),
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
      },
      {
        userId,
        amountPaise: 7_000,
        transactionDate: new Date(),
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
      },
      {
        userId,
        amountPaise: 6_000,
        transactionDate: new Date('2000-01-23T12:00:00.000Z'),
        type: 'TRANSFER',
        categoryId: transferCategoryId,
        paymentMode: 'CASH',
        accountId,
        toAccountId: destinationAccountId,
      },
      {
        userId,
        amountPaise: 4_000,
        transactionDate: new Date('2000-01-24T12:00:00.000Z'),
        type: 'EXPENSE',
        categoryId: expenseCategoryId,
        paymentMode: 'CASH',
        accountId,
        idempotencyKey: 'recurring-preview-exclusion',
      },
    ]);

    const preview = await getTransactionArchivePreview(userId.toString());

    expect(preview.transactionCount).toBe(2);
    expect(preview.totals).toEqual({
      transactionCount: 2,
      income: { transactionCount: 1, amount: 25 },
      expense: { transactionCount: 1, amount: 50 },
    });
    expect(preview.items).toHaveLength(2);
    expect(preview.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ month: '2000-01', type: 'INCOME', amount: 25, transactionCount: 1 }),
      expect.objectContaining({ month: '2000-01', type: 'EXPENSE', amount: 50, transactionCount: 1 }),
    ]));
    expect(await TransactionModel.countDocuments({ userId })).toBe(7);
  });

  it('updates ordinary expense transactions and updates a linked lending principal', async () => {
    const expense = await createTransaction(userId.toString(), {
      type: 'EXPENSE', amount: 10, transactionDate: '2026-11-03', categoryId: expenseCategoryId,
      paymentMode: 'CASH', accountId, description: 'Groceries',
    });
    const editedExpense = await updateTransaction(userId.toString(), expense.id, {
      amount: 12, description: 'Weekly groceries',
    });
    expect(editedExpense.amount).toBe(12);
    expect(editedExpense.description).toBe('Weekly groceries');

    const lent = await createTransaction(userId.toString(), {
      type: 'LENDING', amount: 100, transactionDate: '2026-11-03', categoryId: lendingCategoryId,
      paymentMode: 'CASH', accountId, personName: 'Alex',
    });
    const editedLending = await updateTransaction(userId.toString(), lent.id, { amount: 120 });
    expect(editedLending.amount).toBe(120);
    const record = await LendingRecordModel.findById(lent.linkedRecordId);
    expect(record?.originalAmountPaise).toBe(12_000);
    expect(record?.outstandingPaise).toBe(12_000);
  });

  it('edits and deletes partial repayment transactions while restoring linked outstanding correctly', async () => {
    const lent = await createTransaction(userId.toString(), {
      type: 'LENDING', amount: 100, transactionDate: '2026-11-03', categoryId: lendingCategoryId,
      paymentMode: 'CASH', accountId, personName: 'Alex',
    });
    const repayment = await createTransaction(userId.toString(), {
      type: 'LENDING_REPAYMENT', amount: 30, transactionDate: '2026-11-04', categoryId: lendingCategoryId,
      paymentMode: 'CASH', accountId, linkedRecordId: lent.linkedRecordId,
    });

    await updateTransaction(userId.toString(), repayment.id, { amount: 50 });
    let record = await LendingRecordModel.findById(lent.linkedRecordId);
    expect(record?.outstandingPaise).toBe(5_000);
    expect(record?.totalRepaidPaise).toBe(5_000);

    await deleteTransaction(userId.toString(), repayment.id);
    record = await LendingRecordModel.findById(lent.linkedRecordId);
    expect(record?.outstandingPaise).toBe(10_000);
    expect(record?.totalRepaidPaise).toBe(0);
    expect(await RepaymentModel.findOne({ transactionId: repayment.id })).toMatchObject({ isDeleted: true });
    expect(await TransactionModel.findById(repayment.id)).toMatchObject({ isDeleted: true });
  });

  it('deletes ordinary transactions and rejects deleting a parent with outstanding repayment history', async () => {
    const expense = await createTransaction(userId.toString(), {
      type: 'EXPENSE', amount: 5, transactionDate: '2026-11-03', categoryId: expenseCategoryId,
      paymentMode: 'CASH', accountId,
    });
    expect(await deleteTransaction(userId.toString(), expense.id)).toEqual({ deleted: true });
    expect(await TransactionModel.findById(expense.id)).toMatchObject({ isDeleted: true });

    const lent = await createTransaction(userId.toString(), {
      type: 'LENDING', amount: 100, transactionDate: '2026-11-03', categoryId: lendingCategoryId,
      paymentMode: 'CASH', accountId, personName: 'Alex',
    });
    await createTransaction(userId.toString(), {
      type: 'LENDING_REPAYMENT', amount: 20, transactionDate: '2026-11-04', categoryId: lendingCategoryId,
      paymentMode: 'CASH', accountId, linkedRecordId: lent.linkedRecordId,
    });
    await expect(deleteTransaction(userId.toString(), lent.id)).rejects.toThrow('existing repayments');
  });

  it('deletes borrowing and its repayment transaction records while restoring outstanding', async () => {
    const borrowed = await createTransaction(userId.toString(), {
      type: 'BORROWING', amount: 100, transactionDate: '2026-11-03', categoryId: borrowingCategoryId,
      paymentMode: 'CASH', accountId, personName: 'Jordan',
    });
    const repayment = await createTransaction(userId.toString(), {
      type: 'BORROWING_REPAYMENT', amount: 35, transactionDate: '2026-11-04', categoryId: borrowingCategoryId,
      paymentMode: 'CASH', accountId, linkedRecordId: borrowed.linkedRecordId,
    });

    await deleteTransaction(userId.toString(), repayment.id);
    const record = await BorrowingRecordModel.findById(borrowed.linkedRecordId);
    expect(record?.outstandingPaise).toBe(10_000);
    expect(record?.totalRepaidPaise).toBe(0);
    expect(await RepaymentModel.findOne({ transactionId: repayment.id })).toMatchObject({ isDeleted: true });
    expect(await TransactionModel.findById(repayment.id)).toMatchObject({ isDeleted: true });

    await deleteTransaction(userId.toString(), borrowed.id);
    expect(await BorrowingRecordModel.findById(borrowed.linkedRecordId)).toMatchObject({ isDeleted: true });
    expect(await TransactionModel.findById(borrowed.id)).toMatchObject({ isDeleted: true });
  });

  it('updates refunds without exceeding their original expense and releases the hold on delete', async () => {
    const expense = await createTransaction(userId.toString(), {
      type: 'EXPENSE', amount: 100, transactionDate: '2026-11-03', categoryId: expenseCategoryId,
      paymentMode: 'CASH', accountId,
    });
    const refund = await createTransaction(userId.toString(), {
      type: 'REFUND', amount: 20, transactionDate: '2026-11-05', categoryId: expenseCategoryId,
      paymentMode: 'CASH', accountId, linkedTransactionId: expense.id,
    });

    await updateTransaction(userId.toString(), refund.id, { amount: 35 });
    const original = await TransactionModel.findById(expense.id);
    expect(original?.refundedPaise).toBe(3_500);
    await expect(updateTransaction(userId.toString(), refund.id, { amount: 101 })).rejects.toThrow('Refund exceeds');

    await deleteTransaction(userId.toString(), refund.id);
    expect(await TransactionModel.findById(refund.id)).toMatchObject({ isDeleted: true });
    const afterDelete = await TransactionModel.findById(expense.id);
    expect(afterDelete?.refundedPaise).toBe(0);
  });

  it('edits transfer amount and destination while account balances remain ledger-derived', async () => {
    const transfer = await createTransaction(userId.toString(), {
      type: 'TRANSFER', amount: 100, transactionDate: '2026-11-03', categoryId: transferCategoryId,
      paymentMode: 'BANK_TRANSFER', accountId, toAccountId: destinationAccountId,
    });

    await updateTransaction(userId.toString(), transfer.id, {
      amount: 150,
      toAccountId: accountId,
      accountId: destinationAccountId,
    });

    expect(await accountService.getBalancePaise(userId.toString(), accountId)).toBe(115_000);
    expect(await accountService.getBalancePaise(userId.toString(), destinationAccountId)).toBe(-15_000);
    expect((await TransactionModel.findById(transfer.id))?.toAccountId?.toString()).toBe(accountId);
  });
});
