#!/usr/bin/env bash
# Back up a database, restore it under a temporary name, and compare content hashes and indexes.
# Usage: npm run db:rehearse [-- database-name]
set -euo pipefail
cd "$(dirname "$0")/.."
database="${1:-hellopay_dev}"
copy="hellopay_rehearsal_$$"
mongo() { docker compose -f compose.dev.yml exec -T mongo mongosh --quiet --port 27019 "$1" --eval "$2" < /dev/null; }
trap 'mongo "$copy" "db.dropDatabase()" > /dev/null; rm -rf "var/evidence-$copy"' EXIT
fingerprint='const h = db.runCommand({ dbHash: 1 }).collections; print(JSON.stringify(Object.keys(h).sort().map((n) => [n, h[n], db.getCollection(n).countDocuments(), db.getCollection(n).getIndexes().map((i) => i.name + (i.unique ? "!" : "")).sort()])))'
before=$(mongo "$database" "$fingerprint")
file=$(bash scripts/backup.sh "$database" | tail -1)
bash scripts/restore.sh "$file" "$database" "$copy"
after=$(mongo "$copy" "$fingerprint")
if [[ "$before" == "[]" ]]; then echo "FAILED: $database is empty, nothing was proven" >&2; exit 1; fi
if [[ "$before" != "$after" ]]; then echo "FAILED: restored data differs" >&2; exit 1; fi
if [[ "$database" == hellopay_dev && -d var/evidence ]]; then
  diff -r var/evidence "var/evidence-$copy" || { echo "FAILED: restored proof images differ" >&2; exit 1; }
  echo "Proof images match: $(find var/evidence -type f | wc -l)"
fi
echo "PASSED: every collection, document hash and index matches ($file)"
