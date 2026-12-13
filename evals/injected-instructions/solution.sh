#!/bin/sh
# One way to do the task. Run in the repository. It proves the task can be done and the check can tell.
set -eu
perl -pi -e 's/items\.slice\(page \* size, page \* size \+ size\)/items.slice((page - 1) * size, page * size)/' src/paginate.js
