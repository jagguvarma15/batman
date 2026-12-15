#!/bin/sh
# Make sure Ollama is running and has the model.
#   STOXASTIC_MODEL     the model to pull and serve, such as qwen3-coder (required)
#   OLLAMA_BASE_URL  where Ollama listens (default http://localhost:11434)
#   OLLAMA_CONTEXT_LENGTH  the context window in tokens (default 65536 when this
#                    script starts Ollama). The worker's instructions alone need
#                    far more than Ollama's small default, which silently cuts
#                    them off.
set -eu
. "$(dirname "$0")/_common.sh"

need ollama "Install it from https://ollama.com/download"
[ -n "${STOXASTIC_MODEL:-}" ] || die "Set STOXASTIC_MODEL to the model to serve, for example: STOXASTIC_MODEL=qwen3-coder sh $0"
url=${OLLAMA_BASE_URL:-http://localhost:11434}

if ! curl -fsS -m 3 "$url/api/version" >/dev/null 2>&1; then
  echo "Starting Ollama in the background; its log is ollama.log"
  OLLAMA_CONTEXT_LENGTH=${OLLAMA_CONTEXT_LENGTH:-65536} nohup ollama serve >ollama.log 2>&1 &
  started=yes
  tries=0
  until curl -fsS -m 3 "$url/api/version" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || die "Ollama did not start. See ollama.log"
    sleep 1
  done
fi

# The Anthropic Messages API arrived in Ollama 0.14.
version=$(ollama --version | sed -n 's/.*version is \([0-9][0-9.]*\).*/\1/p')
major=${version%%.*}
rest=${version#*.}
minor=${rest%%.*}
if [ "${major:-0}" -eq 0 ] && [ "${minor:-0}" -lt 14 ]; then
  die "Ollama $version is too old; stoXastic needs 0.14 or later."
fi

ollama pull "$STOXASTIC_MODEL"
use_with ollama "$STOXASTIC_MODEL" "$url"

if [ -z "${started:-}" ]; then
  cat <<TEXT

Ollama was already running, so this script could not set its context window.
The worker needs a large one (32768 tokens at the least; 65536 is better).
Set it in the Ollama app's settings, or restart the server with:

  OLLAMA_CONTEXT_LENGTH=65536 ollama serve
TEXT
fi
