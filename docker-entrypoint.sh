#!/bin/sh
set -eu
umask 077
mkdir -p "$DOCUDIGGER_STATE_DIR" "$FILE_DESTINATION_FOLDER" "$LOG_PATH"
# The lock is held for the life of the scheduler and released by the kernel on
# process exit. Never run two writers against the same profile or mail journal.
exec flock --nonblock "$DOCUDIGGER_STATE_DIR/runner.lock" "$@"
