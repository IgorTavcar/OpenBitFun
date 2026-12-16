//! Fleet routing: the verbs a runtime host answers for any client.
//!
//! - `fleet_call {target, command, args}`: decided by the phase-0 verdict
//!   (`fleet_call_verdict`). The host runs the command itself when it is the
//!   target, and otherwise makes a plain `call` with the unchanged args on
//!   its link to the target, which applies its own allowlist. The owner's
//!   result and errors come back unchanged; a refusal of the fleet layer is
//!   `"<fleet prefix>: <detail>"`.
//! - `fleet_navigator` / `fleet_prompts`: served from the index.
//! - `fleet_digest` (owner verb, `fleet_v1`): this host's own partition.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde_json::Value;

use openbitfun_product_domains::fleet::*;

use super::index::FleetIndex;
use super::sync::FleetPeerTransport;
use super::{FleetCallError, FleetFuture};

/// What the fleet layer needs from its host.
pub trait FleetBackend: Send + Sync + 'static {
    /// This host's device id; `None` while signed out (no fleet).
    fn local_device_id(&self) -> Option<String>;
    /// This host's own facts: name, host kind, version, fleet protocol,
    /// host capabilities, and whether it is the calling client's machine.
    fn local_facts(&self) -> FleetDeviceFacts;
    /// This host's digest (the owner verb `fleet_digest`).
    fn local_digest(
        &self,
        request: FleetDigestRequest,
    ) -> FleetFuture<'_, Result<FleetDigest, String>>;
    fn start_peer_update(&self, _version: String) -> FleetFuture<'_, Result<(), String>> {
        Box::pin(async { Err("Peer updates are not supported by this host".to_string()) })
    }
    fn check_peer_update(&self) -> FleetFuture<'_, Result<FleetPeerUpdateCheckResponse, String>> {
        Box::pin(async { Err("Peer update checks are not supported by this host".to_string()) })
    }

    /// Run a registry command on this host, exactly as a plain `call`.
    fn dispatch_local(
        &self,
        command: String,
        args: Value,
    ) -> FleetFuture<'_, Result<Value, FleetCallError>>;
}

/// The fleet verbs this router answers.
pub const FLEET_ROUTER_COMMANDS: &[&str] = &[
    "fleet_call",
    "fleet_digest",
    "fleet_navigator",
    "fleet_prompts",
];

/// Callback fired when a forwarded call fails on the link, so the sync layer
/// can reconcile the device's health promptly instead of waiting for anti-entropy.
pub type OnLinkFailedHook = Arc<dyn Fn(&str) + Send + Sync>;

/// Serves the fleet verbs of one host.
pub struct FleetRouter {
    backend: Arc<dyn FleetBackend>,
    index: Arc<FleetIndex>,
    peers: Arc<dyn FleetPeerTransport>,
    /// The host's device network is off (a local-only fleet): another
    /// device is never dialed, and a call aimed at one is refused as
    /// `fleet_device_offline: <id> (device_network_off)`.
    local_only: bool,
    on_link_failed: Option<OnLinkFailedHook>,
}

/// The `fleet_device_offline` reason while this host's device network is
/// off (signed out, the network switched off, still starting, or failed).
pub const DEVICE_NETWORK_OFF: &str = "device_network_off";

/// The refusal of a call aimed at `device_id` while this host's device
/// network is off.
pub fn device_network_off(device_id: String) -> FleetCallError {
    let refusal = FleetCallRefusal::DeviceOffline {
        device_id,
        reason: DEVICE_NETWORK_OFF,
    };
    FleetCallError::refusal(refusal.prefix(), refusal.message())
}

fn request_of<T: DeserializeOwned + Default>(args: &Value) -> Result<T, FleetCallError> {
    match args.get("request") {
        None | Some(Value::Null) => Ok(T::default()),
        Some(request) => serde_json::from_value(request.clone())
            .map_err(|error| FleetCallError::command(format!("invalid fleet request: {error}"))),
    }
}

fn to_value<T: serde::Serialize>(value: T) -> Result<Value, FleetCallError> {
    serde_json::to_value(value).map_err(|error| FleetCallError::command(error.to_string()))
}

impl FleetRouter {
    pub fn new(
        backend: Arc<dyn FleetBackend>,
        index: Arc<FleetIndex>,
        peers: Arc<dyn FleetPeerTransport>,
    ) -> Arc<Self> {
        Arc::new(Self {
            backend,
            index,
            peers,
            local_only: false,
            on_link_failed: None,
        })
    }

    /// Same as [`Self::new`], plus a hook fired whenever a forwarded call fails
    /// on the link so replication can probe/recover promptly.
    pub fn with_on_link_failed(
        backend: Arc<dyn FleetBackend>,
        index: Arc<FleetIndex>,
        peers: Arc<dyn FleetPeerTransport>,
        on_link_failed: OnLinkFailedHook,
    ) -> Arc<Self> {
        Arc::new(Self {
            backend,
            index,
            peers,
            local_only: false,
            on_link_failed: Some(on_link_failed),
        })
    }

    /// A router for a host whose device network is off: commands aimed at
    /// this host run here exactly as with the network on; any other target
    /// is refused with [`DEVICE_NETWORK_OFF`].
    pub fn new_local_only(
        backend: Arc<dyn FleetBackend>,
        index: Arc<FleetIndex>,
        peers: Arc<dyn FleetPeerTransport>,
    ) -> Arc<Self> {
        Arc::new(Self {
            backend,
            index,
            peers,
            local_only: true,
            on_link_failed: None,
        })
    }

    /// Whether this router serves a local-only fleet (device network off).
    pub fn is_local_only(&self) -> bool {
        self.local_only
    }

    /// The index behind this router.
    pub fn index(&self) -> &Arc<FleetIndex> {
        &self.index
    }

    /// Answer a fleet verb; `None` when `command` is not one this router
    /// serves (the host answers `fleet_events`, `fleet_subscribe`,
    /// `fleet_replay` and `fleet_ui_bundle` elsewhere).
    pub async fn handle(
        &self,
        command: &str,
        args: Value,
    ) -> Option<Result<Value, FleetCallError>> {
        let result = match command {
            "fleet_call" => match request_of::<FleetCallRequest>(&args) {
                Ok(request) => self.fleet_call(request).await,
                Err(error) => Err(error),
            },
            "fleet_navigator" => request_of::<FleetNavigatorRequest>(&args)
                .and_then(|request| to_value(self.navigator(request))),
            "fleet_prompts" => to_value(self.prompts()),
            "fleet_digest" => match request_of::<FleetDigestRequest>(&args) {
                Ok(request) => match self.digest(request).await {
                    Ok(digest) => to_value(digest),
                    Err(error) => Err(error),
                },
                Err(error) => Err(error),
            },
            _ => return None,
        };
        Some(result)
    }

    /// `fleet_navigator`.
    pub fn navigator(&self, request: FleetNavigatorRequest) -> FleetNavigator {
        self.index.navigator(request.since_revision)
    }

    /// `fleet_prompts`.
    pub fn prompts(&self) -> FleetPromptsResponse {
        self.index.prompts()
    }

    /// `fleet_digest`: this host's own partition.
    pub async fn digest(&self, request: FleetDigestRequest) -> Result<FleetDigest, FleetCallError> {
        self.backend
            .local_digest(request)
            .await
            .map_err(FleetCallError::command)
    }

    /// `fleet_call` gated by the caller's OBP [`crate::server::Scope`].
    /// Only `Owner` and `AccountDevice` may route through `fleet_call`;
    /// `CloudAgent` and `PairedClient` are always refused so the cloud agent
    /// can never execute locally under `Scope::AccountDevice` or pivot to
    /// another device over `PeerLinks`.
    pub async fn fleet_call_for_scope(
        &self,
        scope: &crate::server::Scope,
        request: FleetCallRequest,
    ) -> Result<Value, FleetCallError> {
        if !matches!(
            scope,
            crate::server::Scope::Owner | crate::server::Scope::AccountDevice { .. }
        ) {
            return Err(FleetCallError {
                code: -32003,
                message: format!(
                    "forbidden_for_scope: command 'fleet_call' is not served for scope '{}'",
                    scope.wire_name()
                ),
                data: Some(serde_json::json!({
                    "kind": "forbidden",
                    "command": "fleet_call",
                    "scope": scope.wire_name(),
                })),
            });
        }
        self.fleet_call(request).await
    }

    /// `fleet_call`.
    ///
    /// Callers must enforce OBP scope admission (`Owner` or `AccountDevice`
    /// only, never `CloudAgent`) via [`crate::server::check_command`] or
    /// [`Self::fleet_call_for_scope`] before calling this method.
    pub async fn fleet_call(&self, request: FleetCallRequest) -> Result<Value, FleetCallError> {
        let self_id = self
            .backend
            .local_device_id()
            .unwrap_or_else(|| self.index.self_device_id().to_string());
        let verdict = fleet_call_verdict(&self_id, &request, self.index.as_ref());
        if self.local_only {
            if let Some(device_id) = aimed_elsewhere(&self_id, &request, &verdict) {
                log::debug!(
                    "Fleet call refused while the device network is off: command={}",
                    request.command
                );
                return Err(device_network_off(device_id));
            }
        }
        match verdict {
            FleetCallVerdict::Local => {
                self.backend
                    .dispatch_local(request.command, request.args)
                    .await
            }
            FleetCallVerdict::Forward { target } => {
                match self
                    .peers
                    .call(&target, &request.command, request.args)
                    .await
                {
                    Ok(value) => Ok(value),
                    // The owner's own errors pass through unchanged.
                    Err(error) if !error.is_transport() => Err(error),
                    Err(error) => {
                        log::warn!(
                            "Fleet forward failed on the link: target={}, command={}, error={}",
                            target,
                            request.command,
                            error.message
                        );
                        self.index.mark_link_failed(&target, &error.message);
                        if let Some(hook) = &self.on_link_failed {
                            hook(&target);
                        }
                        let refusal = FleetCallRefusal::DeviceOffline {
                            device_id: target.clone(),
                            reason: "link_failed",
                        };
                        let mut refusal_err =
                            FleetCallError::refusal(refusal.prefix(), refusal.message());
                        refusal_err.data = Some(serde_json::json!({
                            "kind": refusal.prefix(),
                            "deviceId": target,
                            "reason": "link_failed",
                            "detail": error.message,
                        }));
                        Err(refusal_err)
                    }
                }
            }
            FleetCallVerdict::Refuse(refusal) => {
                log::debug!(
                    "Fleet call refused: command={}, prefix={}",
                    request.command,
                    refusal.prefix()
                );
                Err(FleetCallError::refusal(refusal.prefix(), refusal.message()))
            }
        }
    }
}

/// The other device a call is aimed at, for a host that cannot reach any:
/// the forward target, the unknown device a refusal names, or the given
/// target of a refused owner check. `None` when the call stays here.
fn aimed_elsewhere(
    self_id: &str,
    request: &FleetCallRequest,
    verdict: &FleetCallVerdict,
) -> Option<String> {
    match verdict {
        FleetCallVerdict::Local => None,
        FleetCallVerdict::Forward { target } => Some(target.clone()),
        FleetCallVerdict::Refuse(FleetCallRefusal::DeviceOffline { device_id, .. })
        | FleetCallVerdict::Refuse(FleetCallRefusal::DeviceOutdated { device_id }) => {
            Some(device_id.clone())
        }
        FleetCallVerdict::Refuse(FleetCallRefusal::OwnerMismatch { .. }) => request
            .target
            .as_deref()
            .filter(|target| !target.is_empty() && *target != self_id)
            .map(str::to_string),
        FleetCallVerdict::Refuse(_) => None,
    }
}
