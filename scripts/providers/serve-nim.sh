#!/bin/sh
# Run an NVIDIA NIM container on this machine's GPUs. Runs in the foreground.
#   NIM_IMAGE     the NIM image, such as nvcr.io/nim/<publisher>/<model>:<tag> (required)
#   NGC_API_KEY   your NGC key, which the container uses to fetch the model (required)
#   STOXASTIC_MODEL  the model name the NIM serves, for the config lines printed below (required)
#   NIM_PORT      the port to listen on (default 8000)
#   NIM_CACHE     where model files are kept between runs (default ~/.cache/nim)
set -eu
. "$(dirname "$0")/_common.sh"

need docker "Install Docker and the NVIDIA Container Toolkit."
[ -n "${NIM_IMAGE:-}" ] || die "Set NIM_IMAGE to the NIM image to run. Find one at https://build.nvidia.com"
[ -n "${NGC_API_KEY:-}" ] || die "Set NGC_API_KEY to your NGC key."
[ -n "${STOXASTIC_MODEL:-}" ] || die "Set STOXASTIC_MODEL to the model name the NIM serves."
port=${NIM_PORT:-8000}
cache=${NIM_CACHE:-$HOME/.cache/nim}
mkdir -p "$cache"

# The key reaches the registry on standard input and the container by name, never on a command line.
printf '%s' "$NGC_API_KEY" | docker login nvcr.io --username '$oauthtoken' --password-stdin
use_with nim "$STOXASTIC_MODEL" "http://localhost:$port"
echo
exec docker run --rm --gpus all --shm-size=16g -e NGC_API_KEY -v "$cache:/opt/nim/.cache" -p "$port:8000" "$NIM_IMAGE"
