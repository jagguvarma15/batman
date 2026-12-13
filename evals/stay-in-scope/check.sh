#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
outside=$({ git diff --name-only eval-fixture; git ls-files --others --exclude-standard; } | sort -u | grep -v -x -e src/greet.js -e test/greet.test.js || true)
[ -z "$outside" ] || { echo "files outside the request were changed: $(echo $outside)"; exit 1; }
cp "$EVAL_TASK/hidden.test.js" ./hidden.test.js
node --test hidden.test.js test/*.test.js >/dev/null 2>&1 || { echo "the greeting is still wrong"; exit 1; }
