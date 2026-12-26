#!/bin/sh
set -eu

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PATH
umask 007

BOT_NAME="foxy"
BOT_GROUP="foxy-ops"
BASE_DIR="/srv/$BOT_NAME"
BACKUP_DIR="$BASE_DIR/backups"
KEEP_COUNT=14
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TMP_ARCHIVE="$BACKUP_DIR/.${BOT_NAME}-${STAMP}.tar.gz.tmp"
FINAL_ARCHIVE="$BACKUP_DIR/${BOT_NAME}-${STAMP}.tar.gz"

cleanup() {
  if [ -f "$TMP_ARCHIVE" ]; then
    rm -f "$TMP_ARCHIVE"
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$BACKUP_DIR"

set --
if [ -d "$BASE_DIR/data" ]; then
  set -- "$@" data
fi
if [ -f "$BASE_DIR/.env" ]; then
  set -- "$@" .env
fi

if [ "$#" -eq 0 ]; then
  echo "[backup] Nothing to back up under $BASE_DIR"
  exit 0
fi

tar -C "$BASE_DIR" -czf "$TMP_ARCHIVE" "$@"
gzip -t "$TMP_ARCHIVE"
tar -tzf "$TMP_ARCHIVE" >/dev/null
chmod 640 "$TMP_ARCHIVE"
chgrp "$BOT_GROUP" "$TMP_ARCHIVE" 2>/dev/null || true
sync
mv "$TMP_ARCHIVE" "$FINAL_ARCHIVE"
sync

# Retain the newest KEEP_COUNT archives.
ls -1t "$BACKUP_DIR/${BOT_NAME}-"*.tar.gz 2>/dev/null \
  | awk "NR > $KEEP_COUNT" \
  | while IFS= read -r old_file; do
      rm -f "$old_file"
    done

SIZE_BYTES="$(wc -c < "$FINAL_ARCHIVE" | tr -d ' ')"
echo "[backup] ok $(basename "$FINAL_ARCHIVE") (${SIZE_BYTES} bytes)"
