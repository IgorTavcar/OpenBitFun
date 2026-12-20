#!/usr/bin/env bash
# Check the public bytes before promoting any update pointer.
set -euo pipefail
assets="${1:?Staged assets directory}"
base="${2:?Release URL}"
curl -fsSL --retry 5 --retry-delay 3 "$base/SHA256SUMS" -o SHA256SUMS.published
cmp "$assets/SHA256SUMS" SHA256SUMS.published
for manifest in linux-binaries-v1.json cli-binaries-v1.json; do
  curl -fsSL --retry 5 --retry-delay 3 "$base/$manifest" -o "$manifest.published"
  cmp "$assets/$manifest" "$manifest.published"
  jq -er '.platforms[].cli.url' "$assets/$manifest" | while IFS= read -r archive_url; do
    curl -fsSLI --retry 5 --retry-delay 3 "$archive_url" -o /dev/null
    for suffix in .sha256 .sig .sha256.sig; do
      curl -fsSL --retry 5 --retry-delay 3 "${archive_url}${suffix}" -o "$manifest.sidecar"
      cmp "$assets/${archive_url##*/}$suffix" "$manifest.sidecar"
    done
  done
done
