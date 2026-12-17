#!/bin/sh
# Pack stoXastic, install the package somewhere else, and check that what was
# installed works. Catches a file left out of the package, which no test run
# from the clone can see. Needs no model and no login.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
panel=
cleanup() {
  [ -z "$panel" ] || kill "$panel" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

mkdir "$work/pack" "$work/app"
(cd "$root" && npm pack --silent --pack-destination "$work/pack" >/dev/null)
cd "$work/app"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "$work"/pack/stoxastic-*.tgz
installed=$work/app/node_modules/stoxastic
stoxastic=$work/app/node_modules/.bin/stoxastic

[ ! -e "$installed/src" ] || fail "the package holds the source, so it would try to run it"
[ ! -e "$installed/panel/src" ] || fail "the package holds the panel's source, which nothing in it can build"
[ ! -e "$work/app/node_modules/react" ] || fail "the panel's libraries are installed, though they are built into it"
[ "$("$stoxastic" --version)" = "$(node -p "require('$root/package.json').version")" ] || fail "--version"
"$stoxastic" providers | grep -q ollama || fail "the provider definitions are missing"
"$stoxastic" status | grep -q "Nothing needs you" || fail "status"
# Naming no such task lists the ones there are, before any model is asked.
("$stoxastic" eval --task no-such-task 2>&1 || true) | grep -q fix-crash || fail "the eval tasks are missing"
[ -f "$installed/evals/fix-crash/repo/total.py" ] || fail "the eval repositories are missing"
[ -f "$installed/scripts/providers/serve-ollama.sh" ] || fail "the provider scripts are missing"
for prompt in "$root"/prompts/*.md; do
  [ -f "$installed/prompts/$(basename "$prompt")" ] || fail "prompts/$(basename "$prompt") is missing"
done
# Building the executor reads the worker's prompts from where the installed code looks for them.
node -e "import('$installed/dist/executor/claude.js').then((m) => new m.ClaudeExecutor({ routes: [], secrets: [], allowedTools: [], disallowedTools: [], cooldownSeconds: 1 }))" || fail "the executor does not load"

"$stoxastic" panel >panel.log &
panel=$!
tries=0
until grep -q '^The panel is at' panel.log; do
  tries=$((tries + 1))
  [ "$tries" -lt 50 ] || fail "the panel did not start"
  sleep 0.2
done
address=$(sed -n 's|^The panel is at \(http://[^#]*\)#.*|\1|p' panel.log)
# The page, and every file it names.
node --input-type=module -e "
  const page = await (await fetch('$address')).text();
  const files = [...page.matchAll(/(?:src|href)=\"(\/[^\"]+)\"/g)].map((match) => match[1]);
  const missing = [];
  for (const file of files) if (!(await fetch(new URL(file, '$address'))).ok) missing.push(file);
  if (!page.includes('<title>stoXastic') || !files.some((file) => file.endsWith('.js')) || missing.length) throw new Error('missing: ' + missing);
" || fail "the panel is missing, or a file of it"

echo "The package installs and works."
