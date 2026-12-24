#!/usr/bin/env bash
# Restore an encrypted backup into a new, empty local database. Never overwrites.
# Usage: npm run db:restore -- <backup-file> <source-database> <new-database>
set -euo pipefail
cd "$(dirname "$0")/.."
file="${1:?backup file required}" source="${2:?source database required}" target="${3:?new database required}"
[[ "$source$target" =~ ^[A-Za-z0-9_]+$ ]] || { echo "Database names may use letters, digits and _ only" >&2; exit 1; }
[[ -f .env ]] && BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-$(sed -n 's/^BACKUP_PASSPHRASE=//p' .env)}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
export BACKUP_PASSPHRASE
mongo=(docker compose -f compose.dev.yml exec -T mongo)
(cd "$(dirname "$file")" && sha256sum --quiet -c "$(basename "$file").sha256")
count=$("${mongo[@]}" mongosh --quiet --port 27019 "$target" --eval 'db.getCollectionNames().length' < /dev/null)
[[ "$count" == 0 ]] || { echo "Database $target is not empty; refusing to restore" >&2; exit 1; }
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE < "$file" \
  | "${mongo[@]}" mongorestore --quiet --port 27019 --archive --gzip --nsFrom "$source.*" --nsTo "$target.*"
echo "Restored $source into $target. Reconcile bank records before accepting payments."
