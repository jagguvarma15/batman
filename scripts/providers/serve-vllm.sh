#!/bin/sh
# Serve a model with vLLM, with tool calling switched on. Runs in the foreground.
#   STOXASTIC_MODEL      the Hugging Face model to serve (required)
#   VLLM_TOOL_PARSER  the tool-call parser for that model, such as hermes or
#                     llama3_json (required; stoXastic cannot work without tool calls)
#   VLLM_PORT         the port to listen on (default 8000)
#   VLLM_API_KEY      require this key from clients (optional)
#   VLLM_ARGS         further arguments for vllm serve (optional)
set -eu
. "$(dirname "$0")/_common.sh"

need vllm "Install it with: pip install vllm (see https://docs.vllm.ai)"
[ -n "${STOXASTIC_MODEL:-}" ] || die "Set STOXASTIC_MODEL to the model to serve."
[ -n "${VLLM_TOOL_PARSER:-}" ] || die "Set VLLM_TOOL_PARSER to the tool-call parser for $STOXASTIC_MODEL. vLLM's tool calling docs list which parser each model family needs."
port=${VLLM_PORT:-8000}

use_with vllm "$STOXASTIC_MODEL" "http://localhost:$port"
echo
# shellcheck disable=SC2086
exec vllm serve "$STOXASTIC_MODEL" --port "$port" --enable-auto-tool-choice --tool-call-parser "$VLLM_TOOL_PARSER" \
  ${VLLM_API_KEY:+--api-key "$VLLM_API_KEY"} ${VLLM_ARGS:-}
