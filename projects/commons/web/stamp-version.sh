#!/bin/sh
set -eu
commit=${SOURCE_COMMIT:-}
if [ "$commit" = "HEAD" ]; then
  commit=""
fi
sha=${GIT_SHA:-${commit:-${IMAGE_SHA:-unknown}}}
case "$sha" in
  *[!a-zA-Z0-9._-]*) echo "Invalid release identifier" >&2; exit 1 ;;
esac
for page in index.html fantasy.html; do
  sed "s|name=\"cozy-build\" content=\"[^\"]*\"|name=\"cozy-build\" content=\"$sha\"|" "$page" > "$page.tmp"
  grep -Fq "name=\"cozy-build\" content=\"$sha\"" "$page.tmp"
  mv "$page.tmp" "$page"
done
printf '{"status":"ok","git_sha":"%s"}\n' "$sha" > version.json
