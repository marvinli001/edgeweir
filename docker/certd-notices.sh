#!/bin/sh
# Collect the modules linked into this target binary, including the Go runtime.
set -eu
out=$2
mkdir -p "$out"
go version -m "$1" > "$out/build.txt"
cp "$(go env GOROOT)/LICENSE" "$out/LICENSE"
awk '$1 == "dep" {print $2, $3}' "$out/build.txt" > "$out/modules"
test -s "$out/modules"
while read -r module version; do
  dir=$(go list -m -f '{{.Dir}}' "$module")
  test -n "$dir"
  dest="$out/$module@$version"
  mkdir -p "$dest"
  for file in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/NOTICE*; do
    if [ -f "$file" ]; then cp "$file" "$dest/"; fi
  done
done < "$out/modules"
