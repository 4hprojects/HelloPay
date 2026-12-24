import mongoose from 'mongoose';

mongoose.set('strictQuery', 'throw');

/** Connect and make sure every unique index exists: they enforce financial invariants. */
export async function connectDatabase(uri) {
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 5000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName) {
    throw new Error('MongoDB must be a replica set: HelloPay needs transactions');
  }
  await dropObsoleteIndexes();
  await Promise.all(
    Object.values(mongoose.models).map(async (model) => {
      await model.createCollection();
      await model.createIndexes();
    }),
  );
}

// Indexes that earlier versions created and that are now wrong: [collection, index name].
const OBSOLETE_INDEXES = [['bank_reconciliations', 'accountId_1_coveredThrough_1']];

async function dropObsoleteIndexes() {
  for (const [collection, name] of OBSOLETE_INDEXES) {
    const indexes = await mongoose.connection.db.collection(collection).indexes().catch(() => []); // no such collection yet
    if (indexes.some((index) => index.name === name)) {
      await mongoose.connection.db.collection(collection).dropIndex(name).catch((error) => {
        if (error.codeName !== 'IndexNotFound') { // another process dropped it first
          throw error;
        }
      });
    }
  }
}

export const disconnectDatabase = () => mongoose.disconnect();

/** Run `work(session)` in a transaction. It may be retried, so it must have no outside side effects. */
export async function withTransaction(work) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  } finally {
    await session.endSession();
  }
}

const BLOCKED_QUERIES = [
  'updateOne',
  'updateMany',
  'replaceOne',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'deleteOne',
  'deleteMany',
];

/**
 * Mongoose plugin: records can be inserted but never changed or removed by the application.
 * `allow` opens single operations for schemas whose other fields are immutable.
 */
export function appendOnly(schema, { allow = [] } = {}) {
  const refuse = () => {
    throw new Error('This collection is append-only');
  };
  schema.pre(BLOCKED_QUERIES.filter((name) => !allow.includes(name)), { query: true, document: false }, refuse);
  schema.pre(['updateOne', 'deleteOne'], { query: false, document: true }, refuse);
  schema.pre('bulkWrite', refuse);
  schema.pre('save', function onSave() {
    if (!this.isNew) {
      refuse();
    }
  });
}
