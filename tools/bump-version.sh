#!/bin/sh
# tools/bump-version.sh – מספר הגרסה של קובצי האתר, במקום אחד.
#
# The browser keeps old copies of our files, so every file is loaded with "?v=<version>", and a few
# constants carry the same version (the page checks that the OCR files match it; the service worker
# names its cache after it). They must all be equal. This script is the one place to change them.
#
#   sh tools/bump-version.sh 20261219b     new version everywhere, then the check below
#   sh tools/bump-version.sh --check       fails (exit 1) and lists the places when they differ
#
# Version format: YYYYMMDD + an optional letter (20261219, 20261219b).
# Scanned: every .html / .js file of the site (not tests/: the ?v= there are test data), and the
# constants VERSION (js/ocr/math-ocr.js), OCR_FILES_VERSION (index.html) and VERSION (sw.js).
# Plain sh + grep + sed: works on a Mac and on Linux, nothing to install.

set -eu
cd "$(dirname "$0")/.."

VER_RE='[0-9]{8}[a-z]?'
# file|pattern of each constant (the version sits between the quotes)
CONSTANTS="js/ocr/math-ocr.js|export const VERSION = '
index.html|const OCR_FILES_VERSION = '
sw.js|const VERSION = '"

site_files() {
  find . \( -path ./.git -o -path ./tests -o -path ./node_modules -o -path ./tools \) -prune -o \
    -type f \( -name '*.html' -o -name '*.js' \) -print | sed 's|^\./||' | sort
}

# every place, one per line: file:line:version
places() {
  site_files | while IFS= read -r f; do
    grep -noE "\?v=$VER_RE" "$f" 2>/dev/null | sed "s|^|$f:|; s|?v=||" || true
  done
  echo "$CONSTANTS" | while IFS='|' read -r f pat; do
    grep -noE "$pat$VER_RE'" "$f" 2>/dev/null | sed -E "s|^|$f:|; s|:[^:]*'($VER_RE)'\$|:\1|" || true
  done
}

check() {
  ok=1
  echo "$CONSTANTS" | while IFS='|' read -r f pat; do
    grep -qE "$pat$VER_RE'" "$f" 2>/dev/null || { echo "missing: ${pat}...' in $f" >&2; exit 1; }
  done || ok=0
  all=$(places)
  versions=$(echo "$all" | awk -F: 'NF { print $NF }' | sort -u)
  count=$(echo "$versions" | grep -c . || true)
  if [ "$count" -ne 1 ]; then
    # the version most places have; the others are listed
    main=$(echo "$all" | awk -F: 'NF { print $NF }' | sort | uniq -c | sort -rn | awk 'NR == 1 { print $2 }')
    echo "version mismatch: most places have $main, these do not:" >&2
    echo "$all" | awk -F: -v m="$main" 'NF && $NF != m { print "  " $0 }' >&2
    ok=0
  fi
  if [ "$ok" -ne 1 ]; then echo "FAILED" >&2; exit 1; fi
  echo "OK: $versions in $(echo "$all" | grep -c .) places"
}

bump() {
  new=$1
  echo "$new" | grep -qE "^$VER_RE\$" || { echo "bad version '$new' (expected YYYYMMDD or YYYYMMDDx)" >&2; exit 1; }
  for f in $(site_files); do
    if grep -qE "\?v=$VER_RE" "$f"; then
      sed -E -i.bak "s/\?v=$VER_RE/?v=$new/g" "$f" && rm -f "$f.bak"
    fi
  done
  echo "$CONSTANTS" | while IFS='|' read -r f pat; do
    sed -E -i.bak "s/($pat)$VER_RE'/\1$new'/" "$f" && rm -f "$f.bak"
  done
  check
}

case "${1:-}" in
  --check) check ;;
  ''|-h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  *) bump "$1" ;;
esac
