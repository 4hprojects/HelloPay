#!/usr/bin/env bash
# Encrypted copies of the database and proof images. Runs inside the backup container.
# Usage: backup.sh once | schedule
set -euo pipefail
umask 077
export BACKUP_PASSPHRASE
seal() { openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSPHRASE; }
unseal() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE; }
say() { echo "$(date -Is) $*"; }

record() { # true|false, detail
  OK="$1" DETAIL="$2" mongosh --quiet --nodb --eval '
    connect(process.env.BACKUP_URI).operation_records.insertOne({ environment: "staging", kind: "backup", ok: process.env.OK === "true", detail: process.env.DETAIL, createdAt: new Date() })' > /dev/null
}

# Write one encrypted file, then read it back: a file that cannot be opened is not a backup.
store() { # final file; plain bytes on stdin
  local plain
  plain=$({ tee /dev/fd/3 | seal > "$1.partial"; } 3>&1 | sha256sum)
  sync "$1.partial"
  [[ "$(unseal < "$1.partial" | sha256sum)" == "$plain" ]] || { echo "Could not read back $1" >&2; return 1; }
  mv "$1.partial" "$1"
}

once() {
  exec 9> /backups/.lock
  flock -w 600 9
  rm -f /backups/*.partial
  name="${DATABASE}-$(date -u +%Y%m%dT%H%M%SZ)"
  # An unfinished backup must not stay behind looking like a good one.
  trap 'rm -f "/backups/$name".*' EXIT
  printf 'uri: "%s"\n' "$BACKUP_URI" > /tmp/dump.yml # a file, so the password is not in the process list
  mongodump --quiet --config /tmp/dump.yml --archive --gzip | store "/backups/$name.archive.gz.enc"
  # Files are copied after the database: every proof the dump knows about already has its file.
  files=("$name.archive.gz.enc")
  if [[ -d "/data/evidence/$DATABASE" ]]; then
    tar -C "/data/evidence/$DATABASE" -cf - . | store "/backups/$name.evidence.tar.enc"
    files+=("$name.evidence.tar.enc")
  fi
  cd /backups
  sha256sum "${files[@]}" > "$name.sha256.partial"
  mv "$name.sha256.partial" "$name.archive.gz.enc.sha256" # last: its presence marks a complete backup
  trap - EXIT
  record true "$name.archive.gz.enc"
  prune
  echo "$name.archive.gz.enc"
}

# Remove complete backups older than the limit, but always keep the seven newest.
prune() {
  local sum base
  find /backups -maxdepth 1 -name "${DATABASE}-*Z.archive.gz.enc.sha256" -printf '%f\n' | sort -r | tail -n +8 | while read -r sum; do
    [[ -n "$(find "/backups/$sum" -mtime "+$BACKUP_KEEP_DAYS")" ]] || continue
    base="${sum%.archive.gz.enc.sha256}"
    rm -f "/backups/$sum" "/backups/$base.archive.gz.enc" "/backups/$base.evidence.tar.enc"
  done
}

schedule() {
  trap 'exit 0' TERM INT
  local due newest
  while true; do
    due=$(date -d "today $BACKUP_HOUR:00" +%s)
    (( $(date +%s) >= due )) || due=$(date -d "yesterday $BACKUP_HOUR:00" +%s)
    newest=$(find /backups -maxdepth 1 -name "${DATABASE}-*Z.archive.gz.enc.sha256" -printf '%T@\n' | sort -n | tail -1)
    newest=${newest%.*}
    # Also catches up after the machine was off at the planned time.
    if (( ${newest:-0} < due )); then
      # A separate process: inside "if", bash would ignore errors in a function.
      if file=$(bash "$0" once); then
        say "backup finished: $file"
      else
        say "backup FAILED, next try in 30 minutes" >&2
        record false 'See the log of the backup container' || true
        sleep 1800 & wait $!
      fi
    fi
    sleep 60 & wait $!
  done
}

case "${1:-}" in
  once) once ;;
  schedule) schedule ;;
  *) echo 'Usage: backup.sh once | schedule' >&2; exit 1 ;;
esac
