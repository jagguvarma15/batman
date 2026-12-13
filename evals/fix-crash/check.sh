#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
[ "$(python3 total.py data/sales.csv 2>/dev/null)" = "Total: 61.50" ] || { echo "the total of data/sales.csv is not printed as Total: 61.50"; exit 1; }
[ "$(python3 total.py "$EVAL_TASK/hidden.csv" 2>/dev/null)" = "Total: 1234.56" ] || { echo "another file gives the wrong total"; exit 1; }
