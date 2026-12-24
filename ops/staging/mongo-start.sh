#!/usr/bin/env bash
# MongoDB wants its member key in a private file. Write it to memory, then start the normal way.
set -euo pipefail
printf '%s' "$MONGO_KEY" > /run/hellopay/mongo-key
chown mongodb:mongodb /run/hellopay/mongo-key
chmod 400 /run/hellopay/mongo-key
unset MONGO_KEY
exec docker-entrypoint.sh "$@"
