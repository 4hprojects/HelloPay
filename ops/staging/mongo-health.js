// Healthy means: accepts writes. The first run also starts the replica set, which transactions need.
/* global connect, quit, rs */
const { MONGO_INITDB_ROOT_USERNAME: user, MONGO_INITDB_ROOT_PASSWORD: password } = process.env;
try {
  globalThis.db = connect(`mongodb://${user}:${password}@127.0.0.1:27017/admin?directConnection=true`);
  if (!globalThis.db.hello().isWritablePrimary) {
    rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] });
    quit(1);
  }
} catch {
  quit(1);
}
