#!/bin/sh
# The server image's entrypoint.
#
#   serve   (default) start the server
#   push    apply schema.ts to an existing database (drizzle-kit push, no backup:
#           pg_dump first). A fresh database needs nothing — the server creates
#           the schema itself on first boot.
#   token   print the access token (written to /data/config.json on first boot)
#   *       run anything else as given
set -eu
cd /app/server

case "${1:-serve}" in
  serve) exec node dist/index.js ;;
  push) exec ./node_modules/.bin/drizzle-kit push ;;
  token)
    if [ ! -f "$DAEDALUS_DATA_DIR/config.json" ]; then
      echo "no $DAEDALUS_DATA_DIR/config.json yet - start the server once first" >&2
      exit 1
    fi
    exec node -p "require(process.env.DAEDALUS_DATA_DIR + '/config.json').token"
    ;;
  *) exec "$@" ;;
esac
