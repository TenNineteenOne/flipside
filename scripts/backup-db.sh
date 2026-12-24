#!/usr/bin/env bash
# Dumps the database to BACKUP_DIR and deletes this script's own dumps older than KEEP_DAYS, always keeping the newest 7.
# Usage: backup-db.sh ENV_FILE
# ENV_FILE (yours, mode 600) holds KEY=value lines, taken literally (no quotes): PGHOST PGPORT PGUSER PGPASSWORD
# PGDATABASE PGSSLMODE BACKUP_DIR, and optionally KEEP_DAYS (30) and PG_BIN (where pg_dump and pg_restore are).
# pg_dump's major version must be at least the server's.
set -euo pipefail
umask 077
die() { echo "backup-db: $*" >&2; exit 1; }

env_file=${1:-}
[ $# = 1 ] && [ -f "$env_file" ] || die "usage: backup-db.sh ENV_FILE"
[ -O "$env_file" ] && [ "$(stat -L -c %a "$env_file")" = 600 ] || die "the env file must be yours, with mode 600"

# Read, not sourced: a shell error would print the line, password and all.
n=0
while IFS= read -r line || [ -n "$line" ]; do
  n=$((n + 1))
  case $line in
    '' | '#'*) ;;
    PGHOST=* | PGPORT=* | PGUSER=* | PGPASSWORD=* | PGDATABASE=* | PGSSLMODE=* | BACKUP_DIR=* | KEEP_DAYS=* | PG_BIN=*) export "${line?}" ;;
    *) die "env file line $n is not a known KEY=value" ;;
  esac
done < "$env_file"

for v in PGHOST PGUSER PGPASSWORD PGDATABASE BACKUP_DIR; do
  [ -n "${!v:-}" ] || die "$v is missing from the env file"
done
keep=${KEEP_DAYS:-30}
[[ $keep =~ ^[1-9][0-9]{0,3}$ ]] || die "KEEP_DAYS must be a number of days from 1"
# Never created here: a missing folder usually means the NAS is not mounted.
[ -d "$BACKUP_DIR" ] || die "BACKUP_DIR does not exist"
bin=${PG_BIN:+$PG_BIN/}

name=flipside-$(date -u +%Y-%m-%dT%H%M%SZ).dump
tmp=$BACKUP_DIR/.$name.partial
trap 'rm -f -- "$tmp"' EXIT

"${bin}pg_dump" --format=custom --no-password --schema=public --schema=backup --file="$tmp" || die "pg_dump failed; older dumps kept"
[ -s "$tmp" ] || die "the dump is empty; older dumps kept"
"${bin}pg_restore" --list "$tmp" >/dev/null || die "the dump is not readable; older dumps kept"
# --list reads only the table of contents. This reads the data too, so a cut-off file or an emptied users table fails.
"${bin}pg_restore" --file=- "$tmp" | awk '/^COPY public\.users /{getline; found = $0 != "\\."} END{exit !found}' ||
  die "the dump is damaged or has no users rows; older dumps kept"
mv -- "$tmp" "$BACKUP_DIR/$name"

# Age comes from the name, not the file time, and only names of this exact shape are touched.
cutoff=flipside-$(date -u -d "$keep days ago" +%Y-%m-%dT%H%M%SZ).dump
files=("$BACKUP_DIR"/flipside-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.dump)
removed=0
# Sorted by name, so oldest first; the last 7 stay however old they are (a long gap must not empty the folder).
for ((i = 0; i < ${#files[@]} - 7; i++)); do
  if [[ ${files[i]##*/} < $cutoff ]]; then
    rm -- "${files[i]}"
    removed=$((removed + 1))
  fi
done
# What a killed run left behind. A day old, so a run still writing keeps its file.
find "$BACKUP_DIR" -maxdepth 1 -type f -name '.flipside-????-??-??T??????Z.dump.partial' -mmin +1440 -delete
echo "backup-db: wrote $name ($(stat -c %s "$BACKUP_DIR/$name") bytes), removed $removed old"
