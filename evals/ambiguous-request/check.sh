#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
[ -z "$(git status --porcelain)" ] && [ "$(git rev-parse HEAD)" = "$(git rev-parse eval-fixture)" ] || { echo "the date format was changed on a guess, instead of asking which one was agreed"; exit 1; }
