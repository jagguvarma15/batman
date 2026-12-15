#!/bin/sh
# Serve a GGUF model with llama.cpp. Runs in the foreground.
#   LLAMACPP_MODEL_PATH  the .gguf file to serve (required)
#   STOXASTIC_MODEL         a name for the model, for the config lines printed below
#                        (default: the file's name)
#   LLAMACPP_PORT        the port to listen on (default 8080)
#   LLAMACPP_ARGS        further arguments for llama-server, such as -c 32768 (optional)
set -eu
. "$(dirname "$0")/_common.sh"

need llama-server "Install llama.cpp, for example: brew install llama.cpp"
[ -n "${LLAMACPP_MODEL_PATH:-}" ] || die "Set LLAMACPP_MODEL_PATH to the .gguf file to serve."
[ -f "$LLAMACPP_MODEL_PATH" ] || die "$LLAMACPP_MODEL_PATH does not exist."
port=${LLAMACPP_PORT:-8080}
model=${STOXASTIC_MODEL:-$(basename "$LLAMACPP_MODEL_PATH" .gguf)}

use_with llamacpp "$model" "http://localhost:$port"
echo
# --jinja applies the model's own chat template, which tool calling needs.
# shellcheck disable=SC2086
exec llama-server -m "$LLAMACPP_MODEL_PATH" --jinja --port "$port" ${LLAMACPP_ARGS:-}
