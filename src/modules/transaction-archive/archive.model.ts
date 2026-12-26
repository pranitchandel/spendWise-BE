import { Schema, model, type InferSchemaType, type Types } from 'mongoose';

const googleArchiveConnectionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    encryptedRefreshToken: { type: String, required: true },
    encryptionIv: { type: String, required: true },
    encryptionTag: { type: String, required: true },
    spreadsheetId: { type: String, required: true },
    connectedAt: { type: Date, required: true, default: () => new Date() },
  },
  { timestamps: true },
);

export const GoogleArchiveConnectionModel = model('GoogleArchiveConnection', googleArchiveConnectionSchema);

const archiveAggregateSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    month: { type: String, required: true },
    type: { type: String, enum: ['INCOME', 'EXPENSE'], required: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    transactionCount: { type: Number, required: true, min: 1 },
    amountPaise: { type: Number, required: true, min: 1 },
  },
  { timestamps: false },
);

archiveAggregateSchema.index(
  { userId: 1, month: 1, type: 1, accountId: 1, categoryId: 1 },
  { unique: true },
);

export const TransactionArchiveAggregateModel = model('TransactionArchiveAggregate', archiveAggregateSchema);

const archiveBatchSummarySchema = new Schema(
  {
    month: { type: String, required: true },
    type: { type: String, enum: ['INCOME', 'EXPENSE'], required: true },
    accountId: { type: Schema.Types.ObjectId, required: true },
    categoryId: { type: Schema.Types.ObjectId, required: true },
    transactionCount: { type: Number, required: true },
    amountPaise: { type: Number, required: true },
  },
  { _id: false },
);

const transactionArchiveBatchSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    batchId: { type: String, required: true },
    month: { type: String, default: null },
    spreadsheetId: { type: String, required: true },
    status: { type: String, enum: ['BACKING_UP', 'VERIFIED', 'COMMITTED', 'FAILED'], required: true },
    checksum: { type: String, required: true },
    transactionCount: { type: Number, required: true },
    activityLogCount: { type: Number, required: true, default: 0 },
    recordCount: { type: Number, required: true },
    transactionIds: { type: [String], default: [] },
    idempotencyKeys: { type: [String], default: [] },
    minDate: { type: Date, required: true },
    maxDate: { type: Date, required: true },
    summaries: { type: [archiveBatchSummarySchema], default: [] },
    verifiedAt: { type: Date, default: null },
    committedAt: { type: Date, default: null },
    error: { type: String, default: '' },
  },
  { timestamps: true },
);

transactionArchiveBatchSchema.index({ userId: 1, batchId: 1 }, { unique: true });
transactionArchiveBatchSchema.index({ userId: 1, status: 1, minDate: 1 });
transactionArchiveBatchSchema.index({ userId: 1, status: 1, month: 1 });
transactionArchiveBatchSchema.index({ userId: 1, transactionIds: 1, status: 1 });
transactionArchiveBatchSchema.index({ userId: 1, idempotencyKeys: 1 }, { unique: true });

export type TransactionArchiveBatchDocument = InferSchemaType<typeof transactionArchiveBatchSchema> & {
  _id: Types.ObjectId;
};

export const TransactionArchiveBatchModel = model('TransactionArchiveBatch', transactionArchiveBatchSchema);

const transactionArchiveLockSchema = new Schema(
  {
    _id: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    ownerId: { type: String, required: true },
    lockedUntil: { type: Date, required: true },
  },
  { timestamps: true, _id: false },
);

export const TransactionArchiveLockModel = model('TransactionArchiveLock', transactionArchiveLockSchema);