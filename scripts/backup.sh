#!/usr/bin/env bash
# Write an encrypted dump of a local development database to backups/, plus its proof images.
# Usage: npm run db:backup [-- database-name]
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env ]] && BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-$(sed -n 's/^BACKUP_PASSPHRASE=//p' .env)}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
export BACKUP_PASSPHRASE
database="${1:-hellopay_dev}"
# This dumps the local container only. If the app writes somewhere else, a "good" backup would be a lie.
[[ -f .env ]] && MONGODB_URI="${MONGODB_URI:-$(sed -n 's/^MONGODB_URI=//p' .env | tail -1)}"
if [[ $# == 0 && ! "${MONGODB_URI:-}" =~ ^\"?mongodb://(127\.0\.0\.1|localhost):27019/hellopay_dev ]]; then
  echo "MONGODB_URI does not name the local hellopay_dev database, and this script can back up only that one." >&2
  echo "To back up the local database anyway: npm run db:backup -- hellopay_dev" >&2
  exit 1
fi
umask 077
mkdir -p backups
file="backups/${database}-$(date -u +%Y%m%dT%H%M%SZ)-$$.archive.gz.enc"
evidence="${file%.archive.gz.enc}.evidence.tar.enc"
trap 'rm -f "$file.partial" "$evidence.partial"' EXIT
seal() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE; }
docker compose -f compose.dev.yml exec -T mongo mongodump --quiet --port 27019 --db "$database" --archive --gzip \
  | seal > "$file.partial"
mv "$file.partial" "$file"
# Files are copied after the database: every proof the dump knows about already has its file.
if [[ "$database" == hellopay_dev && -d var/evidence ]]; then
  tar -C var/evidence -cf - . | seal > "$evidence.partial"
  mv "$evidence.partial" "$evidence"
fi
(cd backups && sha256sum "$(basename "$file")" $([[ -f "../$evidence" ]] && basename "$evidence") > "$(basename "$file").sha256")
# Recorded after the dump, so that monitoring knows when the last good backup was made.
docker compose -f compose.dev.yml exec -T mongo mongosh --quiet --port 27019 "$database" --eval \
  "db.operation_records.insertOne({ environment: 'development', kind: 'backup', ok: true, detail: '$(basename "$file")', createdAt: new Date() })" < /dev/null > /dev/null
echo "$file"
