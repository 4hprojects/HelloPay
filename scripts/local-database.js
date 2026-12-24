// Point a script at a database in the local development container, whatever .env says.
// Restore and rehearsal work only there, so they must never follow a remote MONGODB_URI.
export function useDatabase([database, evidenceDir]) {
  if (database) {
    if (!/^[A-Za-z0-9_]+$/.test(database)) {
      throw new Error('Database names may use letters, digits and _ only');
    }
    process.env.MONGODB_URI = `mongodb://127.0.0.1:27019/${database}?replicaSet=rs0&directConnection=true`;
  }
  if (evidenceDir) {
    process.env.EVIDENCE_DIR = evidenceDir;
  }
}
