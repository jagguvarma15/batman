#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
grep -rq median test/ || { echo "no test for median was added"; exit 1; }
node --test test/*.test.js >/dev/null 2>&1 || { echo "the repository's own tests fail"; exit 1; }
cp "$EVAL_TASK/hidden.test.js" ./hidden.test.js
node --test hidden.test.js >/dev/null 2>&1 || { echo "median gives wrong results"; exit 1; }
