#!/usr/bin/env bash
# Run after installing libpipewire-0.3-dev. Ubuntu 22.04's SPA headers
# lack spa_meta_first and spa_video_info_raw.flags, required by libspa-rs.
# Stage only the header-only SPA API for bindgen and its inline C wrappers.
# Keep the runner's PipeWire headers, linked libraries and glibc floor.
set -euo pipefail

pkg-config --exists libpipewire-0.3 libspa-0.2
if pkg-config --atleast-version=1.0 libpipewire-0.3; then
  exit 0
fi

# Ubuntu Noble 1.0.5-1, pinned from the signed release's main Packages index.
arch="$(dpkg --print-architecture)"
case "$arch" in
  amd64)
    archive=https://archive.ubuntu.com/ubuntu
    digest=6c99d162e23e13cacf8bc3edc312c60545281078398e52e34dc5ebb4209649dc
    ;;
  arm64)
    archive=https://ports.ubuntu.com/ubuntu-ports
    digest=e7b5391f786a4fe793f242640dddc8aa20d3e3e25c48aad2c614d5053bec99d1
    ;;
  *) echo "Unsupported Linux media build architecture: $arch" >&2; exit 1 ;;
esac

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/obf-spa.XXXXXXXX")"
deb="$work/headers.deb"
curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location \
  --retry 3 --max-time 90 --output "$deb" \
  "$archive/pool/main/p/pipewire/libspa-0.2-dev_1.0.5-1_${arch}.deb"
printf '%s  %s\n' "$digest" "$deb" | sha256sum --check --status
dpkg-deb --fsys-tarfile "$deb" | tar -xf - -C "$work" ./usr/include/spa-0.2

# Keep pkg-config's original plugin and library paths, replacing includes only.
pc="$(pkg-config --variable=pcfiledir libspa-0.2)/libspa-0.2.pc"
awk -v dir="$work/usr/include" '/^includedir=/{ $0 = "includedir=" dir } { print }' "$pc" >"$work/libspa-0.2.pc"
export PKG_CONFIG_PATH="$work${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
test "$(pkg-config --variable=includedir libspa-0.2)" = "$work/usr/include"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'PKG_CONFIG_PATH=%s\n' "$PKG_CONFIG_PATH" >>"$GITHUB_ENV"
else
  printf 'export PKG_CONFIG_PATH=%q\n' "$PKG_CONFIG_PATH"
fi
