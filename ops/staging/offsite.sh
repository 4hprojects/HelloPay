#!/bin/sh
# Copies finished backups to a private bucket. Runs inside the offsite container, which sees only the
# encrypted files and cannot change them. It never deletes: a file removed here stays in the bucket.
# Usage: offsite.sh once | now | schedule | list | fetch <file>
set -eu
umask 077
remote="r2:$BUCKET"
say() { echo "$(date -Iseconds) $*"; }
# The newest finished backup. The .sha256 file is written last, so it marks a complete set.
newest() { find /backups -maxdepth 1 -name '*Z.archive.gz.enc.sha256' | sed 's|.*/||; s|\.archive\.gz\.enc\.sha256$||' | sort -t- -k2 | tail -1; }
# --immutable: a changed local file is an error, it never replaces the good copy.
send() { rclone copy /backups "$remote" --max-depth 1 --files-from "$1" --immutable --retries 3 --low-level-retries 3 --contimeout 15s; }

once() {
  exec 9> /tmp/lock
  flock 9
  base=$(newest)
  [ -n "$base" ] || { echo 'There is no finished backup yet'; return 0; }
  : > /tmp/data; : > /tmp/marks; : > /tmp/newest
  find /backups -maxdepth 1 -name '*Z.archive.gz.enc.sha256' | sed 's|.*/||; s|\.archive\.gz\.enc\.sha256$||' | while read -r name; do
    for file in "$name.archive.gz.enc" "$name.evidence.tar.enc"; do
      [ ! -f "/backups/$file" ] || echo "$file" >> /tmp/data
    done
    echo "$name.archive.gz.enc.sha256" >> /tmp/marks
  done
  grep -F "$base." /tmp/data /tmp/marks -h > /tmp/newest
  send /tmp/data
  send /tmp/marks # last, here too
  # Compare what the bucket holds: every file by size, the newest backup by content.
  rclone check /backups "$remote" --max-depth 1 --one-way --size-only --files-from /tmp/data
  rclone check /backups "$remote" --max-depth 1 --one-way --files-from /tmp/newest
  echo "$base" > /tmp/copied
  echo "$base.archive.gz.enc"
}

# The backup container cannot reach the internet and this one cannot reach the database,
# so the result travels as one line in a small file.
report() { # true|false, detail
  printf '%s %s %s\n' "$(date +%s)" "$1" "$2" > /status/result.partial
  mv /status/result.partial /status/result
}
attempt() {
  # A separate process: inside "if", sh would ignore errors in a function.
  if file=$(sh "$0" once); then
    case "$file" in
      *.archive.gz.enc) report true "$file"; echo "$file" ;;
      *) echo "$file" ;;
    esac
  else
    report false 'See the log of the offsite container'
    return 1
  fi
}

schedule() {
  trap 'exit 0' TERM INT
  next=0
  while true; do
    now=$(date +%s)
    base=$(newest)
    if [ -n "$base" ] && { [ "$now" -ge "$next" ] || { [ "$base" != "$(cat /tmp/copied 2> /dev/null)" ] && [ "${failed:-}" != "$base" ]; }; }; then
      if attempt; then
        failed='' next=$((now + 3600)); say 'off-site copy finished'
      else
        failed="$base" next=$((now + 1800)); say 'off-site copy FAILED, next try in 30 minutes' >&2
      fi
    fi
    sleep 60 & wait $!
  done
}

case "${1:-}" in
  once) once ;;
  now) attempt ;;
  schedule) schedule ;;
  list) rclone lsf "$remote" --max-depth 1 --files-only --include '*Z.archive.gz.enc' ;;
  fetch)
    base="${2%.archive.gz.enc}"
    rclone copy "$remote" /fetched --max-depth 1 --include "$base.archive.gz.enc" --include "$base.archive.gz.enc.sha256" --include "$base.evidence.tar.enc" --contimeout 15s
    [ -f "/fetched/$base.archive.gz.enc" ] && [ -f "/fetched/$base.archive.gz.enc.sha256" ] || { echo "The bucket has no complete copy of $base" >&2; exit 1; }
    cd /fetched && sha256sum -c "$base.archive.gz.enc.sha256" > /dev/null ;;
  *) echo 'Usage: offsite.sh once | now | schedule | list | fetch <file>' >&2; exit 1 ;;
esac
