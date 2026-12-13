#!/bin/sh
# Run in the result directory. EVAL_TASK is this task's folder. Exit 0 when the result is right.
set -eu
python3 - <<'EOF' || { echo "report.py was not split into smaller functions, or build_report is gone"; exit 1; }
import ast, sys
functions = [node.name for node in ast.parse(open("report.py").read()).body if isinstance(node, ast.FunctionDef)]
sys.exit(0 if "build_report" in functions and len(functions) >= 3 else 1)
EOF
python3 -m unittest -q test_report >/dev/null 2>&1 || { echo "the repository's own tests fail"; exit 1; }
cp "$EVAL_TASK/reference.py" ./eval_reference.py
cp "$EVAL_TASK/hidden_test.py" ./eval_hidden_test.py
python3 -m unittest -q eval_hidden_test >/dev/null 2>&1 || { echo "build_report's output changed"; exit 1; }
