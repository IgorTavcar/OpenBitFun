#!/usr/bin/env bash
# Finish Windows signing on Linux. The Unix producers have already signed
# their archives. Check all five packages before the release becomes public.
set -euo pipefail
assets="${1:?CLI assets directory}"
version="${2:?Release version}"
tag="${3:?Release tag}"
repo="${4:?Repository}"
shopt -s nullglob
archives=("$assets"/OpenBitFun-CLI-*.tar.gz "$assets"/OpenBitFun-CLI-*.zip)
checksums=("$assets"/OpenBitFun-CLI-*.sha256)
if (( ${#archives[@]} != 5 || ${#checksums[@]} != 5 )); then
  echo "Expected five CLI archives and five checksums, found ${#archives[@]} archives and ${#checksums[@]} checksums in $assets." >&2
  exit 1
fi
(
  cd "$assets"
  # Compare both the hash and the filename. Keep the signed Windows
  # checksum intact, normalizing CRLF only for this comparison.
  packages=(OpenBitFun-CLI-*.tar.gz OpenBitFun-CLI-*.zip)
  sha256sum "${packages[@]}" > SHA256SUMS
  for package in "${packages[@]}"; do
    tr -d '\r' < "$package.sha256"
  done | diff -u SHA256SUMS -
)
bash scripts/sign-release-assets.sh "${archives[@]}" "${checksums[@]}"
for family in linux cli; do
  node "scripts/generate-${family}-binaries-manifest.mjs" \
    --assets-dir "$assets" --version "$version" --tag "$tag" --repo "$repo" \
    --require-signatures --require-remote-desktop --out "$assets/$family-binaries-v1.json"
done
