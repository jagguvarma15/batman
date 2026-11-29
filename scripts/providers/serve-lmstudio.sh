#!/bin/sh
# Start LM Studio's local server and load the model.
#   BATMAN_MODEL   the model to load, as LM Studio names it (required)
#   LMSTUDIO_PORT  the port to listen on (default 1234)
set -eu
. "$(dirname "$0")/_common.sh"

need lms "Install LM Studio from https://lmstudio.ai, open it once, then run: lms bootstrap"
[ -n "${BATMAN_MODEL:-}" ] || die "Set BATMAN_MODEL to the model to load. List what you have with: lms ls"
port=${LMSTUDIO_PORT:-1234}

lms server start --port "$port"
lms load "$BATMAN_MODEL"
use_with lmstudio "$BATMAN_MODEL" "http://localhost:$port"
