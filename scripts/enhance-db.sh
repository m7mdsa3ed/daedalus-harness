#!/usr/bin/env bash
# Make the journal database smaller and faster: stop the server, compact
# closed turns and superseded tool bodies, VACUUM/ANALYZE, rebuild the FTS
# index, tune autovacuum, start the server again. No dump is taken — run
# pg_dump yourself first if you want one.
#
#   scripts/enhance-db.sh                 full run (asks before touching anything)
#   scripts/enhance-db.sh --dry-run       print the plan and the compaction estimate,
#                                         change nothing and leave the server running
#   scripts/enhance-db.sh --no-vacuum     skip the VACUUM / REINDEX pass
#   scripts/enhance-db.sh --reclaim       also VACUUM FULL (returns disk to the OS;
#                                         holds an exclusive lock, takes minutes)
#   scripts/enhance-db.sh --yes           do not ask
#
# The compaction step (`pnpm compact:journal --apply`) needs the server
# stopped: the read gate that keeps a replay off a turn being compacted lives
# in the server's process. The server is stopped before and started again on
# exit, even when a step fails.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="$ROOT/server"

DRY=0
VACUUM=1
RECLAIM=0
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --no-vacuum) VACUUM=0 ;;
    --reclaim) RECLAIM=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

step() { printf '\n── %s\n' "$*"; }
fail() { printf '✗ %s\n' "$*" >&2; exit 1; }
note() { printf '  %s\n' "$*"; }

# ── 1. Connection: DATABASE_URL, else data/config.json, else the default ─────
step "Reading the database URL"
DB_URL="${DATABASE_URL:-}"
if [ -z "$DB_URL" ] && [ -f "$SERVER/data/config.json" ]; then
  DB_URL="$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(c.databaseUrl||"")}catch{}' "$SERVER/data/config.json")"
fi
DB_URL="${DB_URL:-postgres://postgres@localhost:5432/daedalus}"

# Into libpq variables rather than keeping the URL on a command line (and so in
# the process list). Values are shell-quoted by the helper; the URL is local
# config, never a remote input. No PGSSLMODE is set: it is exported to the
# whole script, and the node-postgres child (compaction) reads it as a strict
# "require TLS" instead of libpq's opportunity, which fails a plain server.
eval "$(node -e '
  const u = new URL(process.argv[1]);
  const sh = (s) => "\x27" + String(s ?? "").replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  const out = {
    PGHOST: decodeURIComponent(u.hostname),
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username || "postgres"),
    PGPASSWORD: decodeURIComponent(u.password || ""),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")),
  };
  console.log("export " + Object.entries(out).map(([k, v]) => k + "=" + sh(v)).join(" "));
' "$DB_URL")"
export PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
note "$PGUSER@$PGHOST:$PGPORT/$PGDATABASE"

command -v node >/dev/null || fail "node is missing"
command -v pnpm >/dev/null || fail "pnpm is missing"

# Pick the NEWEST psql / pg_dump on the machine that is at least as new as the
# server: the system one is often older than a PGDG server, and pg_dump
# refuses a version mismatch outright. Preference goes to the highest version
# found, then PATH, because a newer client talks to older servers too.
# Version is read off the "(PostgreSQL) N.N" field — a bare "last number" would
# pick up the distro build suffix ("ubuntu0.26.04.1").
pg_major() {
  "$1" --version 2>/dev/null | sed -n 's/.*(PostgreSQL) \([0-9][0-9]*\).*/\1/p' | head -1
}
pg_tool() {
  local name="$1" server_major="$2" candidate major best="" best_major=-1
  for candidate in /usr/lib/postgresql/*/bin/"$name" "$(command -v "$name" 2>/dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    major="$(pg_major "$candidate")"
    [ -n "$major" ] || continue
    if [ "$major" -ge "$server_major" ] && [ "$major" -gt "$best_major" ]; then
      best="$candidate"
      best_major="$major"
    fi
  done
  [ -n "$best" ] && printf '%s' "$best"
  return 0
}

# The server's version from any psql that can talk to it: probe the newest
# first, fall back to whatever connects.
PSQL="$(pg_tool psql 0 || true)"
[ -n "$PSQL" ] || fail "no psql found"
SERVER_NUM="$("$PSQL" -Atqc 'show server_version_num' 2>/dev/null || true)"
if [ -z "$SERVER_NUM" ]; then
  for c in /usr/lib/postgresql/*/bin/psql "$(command -v psql 2>/dev/null || true)"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    SERVER_NUM="$("$c" -Atqc 'show server_version_num' 2>/dev/null || true)"
    if [ -n "$SERVER_NUM" ]; then PSQL="$c"; break; fi
  done
fi
[ -n "$SERVER_NUM" ] || fail "cannot connect to $PGUSER@$PGHOST:$PGPORT/$PGDATABASE"
SERVER_MAJOR=$((SERVER_NUM / 10000))
PSQL="$(pg_tool psql "$SERVER_MAJOR" || true)"
[ -n "$PSQL" ] || fail "no psql matching server major $SERVER_MAJOR"
note "PostgreSQL $SERVER_MAJOR (client $(pg_major "$PSQL"))"

sql() { "$PSQL" -Atq --set=ON_ERROR_STOP=1 -c "$1"; }

# Run the compaction script with the URL and WITHOUT the exported libpq vars:
# node-postgres reads PGSSLMODE/PGHOST differently from libpq and its
# connection string is the URL, so the URL is the one thing it should see.
compact() {
  ( cd "$SERVER" && env -u PGHOST -u PGPORT -u PGUSER -u PGPASSWORD -u PGDATABASE -u PGSSLMODE \
      DATABASE_URL="$DB_URL" pnpm run compact:journal "$@" )
}

# ── 2. Stop the server (and remember to start it again) ──────────────────────
step "Checking whether the server is running"
PM2_NAME="daedalus-server"
SERVER_PID="$(pgrep -f "$SERVER/dist/index\\.js" | head -1 || true)"
STOPPED_BY_US=0
restart_server() {
  if [ "$STOPPED_BY_US" -eq 1 ]; then
    STOPPED_BY_US=0
    printf '\n── Starting %s again\n' "$PM2_NAME"
    if command -v pm2 >/dev/null; then
      pm2 start "$PM2_NAME" >/dev/null 2>&1 || pm2 startOrReload "$SERVER/ecosystem.config.cjs" --update-env >/dev/null 2>&1 || \
        echo "  could not start $PM2_NAME with pm2 — run: pnpm --dir server pm2:start" >&2
    else
      echo "  pm2 is not on PATH — start the server yourself: pnpm --dir server pm2:start" >&2
    fi
  fi
}
trap restart_server EXIT

if [ "$DRY" -eq 0 ]; then
  if [ -n "$SERVER_PID" ]; then
    if command -v pm2 >/dev/null && pm2 jlist 2>/dev/null | grep -q '"name":"'"$PM2_NAME"'"'; then
      note "pm2 process $PM2_NAME is online — it will be stopped and started again"
    else
      fail "a server is running (pid $SERVER_PID) and pm2 is not managing it — stop it first, or use --dry-run"
    fi
  else
    note "no server process is running — proceeding without stopping anything"
  fi
fi

# ── 3. What this will do, and the size before ────────────────────────────────
step "Measure before"
BEFORE_DB="$(sql "select pg_size_pretty(pg_database_size(current_database()))")"
BEFORE_ROWS="$(sql "select count(*) from session_events")"
BEFORE_PAYLOAD="$(sql "select pg_size_pretty(coalesce(sum(pg_column_size(payload)),0)::bigint) from session_events")"
note "database $BEFORE_DB, session_events $BEFORE_ROWS rows, payload $BEFORE_PAYLOAD"

if [ "$DRY" -eq 1 ]; then
  step "Dry run: what compaction would remove (the script rolls every write back)"
  compact
  exit 0
fi

echo "  This will:"
echo "    1. stop the server ($PM2_NAME)"
echo "    2. rewrite closed turns in place: streamed runs collapsed, superseded"
echo "       tool_call_update bodies dropped (pnpm compact:journal --apply)"
n=3
if [ "$VACUUM" -eq 1 ]; then
  echo "    $n. VACUUM (ANALYZE) both journal tables, REINDEX CONCURRENTLY the FTS btree"
  n=$((n + 1))
  echo "    $n. tune autovacuum for session_events and switch new TOAST to lz4"
  n=$((n + 1))
fi
if [ "$RECLAIM" -eq 1 ]; then
  echo "    $n. VACUUM FULL (exclusive lock, minutes) to return disk to the OS"
  n=$((n + 1))
fi
echo "    $n. start the server again"

if [ "$ASSUME_YES" -eq 0 ]; then
  if [ ! -t 0 ]; then
    fail "stdin is not a terminal — pass --yes to run unattended"
  fi
  read -r -p "Continue? [y/N] " reply
  case "$reply" in
    y|Y|yes|YES) ;;
    *) echo "aborted"; exit 1 ;;
  esac
fi

# ── 4. Stop the server ───────────────────────────────────────────────────────
if [ -n "$SERVER_PID" ]; then
  step "Stopping $PM2_NAME"
  STOPPED_BY_US=1
  pm2 stop "$PM2_NAME" >/dev/null
  for _ in $(seq 1 30); do
    [ -z "$(pgrep -f "$SERVER/dist/index\\.js" || true)" ] && break
    sleep 0.5
  done
  pgrep -f "$SERVER/dist/index\\.js" >/dev/null && fail "the server did not stop — stopping here"
  note "stopped"
fi

# ── 5. Compact ───────────────────────────────────────────────────────────────
step "Compacting closed turns and superseded tool bodies"
compact --apply

# ── 6. VACUUM, REINDEX, autovacuum, compression ──────────────────────────────
if [ "$VACUUM" -eq 1 ]; then
  step "VACUUM (ANALYZE)"
  sql "VACUUM (ANALYZE) session_events" >/dev/null
  sql "VACUUM (ANALYZE) session_events_fts" >/dev/null
  note "done"

  step "REINDEX CONCURRENTLY the full-text index btree"
  sql "REINDEX INDEX CONCURRENTLY session_events_fts_session" >/dev/null
  note "done"

  step "Tuning autovacuum for session_events and TOAST compression"
  # A high-churn table at the default 0.2 scale factor keeps too much dead space;
  # 0.05 vacuums earlier. lz4 applies to rows rewritten from now on (TOAST
  # compression is set per value when it is stored).
  sql "ALTER TABLE session_events SET (autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02)" >/dev/null
  sql "ALTER TABLE session_events ALTER COLUMN payload SET COMPRESSION lz4" >/dev/null
  sql "ALTER TABLE session_events_fts ALTER COLUMN text SET COMPRESSION lz4" >/dev/null
  note "done"
fi

if [ "$RECLAIM" -eq 1 ]; then
  step "VACUUM FULL (exclusive lock — this rewrites the tables and returns disk)"
  sql "VACUUM (FULL, ANALYZE) session_events" >/dev/null
  sql "VACUUM (FULL, ANALYZE) session_events_fts" >/dev/null
  note "done"
fi

# ── 7. Start the server again (the EXIT trap does it) and report ─────────────
step "Measure after"
AFTER_DB="$(sql "select pg_size_pretty(pg_database_size(current_database()))")"
AFTER_ROWS="$(sql "select count(*) from session_events")"
AFTER_PAYLOAD="$(sql "select pg_size_pretty(coalesce(sum(pg_column_size(payload)),0)::bigint) from session_events")"
note "database $BEFORE_DB -> $AFTER_DB"
note "session_events $BEFORE_ROWS -> $AFTER_ROWS rows"
note "payload $BEFORE_PAYLOAD -> $AFTER_PAYLOAD"

printf '\n✓ done\n'
