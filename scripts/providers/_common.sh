# Shared by the serve scripts. Sourced, not run.
# Reads .env from the directory stoXastic is run from, without overriding what is already set.

if [ -f .env ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    name=${line%%=*}
    value=${line#*=}
    case "$name" in *[!A-Za-z0-9_]*|'') continue ;; esac
    # Strip one pair of surrounding quotes.
    case "$value" in \"*\") value=${value#\"}; value=${value%\"} ;; \'*\') value=${value#\'}; value=${value%\'} ;; esac
    eval "[ -n \"\${$name+set}\" ]" || export "$name=$value"
  done < .env
fi

die() {
  echo "$*" >&2
  exit 1
}

# need <program> <how to get it>
need() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is not installed. $2"
}

# use_with <provider> <model> <base url>: how to point stoXastic at what was just started.
use_with() {
  cat <<TEXT

Ready. To use it, put this in stoxastic.config.json:

  "models": { "use": ["$1"], "settings": { "$1": { "model": "$2", "baseUrl": "$3" } } }

Then check it:

  stoxastic check --provider $1 --model $2
TEXT
}
