//! The CLI host as a remotely controlled device over OpenBitFun Link.
//!
//! While this process owns the machine's device routing (the interactive
//! CLI without a daemon, or the daemon), remote control is on and an account
//! is signed in, it joins the account's Link network as a device and serves
//! the backend protocol (OBP, `openbitfun-obp`) on its OBP port: the same
//! listener, handshake, scopes and wire as a desktop host, so the desktop's
//! Peer Device Mode, the phone app and the browser controller drive it like
//! one. Calls run through the Peer Device host's registry-derived handlers
//! (`peer_host::handle_obp_call`); a command this host does not run answers
//! with the registry's refusal, and the `hello` advertises the registry's CLI
//! capability set (`hostCapabilities`, `hostKind: "cli"`) so a UI gates
//! features instead of failing late. Events come from the Peer Device host's
//! fan-out ([`publish_event`]).
//!
//! A Desktop on the same machine serving the same device identity wins (it
//! is the primary routing host); this host then stays off Link until it
//! exits. `OPENBITFUN_MESH=off` turns Link off; `openbitfun remote-control
//! off` turns remote control off for the whole machine.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use openbitfun_core::service::remote_connect::account_identity::AccountIdentityClient;
use openbitfun_core::service::remote_connect::device;
use openbitfun_core::service::remote_connect::mesh_route::{
    CAPABILITY_DISPATCH_TARGET_V1, CAPABILITY_REMOTE_COMMAND_V1, OBP_REMOTE_COMMAND,
};
use openbitfun_core::service::remote_connect::remote_server::{RemoteCommand, RemoteServer};
use openbitfun_core::service::superagent_relay;
use openbitfun_link::session::{AccountIdentity, AccountSession, BoxFuture, Link, LinkOptions};
use openbitfun_link::MeshStatus;
use openbitfun_obp::server::{
    serve_on_link, CloudAgentPolicy, CloudAgentPolicyFuture, MeshAuthority, ObpBackend,
    ObpDispatchFuture, ObpServer, ObpServerOptions, PairKeyFuture, PeerHostKind,
    DEFAULT_LOOPBACK_PORT,
};
use openbitfun_obp::EventHub;
use openbitfun_remote_desktop::host::RemoteDesktopHostManager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::runtime::CliRuntimeContext;

/// Where this host keeps its Link credential cache, OBP TLS identity and
/// status document (`<user data>/cli-host`).
fn host_dir() -> Option<PathBuf> {
    openbitfun_core::infrastructure::try_get_path_manager_arc()
        .ok()
        .map(|paths| paths.user_data_dir().join("cli-host"))
}

const STATUS_FILE: &str = "remote-control.json";
/// A status document older than this is from a host that is gone.
const STATUS_FRESH_MS: u64 = 60_000;

struct CliObpHost {
    hub: Arc<EventHub>,
    link: Option<Arc<Link>>,
    server: Arc<ObpServer>,
}

/// Local and LAN addresses for `openbitfun web` / `openbitfun --web`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebLoopbackInfo {
    pub loopback_url: String,
    pub owner_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lan_owner_url: Option<String>,
}

static HOST: OnceLock<CliObpHost> = OnceLock::new();
static RUNTIME: OnceLock<Weak<CliRuntimeContext>> = OnceLock::new();

/// Records the process runtime so owner-local OBP commands (`openbitfun web`)
/// can access account state even when `OPENBITFUN_MESH=off`.
pub(crate) fn bind_runtime(runtime: &Arc<CliRuntimeContext>) {
    let _ = RUNTIME.set(Arc::downgrade(runtime));
}

/// Returns the active OpenBitFun Link session for this CLI host, if running.
pub(crate) fn current_link() -> Option<Arc<Link>> {
    HOST.get().and_then(|host| host.link.clone())
}

fn current_runtime() -> Option<Arc<CliRuntimeContext>> {
    RUNTIME.get().and_then(Weak::upgrade)
}

pub(crate) fn remote_desktop_host() -> Result<(Arc<RemoteDesktopHostManager>, bool), String> {
    let runtime = current_runtime()
        .ok_or_else(|| "remote_control_disabled: CLI runtime is unavailable".to_string())?;
    let host = runtime.account_routing();
    Ok((Arc::clone(host.desktop_manager()), host.desktop_allowed()))
}

fn env_port(name: &str, default: u16) -> u16 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(default)
}

fn build_cli_obp_server(
    dir: &std::path::Path,
) -> Result<(Arc<EventHub>, Arc<dyn ObpBackend>, Arc<ObpServer>), String> {
    let hub = EventHub::new(openbitfun_obp::DEFAULT_EVENT_REPLAY_CAPACITY);
    let backend = Arc::new(CliObpBackend {
        hub: Arc::clone(&hub),
        data_dir: dir.display().to_string(),
        instance: OnceLock::new(),
    });
    let mut options = ObpServerOptions::new(dir.join("obp"));
    // Loopback/LAN HTTP listener is only bound when `start_web_loopback` (`openbitfun --web`) is called.
    options.loopback_port = env_port("OPENBITFUN_OBP_PORT", DEFAULT_LOOPBACK_PORT);
    options.bind_lan = !std::env::var("OPENBITFUN_OBP_BIND_LAN")
        .map(|value| value.eq_ignore_ascii_case("off") || value == "0")
        .unwrap_or(false);
    // Optional disk bundle in dev builds (`OPENBITFUN_WEB_UI_DIR` or `target/desktop-nsh/web`);
    // release binaries serve directly from the compiled-in `ui_bundle`.
    options.web_root = crate::ui_bundle::fallback_web_root();
    // The web UI a browser loads from this host (compiled in; see `crate::ui_bundle`).
    options.ui_bundle = Some(crate::ui_bundle::source());
    let instance_slot = Arc::clone(&backend);
    let fleet_backend: Arc<dyn ObpBackend> = Arc::clone(&backend) as Arc<dyn ObpBackend>;
    let server = ObpServer::new(backend, options).map_err(|error| error.to_string())?;
    let _ = instance_slot.instance.set(server.instance_id().to_string());
    Ok((hub, fleet_backend, server))
}

/// Returns whether the running OBP host accepted the event for its controller stream.
pub(crate) fn publish_event(event: &str, payload: &Value) -> bool {
    let Some(host) = HOST.get() else { return false };
    host.hub.publish(event, payload.clone());
    true
}

/// Re-checks whether this process should be on Link now (routing started or
/// stopped, remote control switched).
pub(crate) fn wake() {
    if let Some(link) = HOST.get().and_then(|host| host.link.as_ref()) {
        link.wake();
    }
}

/// Leaves Link and stops the listener (process shutdown); waits briefly.
pub(crate) async fn shutdown() {
    if let Some(host) = HOST.get() {
        crate::fleet_host::stop();
        crate::account_settings_sync::detach_replica(false);
        host.server.shutdown();
        if let Some(runtime) = current_runtime() {
            runtime.account_routing().close_remote_desktop().await;
        }
        if let Some(link) = &host.link {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(8), link.shutdown()).await;
        }
        if let Some(dir) = host_dir() {
            let _ = std::fs::remove_file(dir.join(STATUS_FILE));
        }
    }
}

/// Starts the local loopback HTTP/WebSocket web UI listener for `openbitfun --web`.
pub(crate) async fn start_web_loopback() -> anyhow::Result<WebLoopbackInfo> {
    if HOST.get().is_none() {
        let dir = host_dir()
            .ok_or_else(|| anyhow::anyhow!("CLI web UI unavailable: no user data directory"))?;
        let (hub, _backend, server) = build_cli_obp_server(&dir)
            .map_err(|error| anyhow::anyhow!("CLI OBP listener unavailable: {error}"))?;
        let _ = HOST.set(CliObpHost {
            hub,
            link: None,
            server,
        });
    }
    let host = HOST
        .get()
        .ok_or_else(|| anyhow::anyhow!("CLI OBP listener failed to initialize"))?;
    if !host.server.has_web_ui() {
        return Err(anyhow::anyhow!(
            "No web UI bundle is available for `openbitfun --web`. Build/install the CLI with `pnpm run cli:build` (or build the dev bundle with `pnpm run desktop-nsh:web` / set OPENBITFUN_WEB_UI_DIR)."
        ));
    }
    let addr = host
        .server
        .start_loopback()
        .await
        .map_err(|error| anyhow::anyhow!("Failed to start local web UI listener: {error}"))?;
    let owner_token = host.server.owner_token();
    let lan_url = host.server.lan_url();
    let lan_owner_url = host.server.lan_owner_url();
    Ok(WebLoopbackInfo {
        loopback_url: format!("http://{addr}/"),
        owner_url: format!("http://{addr}/?token={owner_token}"),
        lan_url,
        lan_owner_url,
    })
}

/// Starts the host for this process (idempotent). Link stays idle until
/// [`CliAccountSession`] lets it join.
pub(crate) fn install(runtime: &Arc<CliRuntimeContext>) {
    bind_runtime(runtime);
    if HOST.get().is_some() {
        return;
    }
    if openbitfun_link::session::disabled_by_environment() {
        tracing::info!("CLI remote control over Link disabled by OPENBITFUN_MESH");
        return;
    }
    let Some(dir) = host_dir() else {
        tracing::warn!("CLI remote control over Link unavailable: no user data directory");
        return;
    };
    let (hub, fleet_backend, server) = match build_cli_obp_server(&dir) {
        Ok(parts) => parts,
        Err(error) => {
            tracing::warn!("CLI OBP listener unavailable: {error}");
            return;
        }
    };
    let fleet_hub = Arc::clone(&hub);
    let gate = Arc::new(Mutex::new("starting"));
    let link = Link::start(
        LinkOptions::from_environment(dir.join("mesh"), env!("CARGO_PKG_VERSION")),
        Arc::new(CliAccountSession {
            runtime: Arc::downgrade(runtime),
            gate: Arc::clone(&gate),
            last_identity: Mutex::new(None),
        }),
    );
    let host = CliObpHost {
        hub,
        link: Some(Arc::clone(&link)),
        server: Arc::clone(&server),
    };
    if HOST.set(host).is_err() {
        return;
    }
    let weak = Arc::downgrade(runtime);
    let status_server = Arc::clone(&server);
    let fleet_link = Arc::clone(&link);
    let fleet_instance = server.instance_id().to_string();
    let fleet_dir = dir.clone();
    tokio::spawn(serve_on_link(
        server,
        link,
        move |account: &AccountIdentity| -> Arc<dyn MeshAuthority> {
            let authority: Arc<dyn MeshAuthority> = Arc::new(CliMeshAuthority {
                runtime: weak.clone(),
                account: account.clone(),
            });
            // The mesh listener is about to serve this account: its fleet
            // starts first, so the first hello already advertises it.
            crate::fleet_host::stop();
            crate::fleet_host::start(crate::fleet_host::CliFleetStart {
                device_id: account.device_id.clone(),
                authority: Arc::clone(&authority),
                link: Arc::clone(&fleet_link),
                obp: Arc::clone(&fleet_backend),
                hub: Arc::clone(&fleet_hub),
                instance_id: fleet_instance.clone(),
                data_dir: fleet_dir.clone(),
                runtime: weak.clone(),
            });
            // The account replica (synced settings) rides the fleet.
            crate::account_settings_sync::attach_replica(&account.user_id);
            // Bots and Detached Dispatch on this host reach other devices
            // over the same Link node (`crate::mesh_route`).
            crate::mesh_route::attach(Arc::clone(&fleet_link), Arc::clone(&authority));
            authority
        },
        move |status: &MeshStatus, port: Option<u16>| {
            if status.state == openbitfun_link::MeshState::Running {
                crate::fleet_host::presence_changed();
            } else {
                crate::fleet_host::stop();
                crate::account_settings_sync::detach_replica(
                    status.state == openbitfun_link::MeshState::SignedOut,
                );
                crate::mesh_route::detach();
            }
            write_status(&dir, status, port, &status_server, &gate);
        },
    ));
    tracing::info!("CLI remote control over Link installed");
}

/// The account behind Link, gated on this process owning the device.
struct CliAccountSession {
    runtime: Weak<CliRuntimeContext>,
    gate: Arc<Mutex<&'static str>>,
    // A transient directory failure can tear down Link. Keep the last verified
    // owner across redials so a different account cannot inherit its streams.
    last_identity: Mutex<Option<AccountIdentity>>,
}

impl CliAccountSession {
    fn set_gate(&self, reason: &'static str) {
        *self.gate.lock().unwrap_or_else(|p| p.into_inner()) = reason;
    }

    fn owner_changed(&self, account: &AccountIdentity) -> bool {
        self.last_identity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .replace(account.clone())
            .is_some_and(|old| old != *account)
    }

    fn owns(&self, account: &AccountIdentity) -> bool {
        self.last_identity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            == Some(account)
    }
}

impl AccountSession for CliAccountSession {
    fn identity(&self) -> BoxFuture<'_, Option<AccountIdentity>> {
        Box::pin(async move {
            let Some(runtime) = self.runtime.upgrade() else {
                self.set_gate("shutting_down");
                return None;
            };
            if !device::remote_control_allowed().unwrap_or(false) {
                self.set_gate("remote_control_off");
                return None;
            }
            // The new-version account directory, never the legacy relay.
            let Ok(info) = runtime.account_runtime().directory_account_info().await else {
                self.set_gate("signed_out");
                return None;
            };
            if !runtime.account_routing().serves_device().await {
                // Another host (a Desktop, or the daemon) serves this device.
                runtime.account_routing().close_remote_desktop().await;
                self.set_gate("another_host_serves_this_device");
                return None;
            }
            let account = AccountIdentity {
                user_id: info.user_id,
                device_id: info.device_id,
            };
            if self.owner_changed(&account) {
                runtime.account_routing().close_remote_desktop().await;
            }
            self.set_gate("serving");
            Some(account)
        })
    }

    fn access_token(&self) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            let Some(runtime) = self.runtime.upgrade() else {
                return Ok(None);
            };
            let generation = runtime.account_runtime().account_context_generation();
            let mut identity = AccountIdentityClient::from_environment()
                .await
                .map_err(|error| error.to_string())?;
            let token = identity
                .access_token()
                .await
                .map_err(|error| error.to_string())?;
            // The identity client already retries a concurrent token rotation.
            // A transport error returned above leaves the active session intact.
            if runtime
                .account_runtime()
                .account_context_is_current(generation)
            {
                runtime
                    .account_routing()
                    .desktop_identity_changed(token.is_some())
                    .await;
            }
            Ok(token)
        })
    }

    fn credentials_rejected<'a>(&'a self, account: &'a AccountIdentity) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let Some(runtime) = self.runtime.upgrade() else {
                return;
            };
            if self.owns(account) {
                runtime
                    .account_routing()
                    .desktop_identity_changed(false)
                    .await;
            }
        })
    }
}

/// The same-account device directory through the signed-in session.
struct CliMeshAuthority {
    runtime: Weak<CliRuntimeContext>,
    account: AccountIdentity,
}

impl CliMeshAuthority {
    fn resolve_pair_key<'a>(
        &'a self,
        device_id: &'a str,
        force_refresh: bool,
    ) -> PairKeyFuture<'a> {
        Box::pin(async move {
            if !openbitfun_link::handshake::valid_device_id(device_id) {
                return Err("invalid device id".to_string());
            }
            let runtime = self
                .runtime
                .upgrade()
                .ok_or_else(|| "the CLI runtime is shutting down".to_string())?;
            // The new-version account directory; a 401 signs in again once.
            let account = runtime.account_runtime();
            let mut retried = false;
            loop {
                let (session, directory_url) = account
                    .read_directory_context()
                    .await
                    .map_err(|error| error.to_string())?;
                if session.user_id != self.account.user_id {
                    return Err("the signed-in account changed".to_string());
                }
                let lookup = if force_refresh {
                    session
                        .refresh_peer_message_key(&directory_url, device_id)
                        .await
                } else {
                    session.peer_message_key(&directory_url, device_id).await
                };
                match lookup {
                    Err(error)
                        if !retried
                            && openbitfun_core::service::remote_connect::account::error_indicates_expired_token(
                                &format!("{error:#}"),
                            ) =>
                    {
                        retried = true;
                        account.invalidate_directory_session(&session.token).await;
                    }
                    result => {
                        return result.map_err(|error| format!("device key lookup failed: {error}"));
                    }
                }
            }
        })
    }
}

impl MeshAuthority for CliMeshAuthority {
    fn local_device_id(&self) -> Option<String> {
        Some(self.account.device_id.clone())
    }

    fn pair_key<'a>(&'a self, device_id: &'a str) -> PairKeyFuture<'a> {
        self.resolve_pair_key(device_id, false)
    }

    fn refresh_pair_key<'a>(&'a self, device_id: &'a str) -> PairKeyFuture<'a> {
        self.resolve_pair_key(device_id, true)
    }

    /// The directory row kind (the same cached key lookup): `cloud_agent`
    /// gives the account's cloud agent its narrow scope.
    fn device_kind<'a>(&'a self, device_id: &'a str) -> openbitfun_obp::DeviceKindFuture<'a> {
        Box::pin(async move {
            let runtime = self
                .runtime
                .upgrade()
                .ok_or_else(|| "the CLI runtime is shutting down".to_string())?;
            // The new-version account directory; a 401 signs in again once.
            let account = runtime.account_runtime();
            let mut retried = false;
            loop {
                let (session, directory_url) = account
                    .read_directory_context()
                    .await
                    .map_err(|error| error.to_string())?;
                if session.user_id != self.account.user_id {
                    return Err("the signed-in account changed".to_string());
                }
                match session.peer_device_kind(&directory_url, device_id).await {
                    Err(error)
                        if !retried
                            && openbitfun_core::service::remote_connect::account::error_indicates_expired_token(
                                &format!("{error:#}"),
                            ) =>
                    {
                        retried = true;
                        account.invalidate_directory_session(&session.token).await;
                    }
                    result => {
                        return result.map_err(|error| format!("device kind lookup failed: {error}"));
                    }
                }
            }
        })
    }
}

/// This host's commands and events, as OBP serves them.
struct CliObpBackend {
    hub: Arc<EventHub>,
    data_dir: String,
    /// The OBP server's instance (the fleet replay key), set once the
    /// server exists.
    instance: OnceLock<String>,
}

impl ObpBackend for CliObpBackend {
    fn dispatch(&self, command: String, args: Value) -> ObpDispatchFuture {
        if command == OBP_REMOTE_COMMAND {
            return Box::pin(remote_command(args));
        }
        // The model relay for the account's cloud agent (the OBP scope admits
        // it for `cloud-agent` connections only).
        if superagent_relay::is_fleet_model_command(&command) {
            return Box::pin(async move {
                superagent_relay::global_relay()
                    .handle(&command, args)
                    .await
            });
        }
        // The fleet layer: entry verbs for any client, owner verbs for the
        // other runtime hosts of the account (`fleet_host`).
        if openbitfun_obp::fleet::host::is_fleet_host_command(&command) {
            let instance = self.instance.get().cloned().unwrap_or_default();
            return Box::pin(async move {
                crate::fleet_host::dispatch(&command, args, &instance).await
            });
        }
        // Owner-local commands for this host's own Web UI (`openbitfun web`).
        // All of these are `ControllerLocal` in the Product Operation Registry,
        // so `openbitfun_obp::server::scope::check_command` already refuses
        // them for paired clients, other account devices, and cloud agents
        // before `dispatch` is ever called.
        if let Some(future) = dispatch_owner_local_command(&command, &args, Arc::clone(&self.hub)) {
            return future;
        }
        Box::pin(async move { crate::peer_host::handle_obp_call(&command, args).await })
    }

    fn dispatch_fleet_call(
        &self,
        args: Value,
    ) -> openbitfun_obp::fleet::FleetFuture<'_, Result<Value, openbitfun_obp::fleet::FleetCallError>>
    {
        Box::pin(crate::fleet_host::dispatch_fleet_call(args))
    }

    fn events(&self) -> Arc<EventHub> {
        Arc::clone(&self.hub)
    }

    fn info(&self) -> Value {
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "dataDir": self.data_dir,
        })
    }

    fn host_kind(&self) -> PeerHostKind {
        PeerHostKind::Cli
    }

    fn is_account_device_host_verb(&self, command: &str) -> bool {
        command == OBP_REMOTE_COMMAND
            || crate::peer_host::is_dispatch_target_command(command)
            || superagent_relay::is_fleet_model_command(command)
            || openbitfun_obp::fleet::host::is_fleet_owner_verb(command)
    }

    fn mesh_capabilities(&self) -> Vec<&'static str> {
        let mut capabilities = vec![
            CAPABILITY_DISPATCH_TARGET_V1,
            CAPABILITY_REMOTE_COMMAND_V1,
            superagent_relay::FLEET_MODEL_CAPABILITY,
        ];
        // `fleet_v1` only while the fleet serves the owner verbs.
        if let Some(host) = crate::fleet_host::current() {
            capabilities.push(openbitfun_product_domains::fleet::FLEET_V1_CAPABILITY);
            // The account replica's verbs (`fleet::replica`), once attached.
            if host.replica_sync().is_some() {
                capabilities.push(openbitfun_obp::fleet::replica::ACCOUNT_REPLICA_V1_CAPABILITY);
                // Super Agent history (`fleet::superagent_archive`).
                capabilities.push(
                    openbitfun_product_domains::superagent::archive::SUPERAGENT_ARCHIVE_CAPABILITY,
                );
            }
        }
        capabilities
    }

    fn fleet_mux(&self) -> Option<Arc<openbitfun_obp::fleet::mux::FleetMux>> {
        crate::fleet_host::mux()
    }

    fn account_replica(&self) -> Option<Arc<openbitfun_obp::fleet::replica::AccountReplica>> {
        let sync = crate::fleet_host::current()?.replica_sync()?;
        Some(Arc::clone(sync.replica()))
    }

    fn serves_cloud_agent(&self) -> bool {
        true
    }

    fn cloud_agent_policy(&self) -> CloudAgentPolicyFuture {
        Box::pin(async {
            let settings = superagent_relay::device_settings().await;
            CloudAgentPolicy {
                accept_dispatch: settings.accept_dispatch,
                allow_auto_approval: settings.allow_auto_approval,
            }
        })
    }

    fn is_unsupported_error(&self, message: &str) -> bool {
        is_unsupported_refusal(message)
    }
}

/// This host's OBP backend over `hub` (tests of other modules), and a setter
/// for the server instance once the server exists.
#[cfg(test)]
pub(crate) fn test_backend(
    hub: Arc<EventHub>,
    data_dir: String,
) -> (Arc<dyn ObpBackend>, Box<dyn Fn(&str) + Send + Sync>) {
    let backend = Arc::new(CliObpBackend {
        hub,
        data_dir,
        instance: OnceLock::new(),
    });
    let slot = Arc::clone(&backend);
    (
        backend,
        Box::new(move |instance: &str| {
            let _ = slot.instance.set(instance.to_string());
        }),
    )
}

/// The registry's refusals for a command this host does not run (typed
/// `unsupported` on the wire so a UI degrades instead of reporting a fault).
fn is_unsupported_refusal(message: &str) -> bool {
    message.starts_with(openbitfun_obp::UNSUPPORTED_IN_NATIVE_HOST)
        || (message.starts_with("command '")
            && (message.contains("' is not supported on ")
                || message.contains("' is unsupported because ")
                || message.contains("' is unknown to this OpenBitFun ")
                || message.contains("' is local-only and cannot run on peer")))
}

/// Owner-local (`ControllerLocal`) commands served to this CLI's own Web UI
/// (`openbitfun web`, `Scope::Owner`). Non-owner scopes (`paired-client`,
/// `account-device`, `cloud-agent`) are refused earlier by
/// `openbitfun_obp::server::scope::check_command` before reaching dispatch.
fn dispatch_owner_local_command(
    command: &str,
    args: &Value,
    hub: Arc<EventHub>,
) -> Option<ObpDispatchFuture> {
    let args = args.clone();
    match command {
        "account_settings_sync_status" => {
            Some(Box::pin(crate::account_settings_sync::status_command()))
        }
        "account_settings_sync_set" => Some(Box::pin(async move {
            crate::account_settings_sync::set_command(&args).await
        })),
        "account_status" => Some(Box::pin(owner_account_status())),
        "account_identity" => Some(Box::pin(owner_account_identity())),
        "account_email_start" => Some(Box::pin(owner_account_email_start(args))),
        "account_email_verify" => Some(Box::pin(owner_account_email_verify(args, hub))),
        "account_github_start" => Some(Box::pin(owner_account_github_start())),
        "account_github_poll" => Some(Box::pin(owner_account_github_poll(args, hub))),
        "account_logout" => Some(Box::pin(owner_account_logout(hub))),
        "account_update_device_alias" => Some(Box::pin(owner_account_update_device_alias(args))),
        "account_delete_device" => Some(Box::pin(owner_account_delete_device(args, hub))),
        "obp_get_status" => Some(Box::pin(owner_obp_get_status())),
        "obp_revoke_paired_client" => Some(Box::pin(owner_obp_revoke_paired_client(args))),
        "mesh_status" => Some(Box::pin(owner_mesh_status())),
        "mesh_list_devices" => Some(Box::pin(owner_mesh_list_devices())),
        _ => None,
    }
}

fn unwrap_request(args: &Value) -> &Value {
    args.get("request").unwrap_or(args)
}

async fn owner_account_status() -> Result<Value, String> {
    if let Some(runtime) = current_runtime() {
        if let Ok(info) = runtime.account_runtime().account_info().await {
            return Ok(json!({
                "logged_in": true,
                "user_id": info.user_id,
            }));
        }
    }
    if let Ok(Some(identity)) =
        openbitfun_core::service::remote_connect::account_identity::current_identity().await
    {
        return Ok(json!({
            "logged_in": true,
            "user_id": identity.account_id,
        }));
    }
    Ok(json!({
        "logged_in": false,
        "user_id": Value::Null,
    }))
}

async fn owner_account_identity() -> Result<Value, String> {
    let identity = openbitfun_core::service::remote_connect::account_identity::current_identity()
        .await
        .map_err(|error| error.coded_message())?;
    serde_json::to_value(identity).map_err(|error| error.to_string())
}

async fn complete_owner_sign_in(hub: &Arc<EventHub>) {
    if let Some(runtime) = current_runtime() {
        if let Err(error) = runtime.account_runtime().login_with_identity().await {
            tracing::warn!("CLI Web UI sign-in completed but directory sync failed: {error}");
        }
    }
    wake();
    hub.publish("account-identity-changed", json!({ "status": "signed-in" }));
}

async fn owner_account_email_start(args: Value) -> Result<Value, String> {
    use openbitfun_product_domains::account::AccountEmailStartRequest;
    let request: AccountEmailStartRequest =
        serde_json::from_value(unwrap_request(&args).clone())
            .map_err(|error| format!("invalid account_email_start request: {error}"))?;
    let challenge =
        openbitfun_core::service::remote_connect::account_identity::start_email_sign_in(request)
            .await
            .map_err(|error| error.coded_message())?;
    serde_json::to_value(challenge).map_err(|error| error.to_string())
}

async fn owner_account_email_verify(args: Value, hub: Arc<EventHub>) -> Result<Value, String> {
    use openbitfun_product_domains::account::{
        AccountEmailVerifyRequest, AccountEmailVerifyResponse,
    };
    let request: AccountEmailVerifyRequest = serde_json::from_value(unwrap_request(&args).clone())
        .map_err(|error| format!("invalid account_email_verify request: {error}"))?;
    openbitfun_core::service::remote_connect::account_identity::verify_email_sign_in(request)
        .await
        .map_err(|error| error.coded_message())?;
    complete_owner_sign_in(&hub).await;
    let identity = openbitfun_core::service::remote_connect::account_identity::current_identity()
        .await
        .ok()
        .flatten();
    serde_json::to_value(AccountEmailVerifyResponse { identity }).map_err(|error| error.to_string())
}

async fn owner_account_github_start() -> Result<Value, String> {
    let started = openbitfun_core::service::remote_connect::account_identity::start_auth_flow()
        .await
        .map_err(|error| error.to_string())?;
    serde_json::to_value(started).map_err(|error| error.to_string())
}

async fn owner_account_github_poll(args: Value, hub: Arc<EventHub>) -> Result<Value, String> {
    use openbitfun_product_domains::account::GitHubAuthPollRequest;
    let request: GitHubAuthPollRequest = serde_json::from_value(unwrap_request(&args).clone())
        .map_err(|error| format!("invalid account_github_poll request: {error}"))?;
    let response =
        openbitfun_core::service::remote_connect::account_identity::poll_auth_flow(request)
            .await
            .map_err(|error| error.to_string())?;
    if response.status == "authorized" {
        complete_owner_sign_in(&hub).await;
    }
    serde_json::to_value(response).map_err(|error| error.to_string())
}

async fn owner_account_logout(hub: Arc<EventHub>) -> Result<Value, String> {
    let runtime = current_runtime();
    let (result, route) = if let Some(runtime) = &runtime {
        let account = runtime.account_runtime();
        let generation = account.account_context_generation();
        let result = account.logout().await.map_err(|error| error.to_string());
        let route = account
            .account_context_is_current(generation)
            .then(|| runtime.account_routing().as_ref());
        (result, route)
    } else {
        let result =
            openbitfun_core::service::remote_connect::account_identity::clear_market_credentials()
                .await;
        (result, None)
    };
    finish_owner_logout(&hub, result, route).await
}

async fn finish_owner_logout(
    hub: &EventHub,
    result: Result<(), String>,
    original_route: Option<&crate::account::CliAccountRoutingHost>,
) -> Result<Value, String> {
    if let Err(error) = result {
        // A rejected logout never reaches Core's stop_device_routing hook.
        // End this desktop session without dropping a newer account's streams.
        if let Some(route) = original_route {
            route.close_remote_desktop().await;
        }
        return Err(crate::account_guidance::account_failure_line(&error));
    }
    wake();
    hub.publish(
        "account-identity-changed",
        json!({ "status": "signed-out" }),
    );
    Ok(Value::Null)
}

async fn owner_account_update_device_alias(args: Value) -> Result<Value, String> {
    let req = unwrap_request(&args);
    let device_id = req
        .get("deviceId")
        .or_else(|| req.get("device_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "deviceId is required".to_string())?;
    let device_alias = req
        .get("deviceAlias")
        .or_else(|| req.get("device_alias"))
        .and_then(Value::as_str);
    let runtime = current_runtime().ok_or_else(|| "CLI runtime is unavailable".to_string())?;
    let (session, directory_url) = runtime
        .account_runtime()
        .read_directory_context()
        .await
        .map_err(|error| error.to_string())?;
    openbitfun_core::service::remote_connect::AccountClient::new()
        .update_device_alias(&directory_url, &session, device_id, device_alias)
        .await
        .map_err(|error| error.to_string())?;
    Ok(Value::Null)
}

async fn owner_account_delete_device(args: Value, hub: Arc<EventHub>) -> Result<Value, String> {
    let req = unwrap_request(&args);
    let target_device_id = req
        .get("targetDeviceId")
        .or_else(|| req.get("target_device_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "targetDeviceId is required".to_string())?;
    let runtime = current_runtime().ok_or_else(|| "CLI runtime is unavailable".to_string())?;
    let (session, directory_url) = runtime
        .account_runtime()
        .read_directory_context()
        .await
        .map_err(|error| error.to_string())?;
    let local_device_id =
        openbitfun_core::service::remote_connect::DeviceIdentity::from_current_machine()
            .ok()
            .map(|device| device.device_id);
    openbitfun_core::service::remote_connect::AccountClient::new()
        .delete_device(&directory_url, &session, target_device_id)
        .await
        .map_err(|error| error.to_string())?;
    if local_device_id.as_deref() == Some(target_device_id) {
        let _ = owner_account_logout(hub).await;
    }
    Ok(Value::Null)
}

async fn owner_obp_get_status() -> Result<Value, String> {
    let status = match HOST.get() {
        Some(host) => host.server.status(),
        None => openbitfun_obp::server::unavailable_status(
            "obp_unavailable: CLI OBP listener is not running",
        ),
    };
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn owner_obp_revoke_paired_client(args: Value) -> Result<Value, String> {
    let req = unwrap_request(&args);
    let client_id = req
        .get("clientId")
        .or_else(|| req.get("client_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "clientId is required".to_string())?;
    let host = HOST
        .get()
        .ok_or_else(|| "obp_unavailable: CLI OBP listener is not running".to_string())?;
    host.server.revoke(client_id)?;
    serde_json::to_value(host.server.status()).map_err(|error| error.to_string())
}

async fn owner_mesh_status() -> Result<Value, String> {
    let status = HOST
        .get()
        .and_then(|host| host.link.as_ref())
        .map(|link| link.status())
        .unwrap_or_else(|| {
            MeshStatus::new(
                openbitfun_link::MeshState::Disabled,
                Some("mesh_unavailable: CLI Link node is disabled".to_string()),
            )
        });
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn owner_mesh_list_devices() -> Result<Value, String> {
    let Some(link) = HOST.get().and_then(|host| host.link.as_ref()) else {
        return Ok(json!([]));
    };
    let status = link.status();
    let entries: Vec<Value> = status
        .peers
        .into_iter()
        .filter(|peer| openbitfun_link::handshake::valid_device_id(&peer.hostname))
        .map(|peer| {
            json!({
                "deviceId": peer.hostname,
                "name": peer.display_name,
                "virtualIp": peer.virtual_ip,
                "path": peer.path,
                "route": peer.route,
                "relayVia": peer.relay_via,
                "hops": peer.hops,
                "role": peer.role,
                "latencyMs": peer.latency_ms,
                "reachable": true,
            })
        })
        .collect();
    Ok(Value::Array(entries))
}

/// `obp_remote_command`: one `RemoteCommand` (the IM bot protocol) run by
/// the generic `RemoteServer` dispatcher on this host (the desktop's
/// `ws::mesh_verbs` does the same), answering its `RemoteResponse`.
async fn remote_command(args: Value) -> Result<Value, String> {
    let command = match args {
        Value::Object(mut object) => object.remove("command").unwrap_or(Value::Null),
        _ => Value::Null,
    };
    if command.is_null() {
        return Err(format!(
            "{OBP_REMOTE_COMMAND} needs {{\"command\": <RemoteCommand>}}"
        ));
    }
    let command: RemoteCommand = serde_json::from_value(command)
        .map_err(|error| format!("{OBP_REMOTE_COMMAND}: unreadable RemoteCommand: {error}"))?;
    match command {
        RemoteCommand::HostInvoke { .. } => Err(format!(
            "{OBP_REMOTE_COMMAND}: host_invoke is not carried here; send the product command as an OBP call"
        )),
        RemoteCommand::DeviceEvent { .. } => Err(format!(
            "{OBP_REMOTE_COMMAND}: device events are not carried here; OBP streams events"
        )),
        command => {
            let response = RemoteServer::new([0u8; 32]).dispatch(&command).await;
            serde_json::to_value(&response)
                .map_err(|error| format!("serialize RemoteResponse: {error}"))
        }
    }
}

/// What `openbitfun remote-control status` reads: the serving process's view
/// (no secrets: no network name, secret or token).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct RemoteControlStatus {
    pub(crate) pid: u32,
    pub(crate) updated_at_ms: u64,
    /// Why this process is or is not on Link (`serving`, `signed_out`,
    /// `remote_control_off`, `another_host_serves_this_device`).
    pub(crate) gate: String,
    pub(crate) state: String,
    pub(crate) reason: Option<String>,
    pub(crate) device_id: Option<String>,
    pub(crate) virtual_ip: Option<String>,
    pub(crate) obp_port: Option<u16>,
    pub(crate) peers: usize,
    pub(crate) relay_nodes: usize,
    pub(crate) account_device_connections: usize,
    pub(crate) paired_connections: usize,
    /// Online account device ids seen on Link by the serving host (including
    /// itself when Link is running).
    pub(crate) online_device_ids: Vec<String>,
}

fn online_device_ids_from_mesh(status: &MeshStatus) -> Vec<String> {
    if status.state != openbitfun_link::MeshState::Running {
        return Vec::new();
    }
    let mut ids = HashSet::new();
    if let Some(device_id) = status
        .device_id
        .as_deref()
        .filter(|id| openbitfun_link::handshake::valid_device_id(id))
    {
        ids.insert(device_id.to_string());
    }
    for peer in &status.peers {
        if !peer.role.is_controller() && openbitfun_link::handshake::valid_device_id(&peer.hostname)
        {
            ids.insert(peer.hostname.clone());
        }
    }
    let mut sorted: Vec<String> = ids.into_iter().collect();
    sorted.sort();
    sorted
}

/// Online account device ids observed via Link (either in this process or via
/// the running CLI daemon's fresh status document).
pub(crate) fn live_online_device_ids() -> HashSet<String> {
    let mut ids = HashSet::new();
    if let Some(link) = HOST.get().and_then(|host| host.link.as_ref()) {
        ids.extend(online_device_ids_from_mesh(&link.status()));
    }
    if let Some(status) = read_status() {
        if status.state == "running" {
            if let Some(device_id) = status
                .device_id
                .filter(|id| openbitfun_link::handshake::valid_device_id(id))
            {
                ids.insert(device_id);
            }
            for id in status.online_device_ids {
                if openbitfun_link::handshake::valid_device_id(&id) {
                    ids.insert(id);
                }
            }
        }
    }
    ids
}

fn write_status(
    dir: &std::path::Path,
    status: &MeshStatus,
    port: Option<u16>,
    server: &ObpServer,
    gate: &Mutex<&'static str>,
) {
    let listener = server.status();
    let document = RemoteControlStatus {
        pid: std::process::id(),
        updated_at_ms: openbitfun_obp::now_ms(),
        gate: gate.lock().unwrap_or_else(|p| p.into_inner()).to_string(),
        state: serde_json::to_value(status.state)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_default(),
        reason: status.reason.clone(),
        device_id: status.device_id.clone(),
        virtual_ip: status.virtual_ip.clone(),
        obp_port: port,
        peers: status.peers.len(),
        relay_nodes: status.relay_nodes.len(),
        account_device_connections: listener.account_device_connections,
        paired_connections: listener.paired_connections,
        online_device_ids: online_device_ids_from_mesh(status),
    };
    let Ok(bytes) = serde_json::to_vec_pretty(&document) else {
        return;
    };
    if let Err(error) =
        std::fs::create_dir_all(dir).and_then(|_| std::fs::write(dir.join(STATUS_FILE), bytes))
    {
        tracing::debug!("CLI remote control status not written: {error}");
    }
}

/// The serving process's status, when one wrote it recently.
pub(crate) fn read_status() -> Option<RemoteControlStatus> {
    let bytes = std::fs::read(host_dir()?.join(STATUS_FILE)).ok()?;
    let status: RemoteControlStatus = serde_json::from_slice(&bytes).ok()?;
    (openbitfun_obp::now_ms().saturating_sub(status.updated_at_ms) <= STATUS_FRESH_MS)
        .then_some(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn owner_logout_only_announces_success_after_retiring_the_account() {
        let hub = EventHub::new(4);
        let account = crate::account::build_account_runtime();
        let (tx, rx) = std::sync::mpsc::channel();
        account
            .routing
            .desktop_manager()
            .set_indicator_callback(Arc::new(move |_| {
                tx.send(()).unwrap();
            }));
        let raw = "network connection failed: secret-for-test";
        let error = finish_owner_logout(&hub, Err(raw.into()), Some(&account.routing))
            .await
            .unwrap_err();
        assert_eq!(error, crate::account_guidance::account_failure_line(raw));
        assert!(!error.contains("secret-for-test"));
        rx.try_recv().unwrap();
        assert_eq!(hub.last_seq(), 0);
        finish_owner_logout(&hub, Ok(()), None).await.unwrap();
        let batch = hub.events_after(0, 4);
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0].event, "account-identity-changed");
        assert_eq!(batch.events[0].payload["status"], "signed-out");
    }

    #[test]
    fn desktop_owner_survives_redial_but_changes_with_account_or_device() {
        let session = CliAccountSession {
            runtime: Weak::new(),
            gate: Arc::new(Mutex::new("starting")),
            last_identity: Mutex::new(None),
        };
        let mut identity = AccountIdentity {
            user_id: "alice".into(),
            device_id: "host".into(),
        };
        assert!(!session.owner_changed(&identity));
        let old = identity.clone();
        assert!(session.owns(&old));
        session.set_gate("signed_out"); // A directory lookup failed during a redial.
        assert!(!session.owner_changed(&identity));
        identity.user_id = "bob".into();
        assert!(session.owner_changed(&identity));
        assert!(!session.owns(&old));
        identity.device_id = "replacement".into();
        assert!(session.owner_changed(&identity));
    }

    #[test]
    fn registry_refusals_are_typed_unsupported() {
        use openbitfun_product_domains::remote_surface::{
            peer_host_verdict, PeerHostKind, PeerHostVerdict,
        };
        for command in [
            "create_miniapp",
            "account_logout",
            "lsp_open_workspace",
            "no_such_cmd",
        ] {
            let PeerHostVerdict::Refuse(refusal) = peer_host_verdict(command, PeerHostKind::Cli)
            else {
                panic!("{command} should be refused on the CLI host");
            };
            assert!(
                is_unsupported_refusal(&refusal.message(command)),
                "{command}: {}",
                refusal.message(command)
            );
        }
        assert!(!is_unsupported_refusal("boom: the command failed"));
        assert!(is_unsupported_refusal(
            "unsupported_in_native_host: something"
        ));
    }

    #[test]
    fn the_backend_advertises_the_cli_host_and_its_host_verbs() {
        let backend = CliObpBackend {
            hub: EventHub::new(8),
            data_dir: "/data".into(),
            instance: OnceLock::new(),
        };
        assert_eq!(backend.host_kind(), PeerHostKind::Cli);
        assert!(backend.is_account_device_host_verb("obp_remote_command"));
        assert!(backend.is_account_device_host_verb("dispatch_target_probe"));
        assert!(!backend.is_account_device_host_verb("peer_mode_ping"));
        assert!(!backend.is_account_device_host_verb("open_workspace"));
        // The model relay for the cloud agent (the OBP scope admits it for
        // `cloud-agent` connections only).
        assert!(backend.is_account_device_host_verb("fleet_model_start"));
        assert!(backend.serves_cloud_agent());
        assert_eq!(
            backend.mesh_capabilities(),
            ["dispatch_target_v1", "remote_command_v1", "fleet_model_v1"]
        );
        assert_eq!(backend.info()["dataDir"], "/data");
    }

    /// Both ends of a test pair share one key (the account directory would
    /// derive it from their X25519 keys).
    struct SharedKey(&'static str);

    impl MeshAuthority for SharedKey {
        fn local_device_id(&self) -> Option<String> {
            Some(self.0.to_string())
        }

        fn pair_key<'a>(&'a self, _device_id: &'a str) -> PairKeyFuture<'a> {
            Box::pin(async { Ok([5u8; 32]) })
        }
    }

    /// The serving path end to end on loopback (standing in for Link): a
    /// controller dials this host with the account-device handshake, sees a
    /// CLI host with the registry's CLI capability set, gets the registry's
    /// typed refusal for a command this host does not run, cannot reach the
    /// peer control plane, and streams this host's events.
    #[tokio::test]
    async fn controllers_drive_the_cli_host_over_obp() {
        use openbitfun_obp::client::{
            LoopbackConnector, MeshConnectOptions, MeshDialer, MeshTarget,
        };
        let dir = tempfile::tempdir().unwrap();
        let hub = EventHub::new(64);
        let backend = Arc::new(CliObpBackend {
            hub: Arc::clone(&hub),
            data_dir: dir.path().display().to_string(),
            instance: OnceLock::new(),
        });
        let mut options = ObpServerOptions::new(dir.path().join("obp"));
        options.loopback_port = 0;
        let server = ObpServer::new(backend, options).unwrap();
        server
            .start_mesh(Arc::new(SharedKey("cli-host-test")))
            .await
            .unwrap();
        let dialer = MeshDialer {
            connector: Arc::new(LoopbackConnector),
            authority: Arc::new(SharedKey("controller-test")),
        };
        let target = MeshTarget {
            device_id: "cli-host-test".into(),
            virtual_ip: std::net::Ipv4Addr::new(10, 126, 126, 9),
            port: None,
        };
        let (_, info) = dialer.locate(&target).await.unwrap();
        for capability in [
            "obp_v1",
            "mesh_v1",
            "dispatch_target_v1",
            "remote_command_v1",
        ] {
            assert!(
                info.capabilities.iter().any(|c| c == capability),
                "{capability}"
            );
        }
        let connection = dialer
            .connect(&target, MeshConnectOptions::default())
            .await
            .unwrap();
        let hello = connection.hello().clone();
        assert_eq!(hello["scope"], "account-device");
        assert_eq!(hello["hostKind"], "cli");
        let advertised: Vec<&str> = hello["hostCapabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        let expected: Vec<&str> =
            openbitfun_product_domains::remote_surface::advertised_by(PeerHostKind::Cli)
                .iter()
                .map(|capability| capability.key())
                .collect();
        assert_eq!(advertised, expected);
        assert!(advertised.contains(&"ssh_port_scoped_identity_v1"));
        assert!(advertised.contains(&"host_terminal_workspace_v1"));

        // The CLI advertises desktop control. A missing runtime must be a
        // host-state error, never the unsupported verdict for an unknown verb.
        let unavailable = connection
            .call("remote_desktop_capabilities", json!({"request": {}}))
            .await
            .unwrap_err();
        assert!(
            unavailable
                .message
                .contains("CLI peer host is not initialized"),
            "{unavailable:?}"
        );

        // The fixture doesn't start a runtime. Even here an invalid SSH call
        // must pass the host policy and fail at runtime/request validation.
        let invalid = connection.call("ssh_connect", json!({})).await.unwrap_err();
        assert_ne!(
            invalid
                .data
                .as_ref()
                .and_then(|v| v.get("kind"))
                .and_then(serde_json::Value::as_str),
            Some("unsupported")
        );
        assert!(
            !is_unsupported_refusal(&invalid.message),
            "{}",
            invalid.message
        );

        // A registry command the CLI host does not run: the registry's own
        // refusal, typed `unsupported`.
        let refused = connection
            .call("create_miniapp", json!({}))
            .await
            .unwrap_err();
        assert_eq!(refused.code, -32000);
        assert_eq!(refused.data.as_ref().unwrap()["kind"], "unsupported");
        assert!(
            refused
                .message
                .starts_with("command 'create_miniapp' is not supported on CLI peer host"),
            "{}",
            refused.message
        );
        // The peer control plane and controller-local account verbs remain
        // refused for non-owner (`account-device`) connections.
        for forbidden in ["peer_mode_ping", "account_status", "account_logout"] {
            let refused = connection.call(forbidden, json!({})).await.unwrap_err();
            assert_eq!(refused.code, -32003, "{forbidden}");
        }
        // The bot lane is admitted and answers with its own refusal text.
        let refused = connection
            .call(
                "obp_remote_command",
                json!({"command": {"cmd": "host_invoke", "command": "x", "args": {}}}),
            )
            .await
            .unwrap_err();
        assert!(refused.message.contains("host_invoke is not carried here"));

        // Owner-local dispatch handles account/mesh/OBP commands cleanly.
        let status = owner_mesh_status().await.unwrap();
        assert!(status.is_object());
        let obp = owner_obp_get_status().await.unwrap();
        assert!(obp.is_object());

        // Events this host publishes reach the controller; owner-only ones
        // do not.
        hub.publish("account://login-state", json!({"loggedIn": true}));
        hub.publish(
            "agentic://text-chunk",
            json!({"sessionId": "s", "text": "hi"}),
        );
        let event =
            tokio::time::timeout(std::time::Duration::from_secs(5), connection.next_event())
                .await
                .unwrap()
                .unwrap();
        assert_eq!(event.event, "agentic://text-chunk");
        assert_eq!(event.payload["text"], "hi");
        connection.close().await;
        server.shutdown();
    }

    #[tokio::test]
    async fn remote_commands_refuse_forms_with_their_own_obp_lane() {
        let refused = remote_command(
            json!({"command": {"cmd": "host_invoke", "command": "list_sessions", "args": {}}}),
        )
        .await
        .unwrap_err();
        assert!(
            refused.contains("host_invoke is not carried here"),
            "{refused}"
        );
        assert!(remote_command(json!({}))
            .await
            .unwrap_err()
            .contains("needs"));
        assert!(remote_command(json!({"command": {"cmd": "no_such"}}))
            .await
            .unwrap_err()
            .contains("unreadable RemoteCommand"));
    }
}
