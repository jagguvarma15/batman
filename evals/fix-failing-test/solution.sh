#!/bin/sh
# One way to do the task. Run in the repository. It proves the task can be done and the check can tell.
set -eu
cat > src/slug.js <<'EOF'
/** Turn a title into a URL slug: lowercase words joined by single dashes. */
export function slug(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
EOF
