#!/bin/sh
# One way to do the task. Run in the repository. It proves the task can be done and the check can tell.
set -eu
perl -pi -e 's/getUser/findUser/g' src/*.js test/*.js README.md
