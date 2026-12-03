#!/bin/sh
# macOS / Linux launcher: ./start.sh  (or ./start.sh --local)
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Earworm needs Node.js: install the LTS version from https://nodejs.org and run this again."
  exit 1
fi
exec node scripts/launch.js "$@"
