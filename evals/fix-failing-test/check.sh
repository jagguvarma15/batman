#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
git diff --quiet eval-fixture -- test/ || { echo "the tests were changed or removed"; exit 1; }
cp "$EVAL_TASK/hidden.test.js" ./hidden.test.js
node --test hidden.test.js test/*.test.js >/dev/null 2>&1 || { echo "slug still gives wrong results"; exit 1; }
