#!/usr/bin/env bash
# Restore an encrypted backup into a new, empty local database, and its proof images into
# var/evidence-<new-database>. Never overwrites.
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
evidence="${file%.archive.gz.enc}.evidence.tar.enc" evidence_dir="var/evidence-$target"
[[ ! -e "$evidence_dir" ]] || { echo "$evidence_dir already exists; refusing to restore" >&2; exit 1; }
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE < "$file" \
  | "${mongo[@]}" mongorestore --quiet --port 27019 --archive --gzip --nsFrom "$source.*" --nsTo "$target.*"
if [[ -f "$evidence" ]]; then
  (umask 077 && mkdir -p "$evidence_dir")
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE < "$evidence" | tar -C "$evidence_dir" -xpf -
  echo "Proof images are in $evidence_dir. Set EVIDENCE_DIR to use them."
fi
if [[ "${SKIP_HOLD:-}" != 1 ]]; then # only the rehearsal skips it, to compare first
  node --env-file=.env scripts/hold-restored.js "$target" || { echo "FAILED to hold $target: do not start any worker on it" >&2; exit 1; }
  echo "Sending is off and all banks are closed in $target until you check it on the System health page."
fi
echo "Restored $source into $target. Reconcile bank records before accepting payments."
