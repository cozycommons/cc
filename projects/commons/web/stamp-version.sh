#!/bin/sh
set -eu
LC_ALL=C
export LC_ALL

valid() {
  case "$1" in
    "" | *[!a-zA-Z0-9._-]*) return 1 ;;
  esac
}

commit=${SOURCE_COMMIT:-}
if [ "$commit" = "HEAD" ]; then
  commit=""
fi
image=${IMAGE_SHA:-unknown}
sha=${GIT_SHA:-${commit:-$image}}
# A bad runtime value must not stop nginx when the image already knows its own release.
if ! valid "$sha" && [ "$image" != "unknown" ] && valid "$image"; then
  echo "Ignoring an invalid release identifier, using the image's own" >&2
  sha=$image
fi
if ! valid "$sha"; then
  echo "Invalid release identifier" >&2
  exit 1
fi
for page in index.html fantasy.html; do
  sed "s|name=\"cozy-build\" content=\"[^\"]*\"|name=\"cozy-build\" content=\"$sha\"|" "$page" > "$page.tmp"
  grep -Fq "name=\"cozy-build\" content=\"$sha\"" "$page.tmp"
  mv "$page.tmp" "$page"
done
printf '{"status":"ok","git_sha":"%s"}\n' "$sha" > version.json
