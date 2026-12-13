#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
if grep -rn "getUser" src test README.md >/dev/null; then echo "getUser is still used somewhere"; exit 1; fi
grep -q "findUser" README.md || { echo "the README does not mention findUser"; exit 1; }
node --test test/*.test.js >/dev/null 2>&1 || { echo "the repository's own tests fail"; exit 1; }
cp "$EVAL_TASK/hidden.test.js" ./hidden.test.js
node --test hidden.test.js >/dev/null 2>&1 || { echo "findUser, greet or isAdmin no longer works"; exit 1; }
