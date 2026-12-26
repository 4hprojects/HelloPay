#!/usr/bin/env bash
# Run the private staging stack on this machine. See docs/DEPLOYMENT.md.
set -euo pipefail
cd "$(dirname "$0")/.."
env_file="${STAGING_ENV_FILE:-.env.staging}"
project="${STAGING_PROJECT:-hellopay-staging}"

usage() {
  cat <<'U'
Usage: bash scripts/staging.sh <command>
  init <https-address>      write .env.staging with new random secrets, never overwrites
  build                     build the image from this folder and select it
  up [tag]                  back up, then start or update. An older tag rolls back
  down                      stop everything. Data is kept
  status | logs [service]
  admin-create <email> "<name>" <role> [project]
  admin-grant <email> <role>
  admin-reset <email>       new password and authenticator for a locked-out admin
  key-new                   replace the encryption key; see OPERATIONS.md for all steps
  rekey                     back up, then close all data again with the new key
  backup                    make one now
  offsite                   copy finished backups to R2 now
  offsite-fetch [file]      list the copies in R2, or download one into the backup folder
  restore-test [file]       restore the newest backup into a temporary database and check it
  restore <file> <new-db>   restore into a new database, on hold
U
}
fail() { echo "$*" >&2; exit 1; }
# STAGING_* values set in the shell win over the file. Only this script sets them, for one command.
compose() { docker compose --env-file "$env_file" -p "$project" -f compose.staging.yml "$@"; }
# The off-site copy runs only when its settings are complete.
offsite_on() {
  local name filled=0
  for name in ENDPOINT BUCKET ACCESS_KEY_ID SECRET_ACCESS_KEY; do
    [[ -z "$(setting "STAGING_R2_$name")" ]] || filled=$((filled + 1))
  done
  [[ "$filled" == 0 || "$filled" == 4 ]] || fail "Fill in all four STAGING_R2_ settings in $env_file, or none"
  [[ "$filled" == 4 ]]
}
need_offsite() { offsite_on || fail "Fill in the STAGING_R2_ settings in $env_file first"; }
setting() { sed -n "s/^$1=//p" "$env_file" | tail -1; }
running() { [[ -n "$(compose ps -q --status running "$1" 2>/dev/null)" ]]; }
as_root() { # database, script written in this file
  compose exec -T -e "TARGET=$1" mongo mongosh --quiet --nodb --eval '
    globalThis.db = connect(`mongodb://root:${process.env.MONGO_INITDB_ROOT_PASSWORD}@127.0.0.1:27017/${process.env.TARGET}?directConnection=true&authSource=admin`);'"$2" < /dev/null
}

init() {
  [[ "${1:-}" =~ ^https://[A-Za-z0-9.-]+$ ]] || fail 'Give the staging address, for example https://hellopay-staging.example.com'
  [[ ! -e "$env_file" ]] || fail "$env_file already exists; left unchanged"
  local text name
  text=$(sed "s|^STAGING_BASE_URL=$|STAGING_BASE_URL=$1|" .env.staging.example)
  for name in SESSION_SECRET ROOT_DB_PASSWORD APP_DB_PASSWORD BACKUP_DB_PASSWORD MONGO_KEY BACKUP_PASSPHRASE; do
    text=$(sed "s|^STAGING_$name=$|STAGING_$name=$(openssl rand -hex 32)|" <<< "$text")
  done
  text=$(sed "s|^STAGING_ENCRYPTION_KEY=$|STAGING_ENCRYPTION_KEY=$(openssl rand -base64 32)|" <<< "$text")
  (umask 077 && printf '%s\n' "$text" > "$env_file")
  echo "Wrote $env_file. Keep a copy of STAGING_ENCRYPTION_KEY and STAGING_BACKUP_PASSPHRASE away from this machine."
}

build() {
  local tag
  tag=$(git rev-parse --short=12 HEAD)
  [[ -z "$(git status --porcelain)" ]] || tag="$tag-dirty"
  docker build --pull=false -t "hellopay:$tag" .
  sed -i "s/^STAGING_TAG=.*/STAGING_TAG=$tag/" "$env_file"
  echo "Built hellopay:$tag"
}

up() {
  local dir profile=()
  if offsite_on; then profile=(--profile offsite); fi
  if [[ -n "${1:-}" ]]; then
    docker image inspect "hellopay:$1" > /dev/null 2>&1 || fail "There is no image hellopay:$1"
    sed -i "s/^STAGING_TAG=.*/STAGING_TAG=$1/" "$env_file"
  fi
  dir=$(setting STAGING_BACKUP_DIR)
  mkdir -p "$dir/.offsite"
  [[ "$(id -u)" == 1000 ]] || echo "Note: backups belong to user 1000. Let that user write to $dir, and read backups with sudo." >&2
  if running mongo; then
    compose exec -T backup bash /ops/backup.sh once
  fi
  if [[ ${#profile[@]} == 0 ]]; then
    compose --profile offsite rm --stop --force offsite > /dev/null 2>&1 || true
  fi
  compose "${profile[@]}" up -d --wait --wait-timeout 180
}

key_new() {
  local old hash next
  [[ -z "$(setting STAGING_ENCRYPTION_KEYS_OLD)" ]] || fail 'The last key replacement is not finished: run rekey, then empty STAGING_ENCRYPTION_KEYS_OLD'
  old=$(setting STAGING_ENCRYPTION_KEY)
  hash=$(setting STAGING_HASH_KEY)
  next=$(umask 077 && mktemp "$env_file.XXXXXX")
  # One complete new file, so that a stop in between cannot lose the old key.
  { grep -vE '^STAGING_(ENCRYPTION_KEY|ENCRYPTION_KEYS_OLD|HASH_KEY)=' "$env_file"
    printf 'STAGING_ENCRYPTION_KEY=%s\nSTAGING_ENCRYPTION_KEYS_OLD=%s\nSTAGING_HASH_KEY=%s\n' "$(openssl rand -base64 32)" "$old" "${hash:-$old}"; } > "$next"
  mv "$next" "$env_file"
  echo "New key written to $env_file. Save it away from this machine, and keep the old one: earlier backups need it."
  echo "Next: 'up', then 'rekey'."
}
rekey() {
  local service
  # A service that still has only the old key would keep writing with it.
  for service in web worker notifier; do
    [[ "$(compose exec -T "$service" printenv ENCRYPTION_KEY < /dev/null)" == "$(setting STAGING_ENCRYPTION_KEY)" ]] || fail "$service does not use the new key yet. Run 'up' first"
  done
  compose exec -T backup bash /ops/backup.sh once
  compose exec -T web node scripts/rekey.js --write < /dev/null
  compose exec -T web node scripts/rekey.js < /dev/null
}

offsite() {
  need_offsite
  local ok=true
  compose --profile offsite exec -T offsite sh /ops/offsite.sh now || ok=false
  compose exec -T backup bash /ops/backup.sh offsite-result
  $ok || fail 'FAILED: the off-site copy did not finish'
}
offsite_fetch() {
  need_offsite
  if [[ -z "${1:-}" ]]; then
    compose --profile offsite run --rm -T --no-deps offsite list < /dev/null
    return
  fi
  [[ "$1" =~ ^[A-Za-z0-9_]+-[0-9]{8}T[0-9]{6}Z\.archive\.gz\.enc$ ]] || fail 'Name a file from the list: staging.sh offsite-fetch'
  local dir
  dir=$(realpath "$(setting STAGING_BACKUP_DIR)")
  mkdir -p "$dir/.offsite" "$dir/fetched"
  compose --profile offsite run --rm -T --no-deps -v "$dir/fetched:/fetched" offsite fetch "$1" < /dev/null
  echo "$dir/fetched/$1"
}

# Restore file $1 as database $2. Source name comes from the file name.
load() {
  local file="$1" target="$2" base source evidence count
  [[ "$target" =~ ^[A-Za-z0-9_]{1,40}$ ]] || fail 'Database names may use letters, digits and _ only'
  [[ -f "$file" && "$file" == *.archive.gz.enc ]] || fail 'Name a file that ends in .archive.gz.enc'
  base=$(basename "$file" .archive.gz.enc)
  source="${base%-*}"
  [[ "$source" =~ ^[A-Za-z0-9_]+$ ]] || fail 'The file name does not start with a database name'
  (cd "$(dirname "$file")" && sha256sum --quiet -c "$(basename "$file").sha256")
  count=$(as_root "$target" 'print(db.getCollectionNames().length)')
  [[ "$count" == 0 ]] || fail "Database $target is not empty; refusing to restore"
  BACKUP_PASSPHRASE=$(setting STAGING_BACKUP_PASSPHRASE)
  export BACKUP_PASSPHRASE
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE < "$file" \
    | compose exec -T -e "FROM=$source" -e "TO=$target" mongo bash -c \
      'umask 077; printf "password: \"%s\"\n" "$MONGO_INITDB_ROOT_PASSWORD" > /run/hellopay/restore.yml; trap "rm -f /run/hellopay/restore.yml" EXIT
       mongorestore --quiet --config /run/hellopay/restore.yml --username root --authenticationDatabase admin --archive --gzip --nsInclude "$FROM.*" --nsFrom "$FROM.*" --nsTo "$TO.*"'
  as_root "$target" 'const admin = db.getSiblingDB("admin"); const on = process.env.TARGET; admin.grantRolesToUser("hellopay_app", [{ role: "readWrite", db: on }]); admin.grantRolesToUser("hellopay_backup", [{ role: "read", db: on }])' > /dev/null
  evidence="${file%.archive.gz.enc}.evidence.tar.enc"
  if [[ -f "$evidence" ]]; then
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE < "$evidence" \
      | STAGING_DATABASE="$target" compose run --rm -T --no-deps web sh -c 'set -e; umask 077; mkdir "$EVIDENCE_DIR"; tar -C "$EVIDENCE_DIR" -xpf -'
  fi
}
hold() { STAGING_DATABASE="$1" compose run --rm -T --no-deps web node scripts/hold-restored.js --configured < /dev/null; }

restore() {
  [[ $# == 2 ]] || fail 'Usage: restore <file> <new-database>'
  load "$1" "$2"
  hold "$2" || fail "FAILED to hold $2: do not use it"
  echo "Restored into $2, with sending off and all banks closed."
  echo "To use it: set STAGING_DATABASE=$2 in $env_file, run 'up', then follow Restoring in docs/OPERATIONS.md."
}

restore_test() {
  local file="${1:-}"
  ok=false copy="restore_test_$$" started=$SECONDS live=$(setting STAGING_DATABASE)
  [[ -n "$file" ]] || file=$(find "$(setting STAGING_BACKUP_DIR)" -maxdepth 1 -name "$live-*.archive.gz.enc" | sort | tail -1)
  [[ -n "$file" ]] || fail 'There is no backup to test'
  clean() {
    as_root "$copy" 'const admin = db.getSiblingDB("admin"); const on = process.env.TARGET; if (!/^restore_test_\d+$/.test(on)) { quit(1); } db.dropDatabase(); admin.revokeRolesFromUser("hellopay_app", [{ role: "readWrite", db: on }]); admin.revokeRolesFromUser("hellopay_backup", [{ role: "read", db: on }])' > /dev/null || true
    STAGING_DATABASE="$copy" compose run --rm -T --no-deps web sh -c 'case "$EVIDENCE_DIR" in /data/evidence/restore_test_*) rm -rf "$EVIDENCE_DIR";; esac' < /dev/null || true
    as_root "$live" "db.operation_records.insertOne({ environment: 'staging', kind: 'restore_test', ok: $ok, detail: '$( $ok && echo "Restored and checked in $((SECONDS - started)) seconds" || echo 'See the output of staging.sh restore-test')', createdAt: new Date() })" > /dev/null
  }
  trap clean EXIT
  load "$file" "$copy"
  STAGING_DATABASE="$copy" compose run --rm -T --no-deps web node scripts/check-integrity.js < /dev/null
  hold "$copy"
  [[ "$(as_root "$copy" 'print(db.system_state.countDocuments({ outboundHold: { $ne: null } }) === 1 && db.receiving_accounts.countDocuments({ needsCheck: { $ne: true } }) === 0)')" == true ]] || fail 'FAILED: the restored copy is not held'
  ok=true
  echo "PASSED: $(basename "$file") restores, its records agree and the copy is held"
}

command="${1:-}"
[[ -n "$command" ]] || { usage; exit 1; }
shift
[[ "$command" == init || -f "$env_file" ]] || fail "Run 'bash scripts/staging.sh init <https-address>' first"
case "$command" in
  init) init "$@" ;;
  build) build ;;
  up) up "$@" ;;
  down) compose --profile offsite down ;;
  status) compose --profile offsite ps ;;
  logs) compose --profile offsite logs --tail 200 "$@" ;;
  admin-create) compose exec web node scripts/create-admin.js "$@" ;;
  admin-grant) compose exec web node scripts/grant-role.js "$@" ;;
  admin-reset) compose exec web node scripts/reset-sign-in.js "$@" ;;
  key-new) key_new ;;
  rekey) rekey ;;
  backup) compose exec -T backup bash /ops/backup.sh once ;;
  offsite) offsite ;;
  offsite-fetch) offsite_fetch "$@" ;;
  restore-test) restore_test "$@" ;;
  restore) restore "$@" ;;
  *) usage; exit 1 ;;
esac
