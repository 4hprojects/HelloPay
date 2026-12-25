#!/usr/bin/env bash
# Back up a database, restore it under a temporary name, compare content hashes and indexes, and check
# that the financial records agree and that the copy is held. Heartbeats and monitor state are left out
# of the comparison, because running processes change them all the time. At the end it also replaces the
# encryption key of the copy, and checks that everything still opens.
# Usage: npm run db:rehearse [-- database-name]
set -euo pipefail
cd "$(dirname "$0")/.."
database="${1:-hellopay_dev}"
copy="hellopay_rehearsal_$$"
mongo() { docker compose -f compose.dev.yml exec -T mongo mongosh --quiet --port 27019 "$1" --eval "$2" < /dev/null; }
SECONDS=0
record() { mongo "$database" "db.operation_records.insertOne({ environment: 'development', kind: 'restore_test', ok: $1, detail: '$2', createdAt: new Date() })" > /dev/null; }
done_ok=0
finish() {
  mongo "$copy" "db.dropDatabase()" > /dev/null; rm -rf "var/evidence-$copy"
  if [[ "$done_ok" == 1 ]]; then record true "Restored and checked in ${SECONDS} seconds"; else record false "See the output of npm run db:rehearse"; fi
}
trap finish EXIT
fingerprint='const h = db.runCommand({ dbHash: 1 }).collections; print(JSON.stringify(Object.keys(h).filter((n) => !["worker_heartbeats", "system_state"].includes(n)).sort().map((n) => [n, h[n], db.getCollection(n).countDocuments(), db.getCollection(n).getIndexes().map((i) => i.name + (i.unique ? "!" : "")).sort()])))'
before=$(mongo "$database" "$fingerprint")
file=$(bash scripts/backup.sh "$database" | tail -1)
SKIP_HOLD=1 bash scripts/restore.sh "$file" "$database" "$copy"
after=$(mongo "$copy" "$fingerprint")
if [[ "$before" == "[]" ]]; then echo "FAILED: $database is empty, nothing was proven" >&2; exit 1; fi
if [[ "$before" != "$after" ]]; then echo "FAILED: restored data differs" >&2; exit 1; fi
if [[ "$database" == hellopay_dev && -d var/evidence ]]; then
  diff -r var/evidence "var/evidence-$copy" || { echo "FAILED: restored proof images differ" >&2; exit 1; }
  echo "Proof images match: $(find var/evidence -type f | wc -l)"
fi
node --env-file=.env scripts/check-integrity.js "$copy" "var/evidence-$copy"
node --env-file=.env scripts/hold-restored.js "$copy"
held=$(mongo "$copy" "print(db.system_state.countDocuments({ outboundHold: { \$ne: null } }) === 1 && db.receiving_accounts.countDocuments({ needsCheck: { \$ne: true } }) === 0)")
[[ "$held" == true ]] || { echo "FAILED: the restored copy is not held" >&2; exit 1; }
# Replace the encryption key on the copy only, then prove that everything opens without the old key.
old_key="${ENCRYPTION_KEY:-$(sed -n 's/^ENCRYPTION_KEY=//p' .env | tail -1)}"
new_key=$(openssl rand -base64 32)
hash_key="${HASH_KEY:-$(sed -n 's/^HASH_KEY=//p' .env | tail -1)}"
export HASH_KEY="${hash_key:-$old_key}"
ENCRYPTION_KEYS_OLD="$old_key" ENCRYPTION_KEY="$new_key" node --env-file=.env scripts/rekey.js --write "$copy" "var/evidence-$copy"
ENCRYPTION_KEYS_OLD='' ENCRYPTION_KEY="$new_key" node --env-file=.env scripts/rekey.js "$copy" "var/evidence-$copy"
ENCRYPTION_KEYS_OLD='' ENCRYPTION_KEY="$new_key" node --env-file=.env scripts/check-integrity.js "$copy" "var/evidence-$copy"
done_ok=1
echo "PASSED in ${SECONDS}s: every collection, document hash and index matches ($file)"
