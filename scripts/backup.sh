#!/usr/bin/env bash
# Write an encrypted dump of a local development database to backups/.
# Usage: npm run db:backup [-- database-name]
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env ]] && BACKUP_PASSPHRASE="${BACKUP_PASSPHRASE:-$(sed -n 's/^BACKUP_PASSPHRASE=//p' .env)}"
: "${BACKUP_PASSPHRASE:?BACKUP_PASSPHRASE is required}"
export BACKUP_PASSPHRASE
database="${1:-hellopay_dev}"
umask 077
mkdir -p backups
file="backups/${database}-$(date -u +%Y%m%dT%H%M%SZ)-$$.archive.gz.enc"
trap 'rm -f "$file.partial"' EXIT
docker compose -f compose.dev.yml exec -T mongo mongodump --quiet --port 27019 --db "$database" --archive --gzip \
  | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE > "$file.partial"
mv "$file.partial" "$file"
(cd backups && sha256sum "$(basename "$file")" > "$(basename "$file").sha256")
echo "$file"
