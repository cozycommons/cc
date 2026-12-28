#!/bin/sh
# Copies this release's hashed files to a store that every release mounts, so that nginx can still serve them to open
# tabs after the next release replaces this container. During a rolling release the old container serves the new one's.
# usage: retain-assets [assets directory] [store]
set -eu
umask 022
LC_ALL=C
export LC_ALL

assets=${1:-/usr/share/nginx/html/assets}
store=${2:-/var/lib/cozy-web-assets}
max_releases=${ASSET_STORE_RELEASES:-40}
max_mib=${ASSET_STORE_MIB:-256}

if [ ! -d "$store" ]; then
  echo "retain-assets: no store at $store, so open tabs reload after a release"
  exit 0
fi

# "size name" for each hashed file, sorted for comm.
hashed() {
  (cd "$1" && ls -ln) | awk '/^-/ { print $5, $NF }' | { grep -E -- '-[A-Za-z0-9_-]{8}\.[a-z0-9]+(\.gz)?$' || :; } | sort
}
names() { sed 's/^[0-9]* //'; }

# Two containers may start at once. The caller's timeout bounds the wait.
exec 9> "$store/lock"
if command -v flock > /dev/null; then flock 9; fi

work=$store/work
rm -rf "$work"
mkdir -p "$work/new" "$store/assets" "$store/releases"
trap 'rm -rf "$work"' EXIT

hashed "$assets" > "$work/release"
if [ ! -s "$work/release" ]; then
  echo "retain-assets: no hashed files in $assets" >&2
  exit 1
fi
# Named by content, because an image can be built without its commit.
release=$(cksum < "$work/release" | tr ' ' -)

# A file gets its served name only once it is whole and on disk. One of the wrong size is replaced.
hashed "$store/assets" > "$work/have"
comm -13 "$work/have" "$work/release" | names | while IFS= read -r file; do
  cp "$assets/$file" "$work/new/$file"
done
sync
find "$work/new" -type f -exec sh -c 'mv -f "$@" "$0"' "$store/assets" {} +
mv -f "$work/release" "$store/releases/$release"

# Keep this release and the newest others until either limit is reached. Releases share most files, which count once.
cd "$store"
{ echo "$release"; ls -t releases; } |
  awk -v max_releases="$max_releases" -v max_bytes="$((max_mib * 1048576))" -v kept=work/kept '
    {
      if (seen[$0]++) next
      n++
      list = "releases/" $0; count = 0; added = 0
      while ((getline line < list) > 0) if (!(line in keep)) { fresh[++count] = line; added += line + 0 }
      close(list)
      if (n > 1 && (full || n > max_releases || total + added > max_bytes)) { full = 1; print list; next }
      total += added
      for (i = 1; i <= count; i++) { keep[fresh[i]]; print fresh[i] > kept }
    }' > work/dropped
xargs -r rm -f < work/dropped
sort work/kept > work/keep
hashed assets > work/have
comm -23 work/have work/keep | names | (cd assets && xargs -r rm -f)

echo "retain-assets: $(find releases -mindepth 1 -maxdepth 1 -type f | wc -l | tr -d ' ') releases, $(du -sk assets | cut -f1) KiB"
