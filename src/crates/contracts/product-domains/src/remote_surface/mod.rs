//! Product Operation Registry: the surface-neutral contract for every product
//! operation that can cross a host boundary.
//!
//! OpenBitFun has one Agent Runtime but several ways to reach it: the local Desktop
//! window, a remote SSH/Docker workspace, a Peer Device controller driving a
//! Desktop or CLI host, and detached dispatch. Each of those surfaces used to
//! keep its own hand-written table of what a command may do there (the desktop
//! remote-workspace policy table, three Peer Device deny lists, the CLI peer
//! host dispatch match, two hand-written capability objects). Nothing but
//! review kept them in agreement, and every gap became a remote-only defect.
//!
//! This module is the single owner of those facts. Hosts and generated
//! frontend artifacts derive their tables from it; contract tests prove the
//! derivations are complete. See `docs/architecture/remote-surface-contract.md`.
//!
//! The registry is behavior-light: it names operations and declares stances.
//! It does not execute anything and must not depend on any runtime crate.

mod baseline;
mod capabilities;
mod events;
pub mod fleet_routing;
mod table;

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

pub use capabilities::{advertised_by, advertises, PeerHostCapability};
pub use events::{event_stance, EventStance, OWNER_ONLY_EVENT_PREFIXES};
pub use fleet_routing::{
    fleet_entry_commands, fleet_route, fleet_routes, is_fleet_verb, owner_key_value, FleetEntity,
    FleetRoute, FleetRouting,
};

/// Wire schema version of the exported registry artifact.
pub const REMOTE_SURFACE_SCHEMA_VERSION: u32 = 1;

/// How a command behaves when the active workspace is a remote SSH/Docker
/// workspace. The serde names are the historical desktop policy names so the
/// generated `tauri-command-map.json` keeps its values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RemoteWorkspaceStance {
    /// The handler detects remote workspace paths/sessions and executes on the
    /// remote host, or is itself part of the remote workspace machinery.
    #[serde(rename = "RemoteRouted")]
    Routed,
    /// The handler explicitly rejects remote workspaces with a clear,
    /// user-visible error or gated UI state.
    #[serde(rename = "RemoteUnsupported")]
    Unsupported,
    /// The command intentionally operates on the local host regardless of
    /// workspace (windowing, tray, local browser, devtools, OS automation).
    #[serde(rename = "LocalOnly")]
    LocalOnly,
    /// Behavior does not depend on where the workspace filesystem lives.
    #[serde(rename = "WorkspaceAgnostic")]
    Agnostic,
    /// Frozen backlog; must not grow. See `baseline.rs`.
    #[serde(rename = "LegacyUnaudited")]
    Unaudited,
}

/// Whether the operation id is a registered Desktop Tauri command or a name
/// that only exists on the HostInvoke wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationSurface {
    /// Registered in the desktop `backend_commands!` list (the historic
    /// name and wire value `tauri_command` are kept for compatibility).
    TauriCommand,
    /// A CLI peer host alias kept for older controllers, or a detached
    /// dispatch target verb routed before the peer bridge.
    HostInvokeOnly,
    /// Served only by the account's cloud node (`hostKind: "cloud"`, the
    /// OpenBitFun superagent). No desktop or CLI host registers it; frontends
    /// reach it with `fleet_call {target: "cloud-…"}`, and desktop and CLI
    /// hosts answer it unsupported.
    CloudNode,
    /// Inventory record for an operation removed from command registration.
    Retired,
}

/// How Peer Device Mode treats the operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum PeerStance {
    /// The controller forwards it; the selected peer host executes it.
    Proxied,
    /// The controller keeps it local (window chrome, updater, account
    /// identity, local OS automation); every peer host refuses it.
    ControllerLocal,
    /// Peer hosts refuse it, and the controller must not run it locally
    /// either: the operation only makes sense on the machine that owns the
    /// workspace, so the controller forwards it to obtain the explicit refusal
    /// (for example `git_trust_repository`, which surfaces a manual command).
    OperatorOnly,
    /// Answered by the host before the deny check: peer control attach/detach,
    /// `peer_mode_ping`, and the detached dispatch target verbs.
    HostControlPlane,
    /// A fleet verb (`fleet_*`): answered by the fleet layer of the runtime
    /// host the client is connected through, for the owner and account-device
    /// scopes; never forwarded to another device, refused for paired clients.
    FleetEntry,
}

/// The kinds of peer host that answer HostInvoke.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerHostKind {
    Desktop,
    Cli,
    /// The account's cloud node (the OpenBitFun superagent). It answers only
    /// the rows whose `cloud_peer` is handled.
    Cloud,
}

impl PeerHostKind {
    /// The `host_type` value published by `peer_mode_ping`.
    pub const fn as_wire_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Cli => "cli",
            Self::Cloud => "cloud",
        }
    }

    /// Human-readable host name used in refusal messages.
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Cli => "CLI",
            Self::Cloud => "cloud",
        }
    }
}

/// Whether one kind of peer host can execute an operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum HostSupport {
    /// The host runs the real owner handler.
    Handled,
    /// The host refuses with a typed error carrying this reason.
    Unsupported { reason: &'static str },
    /// The host answers with an empty or no-op success because the desktop
    /// subsystem behind the command does not exist there. Each such answer is
    /// declared here so it is a reviewed contract, not an accidental gap.
    SoftEmpty { reason: &'static str },
}

impl HostSupport {
    pub const fn is_handled(self) -> bool {
        matches!(self, Self::Handled)
    }

    pub const fn is_soft_empty(self) -> bool {
        matches!(self, Self::SoftEmpty { .. })
    }

    pub const fn is_unsupported(self) -> bool {
        matches!(self, Self::Unsupported { .. })
    }
}

/// One product operation and its stance on every remote scenario.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationDefinition {
    pub id: &'static str,
    pub surface: OperationSurface,
    pub remote_workspace: RemoteWorkspaceStance,
    pub peer: PeerStance,
    pub cli_peer: HostSupport,
    /// Support on the account's cloud node. Exported only where it is
    /// handled (the `superagent_*` rows), so the artifact of every other row
    /// is unchanged.
    #[serde(skip_serializing_if = "cloud_unserved")]
    pub cloud_peer: HostSupport,
}

fn cloud_unserved(support: &HostSupport) -> bool {
    !support.is_handled()
}

/// The reason a desktop or CLI host gives for a cloud-node row.
pub const CLOUD_NODE_ONLY_REASON: &str =
    "the account's cloud node (OpenBitFun) serves this command; send it with fleet_call to the cloud target";

impl OperationDefinition {
    /// Support on a peer host of the given kind.
    ///
    /// Desktop support is derived rather than tabulated: every registered Tauri
    /// command is handled by the desktop webview bridge, while HostInvoke-only
    /// names are handled there only when they belong to the host control plane.
    pub fn host_support(&self, host: PeerHostKind) -> HostSupport {
        match host {
            PeerHostKind::Cli => self.cli_peer,
            PeerHostKind::Cloud => self.cloud_peer,
            PeerHostKind::Desktop => match (self.surface, self.peer) {
                (OperationSurface::Retired, _) => self.cli_peer,
                (OperationSurface::CloudNode, _) => HostSupport::Unsupported {
                    reason: CLOUD_NODE_ONLY_REASON,
                },
                (_, PeerStance::FleetEntry) => self.cli_peer,
                (OperationSurface::TauriCommand, _) => HostSupport::Handled,
                (OperationSurface::HostInvokeOnly, PeerStance::HostControlPlane) => {
                    HostSupport::Handled
                }
                (OperationSurface::HostInvokeOnly, _) => HostSupport::Unsupported {
                    reason: "this name is a CLI peer host alias; the desktop host registers the canonical command",
                },
            },
        }
    }

    /// Whether the controller keeps this operation local instead of
    /// forwarding it to the rendered peer.
    pub const fn is_controller_local(&self) -> bool {
        matches!(
            self.peer,
            PeerStance::ControllerLocal | PeerStance::HostControlPlane
        )
    }

    /// Whether every peer host must refuse this operation before dispatch.
    pub const fn is_refused_by_peer_hosts(&self) -> bool {
        matches!(
            self.peer,
            PeerStance::ControllerLocal | PeerStance::OperatorOnly
        )
    }
}

/// Every operation, sorted by id.
pub fn operations() -> &'static [OperationDefinition] {
    table::OPERATIONS
}

/// Look up one operation by id.
pub fn operation(id: &str) -> Option<&'static OperationDefinition> {
    let table = table::OPERATIONS;
    table
        .binary_search_by(|definition| definition.id.cmp(id))
        .ok()
        .map(|index| &table[index])
        .filter(|op| op.surface != OperationSurface::Retired)
}

/// The Peer Device stance for a command name.
pub fn peer_stance(command: &str) -> Option<PeerStance> {
    operation(command).map(|definition| definition.peer)
}

/// Registered Tauri commands the controller keeps local instead of forwarding
/// to the rendered peer. This is the single definition of the frontend
/// `LOCAL_ONLY` set.
pub fn controller_local_commands() -> impl Iterator<Item = &'static str> {
    operations()
        .iter()
        .filter(|op| op.surface == OperationSurface::TauriCommand && op.is_controller_local())
        .map(|op| op.id)
}

/// Why a peer host refuses a HostInvoke command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerRefusal {
    EmptyCommand,
    /// `ControllerLocal` and `OperatorOnly` share this refusal: the peer host
    /// never runs the command on a controller's behalf.
    ControllerLocal,
    HostUnsupported {
        host: PeerHostKind,
        reason: &'static str,
    },
    /// The name is not in this build's registry: either a command a newer
    /// controller added, or a typo. Distinct from `HostUnsupported` so a
    /// controller can tell "upgrade the peer" from "this host kind cannot".
    UnknownToHost {
        host: PeerHostKind,
    },
}

impl PeerRefusal {
    /// The user-visible error string. This is the only place these strings are
    /// produced; the frontend matches on the local-only and CLI-unsupported
    /// prefixes, so they stay byte-stable and new information is appended.
    pub fn message(&self, command: &str) -> String {
        match self {
            Self::EmptyCommand => "HostInvoke command is empty".to_string(),
            Self::ControllerLocal => {
                format!("command '{command}' is local-only and cannot run on peer")
            }
            Self::HostUnsupported { host, reason } => format!(
                "command '{command}' is not supported on {} peer host: {reason}",
                host.display_name()
            ),
            Self::UnknownToHost { host } => format!(
                "command '{command}' is unknown to this OpenBitFun {} peer host version; upgrade the peer host or check the command name",
                host.display_name()
            ),
        }
    }
}

/// The routing decision a peer host makes for one HostInvoke command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeerHostVerdict {
    /// Answer through the host control plane (detached dispatch target verbs)
    /// before any product dispatch.
    HostControlPlane,
    /// Run the product handler (or the declared soft-empty answer).
    Execute,
    Refuse(PeerRefusal),
}

/// Decide how a peer host of the given kind handles a command.
pub fn peer_host_verdict(command: &str, host: PeerHostKind) -> PeerHostVerdict {
    if command.is_empty() {
        return PeerHostVerdict::Refuse(PeerRefusal::EmptyCommand);
    }
    let Some(definition) = operation(command) else {
        return PeerHostVerdict::Refuse(PeerRefusal::UnknownToHost { host });
    };
    match definition.peer {
        PeerStance::HostControlPlane => PeerHostVerdict::HostControlPlane,
        PeerStance::ControllerLocal | PeerStance::OperatorOnly => {
            PeerHostVerdict::Refuse(PeerRefusal::ControllerLocal)
        }
        // Fleet entry verbs are answered by the OBP listener before this verdict.
        PeerStance::FleetEntry => PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported {
            host,
            reason: match definition.host_support(host) {
                HostSupport::Unsupported { reason } | HostSupport::SoftEmpty { reason } => reason,
                HostSupport::Handled => "fleet commands are answered over OBP",
            },
        }),
        PeerStance::Proxied => match definition.host_support(host) {
            HostSupport::Handled | HostSupport::SoftEmpty { .. } => PeerHostVerdict::Execute,
            HostSupport::Unsupported { reason } => {
                PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported { host, reason })
            }
        },
    }
}

/// The exported registry artifact consumed by the capability generator.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSurfaceRegistryExport {
    pub schema_version: u32,
    pub digest: String,
    pub capabilities: CapabilitiesExport,
    pub operations: Vec<OperationDefinition>,
    /// How `fleet_call` reaches each registered command (`fleet_routing`).
    pub fleet_routing: Vec<FleetRouting>,
    /// The event stance (`events::OWNER_ONLY_EVENT_PREFIXES`) for generated
    /// client routing. Filled only in [`export`], after the digest, so the
    /// stance stays outside the registry digest as `events` documents.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub owner_only_event_prefixes: Vec<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesExport {
    pub ids: Vec<&'static str>,
    pub desktop: Vec<&'static str>,
    pub cli: Vec<&'static str>,
}

fn export_without_digest() -> RemoteSurfaceRegistryExport {
    RemoteSurfaceRegistryExport {
        schema_version: REMOTE_SURFACE_SCHEMA_VERSION,
        digest: String::new(),
        capabilities: CapabilitiesExport {
            ids: PeerHostCapability::ALL.iter().map(|c| c.key()).collect(),
            desktop: advertised_by(PeerHostKind::Desktop)
                .iter()
                .map(|c| c.key())
                .collect(),
            cli: advertised_by(PeerHostKind::Cli)
                .iter()
                .map(|c| c.key())
                .collect(),
        },
        operations: operations().to_vec(),
        fleet_routing: fleet_routes().to_vec(),
        owner_only_event_prefixes: Vec::new(),
    }
}

/// FNV-1a 64-bit over the canonical JSON of the registry without its digest.
/// A content fingerprint for drift detection, not a security primitive.
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Content digest of the registry, shared by every generated projection.
pub fn digest() -> String {
    let canonical = serde_json::to_string(&export_without_digest())
        .expect("remote surface registry must serialize");
    format!("fnv1a64:{:016x}", fnv1a_64(canonical.as_bytes()))
}

/// The full export, including its digest.
pub fn export() -> RemoteSurfaceRegistryExport {
    let mut export = export_without_digest();
    export.digest = digest();
    export.owner_only_event_prefixes = OWNER_ONLY_EVENT_PREFIXES
        .iter()
        .map(|(prefix, _)| *prefix)
        .collect();
    export
}

/// The export as pretty JSON with a trailing newline, byte-identical to the
/// committed `src/generated/remote-surface-registry.json`.
pub fn export_json() -> String {
    let mut json = serde_json::to_string_pretty(&export())
        .expect("remote surface registry export must serialize");
    json.push('\n');
    json
}

/// The committed export artifact.
pub const GENERATED_REGISTRY_JSON: &str = include_str!("../generated/remote-surface-registry.json");

fn baseline_set(list: &[&'static str]) -> BTreeSet<&'static str> {
    list.iter().copied().collect()
}

/// Names still in the frozen unaudited backlog.
pub fn unaudited_backlog() -> BTreeSet<&'static str> {
    operations()
        .iter()
        .filter(|op| op.remote_workspace == RemoteWorkspaceStance::Unaudited)
        .map(|op| op.id)
        .collect()
}

/// The committed unaudited baseline (ratchet reference).
pub fn unaudited_baseline() -> BTreeSet<&'static str> {
    baseline_set(baseline::UNAUDITED_BASELINE)
}

/// Names the CLI peer host answers with a declared empty or no-op success.
pub fn soft_empty_commands() -> BTreeSet<&'static str> {
    operations()
        .iter()
        .filter(|op| op.cli_peer.is_soft_empty())
        .map(|op| op.id)
        .collect()
}

/// The committed soft-empty baseline (ratchet reference).
pub fn soft_empty_baseline() -> BTreeSet<&'static str> {
    baseline_set(baseline::SOFT_EMPTY_BASELINE)
}

/// Names the CLI peer host runs through a real product handler, excluding the
/// host control plane. The CLI host's dispatch table is checked against this.
pub fn cli_handled_commands() -> BTreeSet<&'static str> {
    operations()
        .iter()
        .filter(|op| op.cli_peer.is_handled() && op.peer != PeerStance::HostControlPlane)
        .map(|op| op.id)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn ops_with<F: Fn(&OperationDefinition) -> bool>(f: F) -> Vec<&'static str> {
        operations()
            .iter()
            .filter(|op| f(op))
            .map(|op| op.id)
            .collect()
    }

    #[test]
    fn operations_are_sorted_and_unique() {
        let ids: Vec<&str> = operations().iter().map(|op| op.id).collect();
        for window in ids.windows(2) {
            assert!(
                window[0] < window[1],
                "registry rows must be sorted by id and unique: {} then {}",
                window[0],
                window[1]
            );
        }
        assert!(
            ids.len() > 600,
            "registry looks truncated: {} rows",
            ids.len()
        );
        for id in &ids {
            assert!(
                id.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
                "operation id must be snake_case: {id}"
            );
        }
    }

    #[test]
    fn lookup_matches_linear_scan() {
        for op in operations() {
            assert_eq!(
                operation(op.id).map(|found| found.id),
                (op.surface != OperationSurface::Retired).then_some(op.id)
            );
        }
        assert!(operation("definitely_not_a_command").is_none());
        assert!(operation("").is_none());
    }

    #[test]
    fn generated_registry_json_matches_compiled_registry() {
        assert_eq!(
            GENERATED_REGISTRY_JSON,
            export_json(),
            "src/generated/remote-surface-registry.json is stale; run `pnpm run capabilities:generate`"
        );
        let parsed: Value = serde_json::from_str(GENERATED_REGISTRY_JSON).unwrap();
        assert_eq!(parsed["digest"], Value::String(digest()));
        assert_eq!(
            parsed["schemaVersion"],
            Value::from(REMOTE_SURFACE_SCHEMA_VERSION)
        );
    }

    #[test]
    fn digest_is_stable_for_same_content() {
        assert_eq!(digest(), digest());
        assert!(digest().starts_with("fnv1a64:"));
    }

    #[test]
    fn unaudited_backlog_must_not_grow() {
        let backlog = unaudited_backlog();
        let baseline = unaudited_baseline();
        let added: Vec<_> = backlog.difference(&baseline).collect();
        assert!(
            added.is_empty(),
            "new commands must ship with a real remote-workspace stance, not Unaudited: {added:?}"
        );
    }

    #[test]
    fn unaudited_baseline_must_not_retain_graduated_commands() {
        let backlog = unaudited_backlog();
        let baseline = unaudited_baseline();
        let stale: Vec<_> = baseline.difference(&backlog).collect();
        assert!(
            stale.is_empty(),
            "remove graduated commands from UNAUDITED_BASELINE so the ratchet stays tight: {stale:?}"
        );
    }

    #[test]
    fn unaudited_rows_are_registered_tauri_commands() {
        for op in operations() {
            if op.remote_workspace == RemoteWorkspaceStance::Unaudited {
                assert_eq!(
                    op.surface,
                    OperationSurface::TauriCommand,
                    "{} is HostInvoke-only and must carry an explicit stance",
                    op.id
                );
            }
        }
    }

    #[test]
    fn soft_empty_backlog_must_not_grow_or_retain_graduated_commands() {
        let live = soft_empty_commands();
        let baseline = soft_empty_baseline();
        let added: Vec<_> = live.difference(&baseline).collect();
        assert!(
            added.is_empty(),
            "a new empty CLI answer needs a reviewed reason and a baseline entry: {added:?}"
        );
        let stale: Vec<_> = baseline.difference(&live).collect();
        assert!(
            stale.is_empty(),
            "remove from SOFT_EMPTY_BASELINE: {stale:?}"
        );
    }

    #[test]
    fn controller_local_and_operator_only_rows_use_refused_cli_support() {
        for op in operations() {
            if op.is_refused_by_peer_hosts() {
                assert_eq!(
                    op.cli_peer,
                    table::REFUSED,
                    "{} is refused before dispatch; its CLI cell must be REFUSED",
                    op.id
                );
            } else {
                assert_ne!(
                    op.cli_peer,
                    table::REFUSED,
                    "{} is not refused before dispatch; REFUSED is not a real support cell",
                    op.id
                );
            }
        }
    }

    #[test]
    fn host_control_plane_rows_execute_on_both_hosts() {
        let control_plane = ops_with(|op| op.peer == PeerStance::HostControlPlane);
        assert_eq!(
            control_plane
                .iter()
                .filter(|id| id.starts_with("dispatch_target_"))
                .count(),
            // + `dispatch_target_workspace_publish` (`workspace_publish_v1`).
            17
        );
        for id in control_plane {
            let op = operation(id).unwrap();
            assert!(op.cli_peer.is_handled(), "{id} must be handled on CLI");
            assert!(
                op.host_support(PeerHostKind::Desktop).is_handled(),
                "{id} must be handled on desktop"
            );
            assert_eq!(
                peer_host_verdict(id, PeerHostKind::Cli),
                PeerHostVerdict::HostControlPlane
            );
            assert_eq!(
                peer_host_verdict(id, PeerHostKind::Desktop),
                PeerHostVerdict::HostControlPlane
            );
        }
        let dispatch_targets = ops_with(|op| op.id.starts_with("dispatch_target_"));
        for id in dispatch_targets {
            assert_eq!(
                operation(id).unwrap().peer,
                PeerStance::HostControlPlane,
                "{id} must be routed to the dispatch runner before the peer bridge"
            );
        }
    }

    #[test]
    fn controller_local_derivation_matches_known_anchors() {
        let local: BTreeSet<&str> = controller_local_commands().collect();
        for anchor in [
            "show_main_window",
            "open_file_in_external_app",
            "reveal_session_storage_directory",
            "account_login",
            "account_github_start",
            "account_github_poll",
            "account_email_start",
            "account_email_verify",
            "account_identity",
            "account_logout",
            "dispatch_submit",
            "mark_openbitfun_control_surface_ready",
        ] {
            assert!(
                local.contains(anchor),
                "{anchor} must stay controller-local"
            );
        }
        assert!(
            !local.contains("git_trust_repository"),
            "git_trust_repository is OperatorOnly: forwarded so the peer's refusal is explicit"
        );
        assert_eq!(
            operation("git_trust_repository").unwrap().peer,
            PeerStance::OperatorOnly
        );
        for op in operations() {
            if op.surface == OperationSurface::HostInvokeOnly {
                assert!(
                    !local.contains(op.id),
                    "{} is HostInvoke-only and must not enter the frontend local set",
                    op.id
                );
            }
        }
        assert!(!local.contains("start_dialog_turn"));
        assert!(!local.contains("product_control_invoke"));
    }

    #[test]
    fn refusal_messages_keep_wire_prefixes() {
        assert_eq!(
            PeerRefusal::ControllerLocal.message("account_login"),
            "command 'account_login' is local-only and cannot run on peer"
        );
        let cli = PeerRefusal::HostUnsupported {
            host: PeerHostKind::Cli,
            reason: "x",
        }
        .message("terminal_list");
        assert!(cli.starts_with("command 'terminal_list' is not supported on CLI peer host"));
        assert_eq!(
            table::CLI_NOT_IMPLEMENTED,
            HostSupport::Unsupported {
                reason: "the CLI peer host has no handler for this command"
            }
        );
        assert!(!PeerRefusal::UnknownToHost {
            host: PeerHostKind::Cli
        }
        .message("nope")
        .contains("is not supported on CLI peer host"));
        assert_eq!(
            PeerRefusal::EmptyCommand.message(""),
            "HostInvoke command is empty"
        );
    }

    #[test]
    fn verdicts_follow_the_host_order() {
        assert_eq!(
            peer_host_verdict("", PeerHostKind::Cli),
            PeerHostVerdict::Refuse(PeerRefusal::EmptyCommand)
        );
        assert_eq!(
            peer_host_verdict("account_login", PeerHostKind::Cli),
            PeerHostVerdict::Refuse(PeerRefusal::ControllerLocal)
        );
        assert_eq!(
            peer_host_verdict("git_trust_repository", PeerHostKind::Desktop),
            PeerHostVerdict::Refuse(PeerRefusal::ControllerLocal)
        );
        assert_eq!(
            peer_host_verdict("start_dialog_turn", PeerHostKind::Cli),
            PeerHostVerdict::Execute
        );
        assert_eq!(
            peer_host_verdict("start_dialog_turn", PeerHostKind::Desktop),
            PeerHostVerdict::Execute
        );
        assert_eq!(
            peer_host_verdict("list_miniapps", PeerHostKind::Cli),
            PeerHostVerdict::Execute,
            "declared soft-empty answers execute"
        );
        assert_eq!(
            peer_host_verdict("terminal_list", PeerHostKind::Cli),
            PeerHostVerdict::Execute
        );
        assert_eq!(
            peer_host_verdict("worktree_list", PeerHostKind::Cli),
            PeerHostVerdict::Execute
        );
        assert_eq!(
            peer_host_verdict("get_acp_clients", PeerHostKind::Cli),
            PeerHostVerdict::Execute
        );
        assert!(matches!(
            peer_host_verdict("create_miniapp", PeerHostKind::Cli),
            PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported {
                host: PeerHostKind::Cli,
                ..
            })
        ));
        assert!(matches!(
            peer_host_verdict("browser_control_launch", PeerHostKind::Cli),
            PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported { .. })
        ));
        assert_eq!(
            peer_host_verdict("browser_control_launch", PeerHostKind::Desktop),
            PeerHostVerdict::Execute
        );
        assert_eq!(
            peer_host_verdict("not_a_real_command", PeerHostKind::Cli),
            PeerHostVerdict::Refuse(PeerRefusal::UnknownToHost {
                host: PeerHostKind::Cli
            })
        );
    }

    #[test]
    fn every_unsupported_row_has_a_reason() {
        for op in operations() {
            if let HostSupport::Unsupported { reason } | HostSupport::SoftEmpty { reason } =
                op.cli_peer
            {
                assert!(!reason.trim().is_empty(), "{} has an empty reason", op.id);
            }
        }
    }

    #[test]
    fn fleet_verbs_are_answered_by_the_fleet_layer_not_the_relay_bridge() {
        let entry: Vec<&str> = fleet_entry_commands().collect();
        assert_eq!(entry.len(), 18, "{entry:?}");
        for id in entry {
            let op = operation(id).unwrap();
            // Registered backend commands of the desktop host.
            assert_eq!(op.surface, OperationSurface::TauriCommand, "{id}");
            assert_ne!(
                op.remote_workspace,
                RemoteWorkspaceStance::Unaudited,
                "{id}"
            );
            assert!(!op.is_controller_local(), "{id}");
            assert!(!op.is_refused_by_peer_hosts(), "{id}");
            for host in [PeerHostKind::Desktop, PeerHostKind::Cli] {
                assert!(
                    matches!(
                        peer_host_verdict(id, host),
                        PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported { .. })
                    ),
                    "{id} must be refused over the relay bridge on {host:?}"
                );
                assert!(op.host_support(host).is_unsupported(), "{id}");
            }
            assert!(!cli_handled_commands().contains(id), "{id}");
        }
        assert!(!controller_local_commands().any(|id| id.starts_with("fleet_")));
        for owner_verb in [
            "fleet_apply_update",
            "fleet_check_update",
            "fleet_digest",
            "fleet_replay",
            "fleet_blob_get",
            "fleet_blob_holders",
            "fleet_replica_digest",
            "fleet_replica_list",
            "fleet_replica_pull",
            "fleet_replica_push",
        ] {
            let op = operation(owner_verb).unwrap();
            assert_eq!(op.surface, OperationSurface::HostInvokeOnly);
            assert_eq!(
                op.peer,
                PeerStance::OperatorOnly,
                "{owner_verb} is an account-device host verb like obp_remote_command"
            );
            assert_eq!(op.remote_workspace, RemoteWorkspaceStance::Agnostic);
        }
        let parsed: Value = serde_json::from_str(&export_json()).unwrap();
        assert_eq!(
            parsed["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["id"] == "fleet_call")
                .unwrap()["peer"],
            serde_json::json!({"kind": "fleet_entry"})
        );
        assert_eq!(
            parsed["fleetRouting"].as_array().unwrap().len(),
            fleet_routes().len()
        );
    }

    #[test]
    fn superagent_rows_are_served_by_the_cloud_node_only() {
        let cloud = ops_with(|op| op.surface == OperationSurface::CloudNode);
        assert_eq!(
            cloud,
            [
                "superagent_cancel_turn",
                "superagent_delete_conversation",
                "superagent_delete_data",
                "superagent_disable",
                "superagent_enable",
                "superagent_get_conversation",
                "superagent_job_action",
                "superagent_list_conversations",
                "superagent_rename_conversation",
                "superagent_send",
                "superagent_set_model",
                "superagent_status",
            ]
        );
        for id in &cloud {
            let op = operation(id).unwrap();
            assert_eq!(op.remote_workspace, RemoteWorkspaceStance::Agnostic, "{id}");
            assert_eq!(op.peer, PeerStance::Proxied, "{id}");
            assert!(op.host_support(PeerHostKind::Cloud).is_handled(), "{id}");
            assert_eq!(
                peer_host_verdict(id, PeerHostKind::Cloud),
                PeerHostVerdict::Execute
            );
            for host in [PeerHostKind::Desktop, PeerHostKind::Cli] {
                assert_eq!(
                    peer_host_verdict(id, host),
                    PeerHostVerdict::Refuse(PeerRefusal::HostUnsupported {
                        host,
                        reason: CLOUD_NODE_ONLY_REASON,
                    }),
                    "{id} on {host:?}"
                );
            }
            assert_eq!(
                fleet_route(id),
                FleetRoute::ByTarget { reason: None },
                "{id}"
            );
            assert!(!cli_handled_commands().contains(id));
            assert!(!controller_local_commands().any(|local| local == *id));
        }
        // Every other row stays off the cloud node.
        for op in operations() {
            if op.surface != OperationSurface::CloudNode {
                assert!(
                    !op.host_support(PeerHostKind::Cloud).is_handled(),
                    "{}",
                    op.id
                );
            }
        }
        let parsed: Value = serde_json::from_str(&export_json()).unwrap();
        let rows = parsed["operations"].as_array().unwrap();
        let row = |id: &str| rows.iter().find(|op| op["id"] == id).unwrap().clone();
        assert_eq!(row("superagent_send")["surface"], "cloud_node");
        assert_eq!(row("superagent_send")["cloudPeer"]["kind"], "handled");
        assert!(row("start_dialog_turn").get("cloudPeer").is_none());
    }

    #[test]
    fn session_fork_and_whole_session_copy_run_on_both_peer_hosts() {
        for command in ["copy_session", "fork_session"] {
            let operation = operation(command).unwrap();
            assert_eq!(operation.remote_workspace, RemoteWorkspaceStance::Routed);
            assert_eq!(operation.peer, PeerStance::Proxied);
            for host in [PeerHostKind::Desktop, PeerHostKind::Cli] {
                assert_eq!(
                    peer_host_verdict(command, host),
                    PeerHostVerdict::Execute,
                    "{command} must run on {host:?}"
                );
            }
        }
    }

    #[test]
    fn remote_workspace_stance_keeps_historical_policy_names() {
        for (stance, expected) in [
            (RemoteWorkspaceStance::Routed, "RemoteRouted"),
            (RemoteWorkspaceStance::Unsupported, "RemoteUnsupported"),
            (RemoteWorkspaceStance::LocalOnly, "LocalOnly"),
            (RemoteWorkspaceStance::Agnostic, "WorkspaceAgnostic"),
            (RemoteWorkspaceStance::Unaudited, "LegacyUnaudited"),
        ] {
            assert_eq!(
                serde_json::to_value(stance).unwrap(),
                Value::String(expected.into())
            );
            let back: RemoteWorkspaceStance =
                serde_json::from_value(Value::String(expected.into())).unwrap();
            assert_eq!(back, stance);
        }
    }

    #[test]
    fn semantic_anchors_hold() {
        let stance = |id: &str| operation(id).unwrap().remote_workspace;
        assert_eq!(
            stance("get_token_usage_statistics"),
            RemoteWorkspaceStance::Agnostic
        );
        assert_eq!(
            stance("apply_external_mcp_import_command"),
            RemoteWorkspaceStance::Unsupported
        );
        assert_eq!(
            stance("get_directory_children"),
            RemoteWorkspaceStance::Routed
        );
    }
}
