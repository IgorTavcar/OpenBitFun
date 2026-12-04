# Standalone Flashgrep binaries

The OpenBitFun backend links the Flashgrep crate for local workspace search.
This directory pins standalone binaries for development of the retained SSH
provider. The product reports Flashgrep as unsupported for remote workspaces.
Remote file-name and agent search continue to use the remote workspace transport.

Run `node scripts/prepare-flashgrep-resource.mjs --target x86_64-unknown-linux-musl`
to fetch a standalone binary. `VERSION.json` pins the release and the name,
size, and SHA-256 of every asset. The script verifies cached and downloaded
binaries before use.

```sh
node --test scripts/prepare-flashgrep-resource.test.mjs
```
