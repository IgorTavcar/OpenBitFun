# OpenBitFun Link: relay node and issuer

OpenBitFun Link is the device network every OpenBitFun end embeds: a fork of
[EasyTier](https://github.com/EasyTier/EasyTier) v2.7.1 (LGPL-3.0, source in
`third_party/easytier`, changes in `third_party/easytier/OPENBITFUN-PATCH.md`)
that runs inside the desktop backend, the CLI host and the relay node. Users
only sign in with their OpenBitFun account; no EasyTier binary or app is used
and no network name or secret is ever shown. Devices connect directly when
they can (LAN, IPv4/IPv6 hole punching, relaying through another device of
the account); the relay node is the coordination point and the fallback path.
The account's device directory (names and public keys) is OpenBitFun 2.0's
own `openbitfun-directory` (`deploy/super`); it is not a transport. All of
this is served on `super.openbitfun.com` only (`deploy/super`); the 1.0 relay
on `remote.openbitfun.com` is not used.

This directory holds the sanitized deployment of the shared relay node and
the per-account credential issuer. Secrets (the issuer key) live only on the
server, mode 0600.

| Piece | Where | What |
|---|---|---|
| `openbitfun-link-node` | `/opt/openbitfun-link-node` | The fork's shared node for every account network (`obf-*`), admitting only devices with an issuer-signed join token |
| `openbitfun-mesh-issuer` | `/opt/openbitfun-mesh-issuer` | `POST /mesh/v1/credentials`: verifies the OpenBitFun identity token, returns the account's network and a 30-minute join token for the requesting device |
| `openbitfun-link-gateway` | `/opt/openbitfun-link-gateway` | Browsers: email sign-in, the account's devices, a byte pipe into the account network (`/obp/`), and the web UI pool (`/cas/`, data in `/var/lib/openbitfun-ui-pool`) |
| Web controller | `/opt/openbitfun-web/super` | The NSH web UI as a controller, `https://<domain>/` |
| nginx site | `/etc/nginx/sites-available/super.openbitfun.com.conf` (`deploy/super`) | `wss://<domain>/mesh/et/`, `/mesh/v1/*`, `/obp/`, `/cas/`, `/b/` and `/` |

## Reachability: domain-only

The server opens no port: it is reachable only through its domain over HTTPS,
where the hosting provider's front end forwards to nginx. The node, the
issuer and the browser gateway listen on loopback only (node
`ws://127.0.0.1:11011/`, issuer `127.0.0.1:19720`, gateway `127.0.0.1:19730`), and `wss://<domain>/mesh/et/` is the node's only address
(`MESH_ISSUER_PEERS` names only it). Do not add `0.0.0.0`/`[::]` listeners to
the node. Hole punching does not need any server port: devices find their
public addresses with public STUN servers and exchange candidates over their
existing connection to the node.

The provider's front end closes connections idle for 180 s; Link pings every
WebSocket tunnel at least every 15 s and redials a lost relay connection every
second. nginx (`deploy/super/super.openbitfun.com.conf`) keeps tunnels for 3600 s,
passes the WebSocket upgrade, does not buffer, and takes the client address
from `X-Forwarded-For` so per-client limits count devices.

## Join tokens

A device asks the issuer for credentials with its access token and its device
id (`{"deviceId": ...}`); the response carries `joinToken` and
`joinTokenExpiresAt`. The token is `obfjt1.<claims>.<signature>`: Ed25519 over
`{v, net, acct, dev, iat, exp, jti}` (`relay-service::link_token`), valid for
30 minutes; clients refresh it 10 minutes before expiry. The signing key
derives from the issuer key, so the node holds only the public key
(`joinTokenPublicKey` of `/mesh/v1/info`). The node admits a peer of an
account network only when its handshake carries a token for that network that
verifies and has not expired; tokenless or foreign tokens are refused before
any relay traffic or route exchange. Established connections are not cut when
a token expires; reconnects need a current one.

## Issuer (`openbitfun-mesh-issuer.service`)

Built from `src/apps/relay-server` (binary `openbitfun-mesh-issuer`).

```bash
useradd --system --home-dir /opt/openbitfun-mesh-issuer --no-create-home --shell /usr/sbin/nologin openbitfun-mesh
install -d -m 0755 /opt/openbitfun-mesh-issuer /opt/openbitfun-mesh-issuer/bin
install -d -m 0750 -o root -g openbitfun-mesh /opt/openbitfun-mesh-issuer/etc
umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /opt/openbitfun-mesh-issuer/etc/issuer.key
chown openbitfun-mesh: /opt/openbitfun-mesh-issuer/etc/issuer.key
```

`/opt/openbitfun-mesh-issuer/etc/issuer.env` (root:openbitfun-mesh 0640):

```
MESH_ISSUER_LISTEN_ADDR=127.0.0.1:19720
MESH_ISSUER_KEY_FILE=/opt/openbitfun-mesh-issuer/etc/issuer.key
MESH_ISSUER_PEERS=wss://<domain>:443/mesh/et/
MESH_ISSUER_EASYTIER_VERSION=2.7.1
```

The network of an account is `obf-` + 24 hex of HMAC-SHA256(key, account id)
and its secret another HMAC of the same key, so every device of the account
gets the same network and no state is stored. **Never rotate or lose the key
casually**: a new key moves every account to a new network and changes the
join-token key (the node needs the new public key). Back up `issuer.key` with
the server's other secrets.

## Node (`openbitfun-link-node.service`)

Built from `src/apps/relay-server/link-node` (binary `openbitfun-link-node`).
A reduced build context needs `src/apps/relay-server`,
`src/crates/services/{link,relay-service,page-function-runtime,services-core}`,
`src/crates/contracts/{core-types,events,runtime-ports,product-domains}`,
`third_party/{easytier,eioc}` and a root manifest listing only the two apps;
`cargo build --release -p openbitfun-link-node -p openbitfun-relay-server` in
`rust:1.96-bookworm` produces both binaries.

```bash
useradd --system --home-dir /opt/openbitfun-link-node --no-create-home --shell /usr/sbin/nologin openbitfun-link
install -d -m 0755 /opt/openbitfun-link-node /opt/openbitfun-link-node/bin
install -d -m 0750 -o root -g openbitfun-link /opt/openbitfun-link-node/etc
install -m 0755 openbitfun-link-node /opt/openbitfun-link-node/bin/
curl -s http://127.0.0.1:19720/mesh/v1/info | python3 -c 'import sys,json; print(json.load(sys.stdin)["joinTokenPublicKey"])' > /tmp/join.pub
install -m 0640 -o root -g openbitfun-link /tmp/join.pub /opt/openbitfun-link-node/etc/join.pub
install -m 0644 openbitfun-link-node.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now openbitfun-link-node
```

The unit runs without capabilities (no TUN) and with
`MemoryDenyWriteExecute`. Its configuration is the environment in the unit
(`LINK_NODE_LISTENERS`, `LINK_NODE_HOSTNAME`, `LINK_NODE_JOIN_PUBLIC_KEY_FILE`,
`LINK_NODE_BPS_LIMIT`, 2 MiB/s of relayed traffic per account network). The
node's own network gets a fresh random secret at every start; nothing secret
is stored for it. The official `easytier-core` node of earlier builds
(`openbitfun-easytier.service`, `/opt/easytier`) is replaced: stop and disable
it before starting this unit (same loopback port). Devices on builds before
Link cannot join through this node (they send no join token).

## Browser gateway and web controller

Browsers do not run Link. A phone or computer browser opens
`https://<domain>/` (the web controller: the same NSH UI, built with
`pnpm run web-controller:build`), signs in with GitHub or an email verification code,
and then operates every device of the account through the best-ranked one
(the fleet entry), through the browser gateway
(`openbitfun-link-gateway`, from `src/apps/relay-server/link-gateway`):

| Route (nginx `/obp/` to `127.0.0.1:19730`) | What |
|---|---|
| `GET /obp/api/v1/session` | The browser’s sign-in state and the gateway’s supported sign-in methods |
| `POST /obp/api/v1/auth/code` `{email, locale}` | Starts a sign-in at the identity authority and sends the code; the authority's transaction stays on the gateway |
| `POST /obp/api/v1/auth/verify` `{challengeId, code, device}` | Checks the code, registers the browser's own X25519 device key in the account directory (`openbitfun-directory`, kind `mobile`: a controller, never listed as a host), sets the session cookie, and asks the cloud agent to create the account's node (`/agent/api/v1/ensure`, best effort) |
| `POST /obp/api/v1/auth/github/start` `{deviceId, publicKey}` | Starts GitHub authorization for this browser and returns the URL, poll handle and interval |
| `POST /obp/api/v1/auth/github/poll` `{transactionId}` | Reports pending or expired authorization. On approval, registers the browser key and sets its session cookies |
| `POST /obp/api/v1/auth/sign-out` | Revokes the browser's directory credential and clears the cookie |
| `GET /obp/api/v1/devices`, `/devices/{id}/key` | The account's devices with whether each can be connected and why not, `entryCandidates` (the fleet entry ranking: each device's `fleet_v1` and `fleetLoad` probed from its own `/obp/mesh/info` at most every 30 s, the account's cloud node always last, reached at `cloudNode.path` = `/agent/obp`); a device's public key for the handshake |
| `GET /obp/{deviceId}` (WebSocket) | A byte pipe to the device's OBP port in the account's Link network |
| `GET /cas/{sha256}?device={deviceId}[&holders=...]` (nginx `/cas/`) | A file of a device's web UI bundle from the pool; a miss is pulled from that device, then from the named holders |

- **End to end.** Inside the pipe the browser (page realm of `host.js`:
  WebCrypto X25519 key, non-extractable, in IndexedDB) and the device run OBP's
  end-to-end channel (`obp-e2e-v1`, `src/apps/desktop/src/backend_protocol/ws/e2e.rs`):
  the account-device proof over the directory pair key, bound to fresh
  ephemeral keys, then AES-256-GCM records. The gateway logs byte counts per
  pipe, never content.
- **Session.** An HttpOnly, `Secure`, `SameSite=Strict` cookie on `/obp` and
  `/cas` (the same sealed value twice; every signed-in session check
  re-issues both, sign-out clears both):
  the account id, the browser's device id and directory credential, sealed
  with AES-256-GCM under a key derived from the issuer key (no session store;
  a restart keeps sessions). Every device list and pipe re-checks the
  credential with the directory, so a sign-out or a removed device ends it.
- **Isolation and limits.** A pipe opens only to a host device the directory
  lists for the session's account, through that account's own network member
  (`LinkGateway`: one member per account network, `obf-gateway-lwb`). Limits:
  1024 pipes, 256 account networks, 16 streams per account, 6 code requests and
  20 verify attempts per client address per minute, idle pipes closed after
  150 s, page `Origin` checked on every API call and pipe. The gateway pings
  each WebSocket every 30 s (the front end cuts silent ones at 180 s).
- **Answers.** A pipe that cannot open is accepted and closed with a code the
  page shows: 4401 signed out, 4403 not the account's device, 4404 not on the
  device network (offline or a build without Link), 4429 busy, 4503
  unavailable. A device on a build without the end-to-end channel hangs up on
  the hello; the page says to update OpenBitFun there.

### Web UI pool (`/cas/`)

A browser runs the exact web UI bundle the device it controls ships, not a
server-picked version. The launcher (`/`) gets the device's manifest
(`ui_bundle_manifest`) over the end-to-end channel, and a Service Worker
(`/ui-loader.js`, scope `/b/`) loads every file by hash from the pool
and checks it against that manifest. The pool is untrusted by design and
stores each hash once for every account and device.

- **Hit:** the stored bytes, `Cache-Control: public, max-age=31536000,
  immutable`; a `.br` entry with `Content-Encoding: br`.
- **Miss:** the gateway checks that `device` is one of the session account's
  own devices (directory, the browser's own credential), opens a Link stream
  to it and sends `GET /obp-ui/v1/<sha256>`; the device answers with the file
  or its `.br` sibling (`Content-Encoding: br`). The bytes are hashed while
  they are written to a temp file, renamed into place only when the hash
  matches (a mismatch is logged with the device id and never stored), then
  served. When that device cannot serve it, the other account devices named
  in `&holders=` are tried in order. Concurrent misses for one hash share one pull; a browser whose
  device differs from the failed pull's retries with its own. A device at its
  concurrency cap (503) is retried with backoff; `ui_bundle_unavailable` is
  answered as such.
- **Store:** `/var/lib/openbitfun-ui-pool/<aa>/<sha256>` plus a
  `<sha256>.meta` sidecar (encoding, size, last use). Half-written temp files
  and files without a sidecar are dropped at start. It is a cache: deleting
  the directory loses nothing.
- **Limits:** 64 MiB per file, 4 GiB total (oldest-unused evicted first),
  240 pulls per account per minute, 8 concurrent pulls per account and 64 in
  total (`LINK_GATEWAY_UI_POOL_*` in the unit).
- **Last use and cleanup:** recorded on every hit or store, the sidecar
  rewritten at most once an hour; a daily task deletes files unused for 30
  days and logs only counts and bytes (`UI pool cleanup: ...`).
- **Answers:** 401 `signed_out`, 400 `device_required`, 403
  `not_your_device`, 404 `not_in_bundle`, 413 `too_large`, 429 `busy`, 502
  `hash_mismatch` / `bad_device_answer` (an older device: update it), 503
  `ui_bundle_unavailable` / `pool_unavailable` / `unavailable`, 504
  `unreachable`.
- `/b/` on nginx answers every path with `/ui-boot.html` (it
  registers the worker and reloads), so a hard reload or a first visit works.

Gateway install (it mints account-network membership from the issuer key, so
it runs as the issuer's user and reads `issuer.key` where it is):

```bash
install -d -m 0755 /opt/openbitfun-link-gateway /opt/openbitfun-link-gateway/bin
install -m 0755 openbitfun-link-gateway /opt/openbitfun-link-gateway/bin/
install -m 0644 openbitfun-link-gateway.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now openbitfun-link-gateway
```

systemd creates `/var/lib/openbitfun-ui-pool` (`StateDirectory`, owned by the
gateway's user, mode 0750).

The binary builds in the same reduced context as the node (add
`src/apps/relay-server/link-gateway` to the context's members):
`cargo build --release -p openbitfun-link-gateway`.

Web controller install (static files; nothing runs):

```bash
pnpm run web-controller:build          # target/web-controller/app (domain: --domain)
rsync -a --delete target/web-controller/app/ <server>:/opt/openbitfun-web/super/
```

The page's `#nsh-params` `{controller: {api, gateway}}` names the gateway.
The nginx site injects a per-request nonce into the launcher HTML using
`ngx_http_sub_module`. The nonce authorizes the NSH runtime's import map.
Content-hashed assets use immutable caching and precompressed files.
Run `nginx -t` before each reload.

## Verification

```bash
curl -s https://<domain>/mesh/v1/info        # capabilities include link_join_token_v1
# On the server: credentials for two devices of a scratch account (0600 files).
openbitfun-link-node issue --issuer-key-file /opt/openbitfun-mesh-issuer/etc/issuer.key \
  --account selftest-$RANDOM --device dev-a --out a.json
```

With two such documents on any machine:
`cargo run --release -p openbitfun-link --example link_probe -- b.json dev-b serve`
and `... a.json dev-a ping dev-b` print routes (direct LAN / IPv4 / IPv6,
relayed by the server or a device), latency and throughput
(`OPENBITFUN_MESH_DISABLE_P2P=1` forces the relay). The desktop end-to-end
checks (two backends, OBP calls and event streams with the account-device
handshake, Peer Device Mode token streaming) are
`OPENBITFUN_LINK_E2E_A=a.json OPENBITFUN_LINK_E2E_B=b.json cargo test -p openbitfun-desktop --lib mesh_e2e peer_link_e2e -- --ignored --nocapture --test-threads 1`.
The node logs every admission and refusal (`journalctl -u openbitfun-link-node`).
