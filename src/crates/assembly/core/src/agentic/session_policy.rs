//! Turn and session policy shared by every client surface.
//!
//! These rules used to live in each client (the NSH composer, mobile web, the IM
//! bot router), so two clients looking at the same session could disagree. They
//! are pure decisions here; the owners that act on them are the dialog scheduler
//! (`submit_user_message`), the desktop session commands and the bot router.

use openbitfun_config_contracts::{ChatInputDefaultModeStrategy, ChatInputSendDuringTurn};
use openbitfun_core_types::agent_identity::HarnessId;
use serde::{Deserialize, Serialize};

// ── Mid-turn send ───────────────────────────────────────────────────

/// What a user message written while a turn runs does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UserMessageRoute {
    /// Hand the running turn over to the submitted user turn at the next round boundary.
    Steer { turn_id: String },
    /// Submit as a new turn: it starts now when the session is idle, or waits
    /// in the host queue behind the running turn.
    Submit,
}

/// `app.flow_chat.send_during_turn` decides between steering and queueing; a
/// session without a running turn always gets a new turn.
pub fn resolve_user_message_route(
    policy: ChatInputSendDuringTurn,
    active_turn_id: Option<&str>,
) -> UserMessageRoute {
    match (
        policy,
        active_turn_id.map(str::trim).filter(|id| !id.is_empty()),
    ) {
        (ChatInputSendDuringTurn::Immediate, Some(turn_id)) => UserMessageRoute::Steer {
            turn_id: turn_id.to_string(),
        },
        _ => UserMessageRoute::Submit,
    }
}

// ── Mode catalog ────────────────────────────────────────────────────

/// The sole agent mode allowed for assistant workspaces.
pub const ASSISTANT_MODE_ID: &str = "Claw";

/// Prefix used to identify external ACP agents in session mode catalogs and
/// persisted `SessionMetadata.agent_type`.
pub const ACP_MODE_PREFIX: &str = "acp:";

/// Mode ids a project session is never switched to from the composer: Claw
/// belongs exclusively to assistant workspaces, and `cowork` / `multitask` /
/// `plan` are retired ids an older peer or stored preference may still name.
const INELIGIBLE_MODE_IDS: [&str; 4] = ["claw", "cowork", "multitask", "plan"];

/// One mode the host's agent registry reported, before the catalog rules.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionModeSource {
    pub id: String,
    pub name: String,
    pub description: String,
    /// `"acp"` for external ACP agents; `None` for native/built-in agents.
    pub runtime_kind: Option<String>,
    /// Underlying ACP client id (e.g. `"claude-code"`) for external ACP entries.
    pub client_id: Option<String>,
    /// Readiness state for external agents (`"ready"`, `"needs_setup"`, `"unavailable"`).
    pub availability: Option<String>,
    /// Optional host-supplied one-line status hint.
    pub status_hint: Option<String>,
}

/// The stored harness preference (`app.flow_chat`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionModePreference {
    pub strategy: Option<ChatInputDefaultModeStrategy>,
    pub default_mode_id: Option<String>,
    pub last_mode_id: Option<String>,
}

/// What the catalog knows about the session it is drawn for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionModeFacts {
    pub mode_id: String,
    /// The session already ran a turn, so its agent binding is fixed.
    pub started: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeCatalogEntry {
    pub id: String,
    pub label: String,
    pub description: String,
    /// One of the four built-in execution profiles rather than a configured or
    /// external agent.
    pub profile: bool,
    /// Whether the session can be bound to this entry now. A started session
    /// only keeps its own mode; picking another one needs a new session.
    pub switchable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub availability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeCatalog {
    pub entries: Vec<SessionModeCatalogEntry>,
    /// The mode a new session starts as, resolved from the stored preference.
    pub default_mode_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_mode_id: Option<String>,
    #[serde(default)]
    pub session_started: bool,
}

/// The built-in profile an id names, tolerating case and the retired names.
fn profile_of(id: &str) -> Option<HarnessId> {
    HarnessId::from_legacy_id(id)
}

fn is_ineligible(id: &str) -> bool {
    let key = id.trim().to_ascii_lowercase();
    INELIGIBLE_MODE_IDS.contains(&key.as_str())
}

/// Whether `id` names the assistant-only `Claw` mode (case-insensitive).
pub fn is_assistant_mode_id(id: &str) -> bool {
    id.trim().eq_ignore_ascii_case(ASSISTANT_MODE_ID)
}

/// Extracts the external ACP client id from an `acp:<client_id>` mode id.
pub fn acp_client_id_from_mode_id(id: &str) -> Option<&str> {
    let trimmed = id.trim();
    let (prefix, rest) = trimmed.split_at_checked(ACP_MODE_PREFIX.len())?;
    if prefix.eq_ignore_ascii_case(ACP_MODE_PREFIX) {
        let client_id = rest.trim();
        if !client_id.is_empty() {
            return Some(client_id);
        }
    }
    None
}

/// Whether `id` names an external ACP agent (`acp:<client_id>`).
pub fn is_acp_mode_id(id: &str) -> bool {
    acp_client_id_from_mode_id(id).is_some()
}

/// Maps an imported external session ecosystem id (e.g. `"codex"`, `"claude-code"`,
/// `"opencode"`, `"pi"`, `"deepseek-harness"`) to its built-in ACP client id when
/// native ACP continuation (`session/resume` / `session/load`) is supported.
pub fn acp_client_id_for_external_ecosystem(ecosystem_id: &str) -> Option<&'static str> {
    match ecosystem_id.trim().to_ascii_lowercase().as_str() {
        "codex" => Some("codex"),
        "claude-code" => Some("claude-code"),
        "opencode" => Some("opencode"),
        "pi" => Some("pi"),
        "deepseek-harness" => Some("dsh"),
        _ => None,
    }
}

/// Two mode ids name the same mode when they differ only by case, spacing or a
/// retired profile alias.
pub fn mode_ids_match(left: &str, right: &str) -> bool {
    canonical_mode_id(left).eq_ignore_ascii_case(&canonical_mode_id(right))
}

/// The id a mode is stored and compared under.
pub fn canonical_mode_id(id: &str) -> String {
    let trimmed = id.trim();
    if let Some(profile) = profile_of(trimmed) {
        return profile.as_str().to_string();
    }
    if is_assistant_mode_id(trimmed) {
        return ASSISTANT_MODE_ID.to_string();
    }
    trimmed.to_string()
}

/// Enforces the effective agent type for a user session created in a workspace.
/// Assistant workspaces always run as `Claw`, regardless of what a client sent.
pub fn resolve_session_agent_type_for_workspace(
    requested_agent_type: &str,
    is_assistant_workspace: bool,
) -> String {
    if is_assistant_workspace {
        ASSISTANT_MODE_ID.to_string()
    } else {
        requested_agent_type.to_string()
    }
}

/// A stored preference value the composer may start a session as, or `None`.
/// External ACP agents are explicit per-session choices and never overwrite the
/// workspace's default built-in profile.
pub fn eligible_default_mode_id(value: Option<&str>) -> Option<String> {
    let id = value?.trim();
    if id.is_empty() || is_ineligible(id) || is_acp_mode_id(id) {
        return None;
    }
    Some(canonical_mode_id(id))
}

/// Orders and filters the registry's modes the way every composer draws them:
/// the four profiles first in their own order, then the rest in host order. A
/// profile the host does not list stays out (an older host may not know it).
pub fn build_session_mode_catalog(
    rows: &[SessionModeSource],
    preference: &SessionModePreference,
    session: Option<&SessionModeFacts>,
) -> SessionModeCatalog {
    build_session_mode_catalog_for_workspace(rows, preference, session, false)
}

/// Workspace-aware mode catalog: assistant workspaces expose and default to
/// `Claw` exclusively, while project workspaces exclude `Claw` and apply the
/// stored `app.flow_chat` default preference.
pub fn build_session_mode_catalog_for_workspace(
    rows: &[SessionModeSource],
    preference: &SessionModePreference,
    session: Option<&SessionModeFacts>,
    is_assistant_workspace: bool,
) -> SessionModeCatalog {
    if is_assistant_workspace {
        let claw_row = rows.iter().find(|row| is_assistant_mode_id(&row.id));
        let label = claw_row
            .map(|row| row.name.trim())
            .filter(|name| !name.is_empty())
            .unwrap_or(ASSISTANT_MODE_ID)
            .to_string();
        let description = claw_row
            .map(|row| row.description.trim().to_string())
            .unwrap_or_default();
        let switchable = session
            .filter(|session| session.started)
            .map_or(true, |session| {
                mode_ids_match(ASSISTANT_MODE_ID, &session.mode_id)
            });
        return SessionModeCatalog {
            entries: vec![SessionModeCatalogEntry {
                id: ASSISTANT_MODE_ID.to_string(),
                label,
                description,
                profile: false,
                switchable,
                runtime_kind: None,
                client_id: None,
                availability: None,
                status_hint: None,
            }],
            default_mode_id: ASSISTANT_MODE_ID.to_string(),
            session_mode_id: session.map(|session| canonical_mode_id(&session.mode_id)),
            session_started: session.is_some_and(|session| session.started),
        };
    }

    let mut seen = std::collections::HashSet::new();
    let mut profiles: Vec<(HarnessId, SessionModeCatalogEntry)> = Vec::new();
    let mut others = Vec::new();
    let mut external_acp = Vec::new();
    for row in rows {
        let raw = row.id.trim();
        if raw.is_empty() || is_ineligible(raw) {
            continue;
        }
        let profile = profile_of(raw);
        let id = profile
            .map(|profile| profile.as_str().to_string())
            .unwrap_or_else(|| raw.to_string());
        if !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let is_acp = row.runtime_kind.as_deref() == Some("acp") || is_acp_mode_id(&id);
        let runtime_kind = if is_acp {
            Some("acp".to_string())
        } else {
            row.runtime_kind.clone()
        };
        let client_id = row
            .client_id
            .clone()
            .or_else(|| acp_client_id_from_mode_id(&id).map(str::to_string));
        let availability = row.availability.clone();
        let ready_to_bind = !matches!(
            availability.as_deref(),
            Some("needs_setup") | Some("unavailable")
        );
        let name = row.name.trim();
        let entry = SessionModeCatalogEntry {
            label: if name.is_empty() {
                id.clone()
            } else {
                name.to_string()
            },
            id,
            description: row.description.trim().to_string(),
            profile: profile.is_some(),
            switchable: ready_to_bind,
            runtime_kind,
            client_id,
            availability,
            status_hint: row
                .status_hint
                .clone()
                .filter(|hint| !hint.trim().is_empty()),
        };
        match profile {
            Some(profile) => profiles.push((profile, entry)),
            None if is_acp => external_acp.push(entry),
            None => others.push(entry),
        }
    }
    let mut entries: Vec<SessionModeCatalogEntry> = HarnessId::ALL
        .iter()
        .filter_map(|wanted| {
            profiles
                .iter()
                .find(|(profile, _)| profile == wanted)
                .map(|(_, entry)| entry.clone())
        })
        .collect();
    entries.extend(others);
    entries.extend(external_acp);

    if let Some(session) = session.filter(|session| session.started) {
        for entry in &mut entries {
            entry.switchable = mode_ids_match(&entry.id, &session.mode_id);
        }
    }

    SessionModeCatalog {
        default_mode_id: resolve_default_mode_id(&entries, preference),
        session_mode_id: session.map(|session| canonical_mode_id(&session.mode_id)),
        session_started: session.is_some_and(|session| session.started),
        entries,
    }
}

/// `fixed` reads the pinned mode, every other strategy follows the last one
/// used; a stored id the catalog no longer lists falls back to Standard.
fn resolve_default_mode_id(
    entries: &[SessionModeCatalogEntry],
    preference: &SessionModePreference,
) -> String {
    let fixed = eligible_default_mode_id(preference.default_mode_id.as_deref());
    let last = eligible_default_mode_id(preference.last_mode_id.as_deref());
    let chosen = match preference.strategy {
        Some(ChatInputDefaultModeStrategy::Fixed) => fixed.or(last),
        // A missing strategy with a stored fixed id is the legacy fixed shape.
        None if fixed.is_some() => fixed.or(last),
        _ => last.or(fixed),
    };
    let listed = |id: &str| entries.iter().any(|entry| mode_ids_match(&entry.id, id));
    match chosen {
        Some(id) if entries.is_empty() || listed(&id) => id,
        _ => HarnessId::Standard.as_str().to_string(),
    }
}

/// Why `update_session_mode` refused a rebind. The code is stable so every
/// client can recognize it without parsing prose.
pub const SESSION_MODE_LOCKED_CODE: &str = "session_mode_locked";

/// Enforces that assistant workspaces only accept `Claw`.
pub fn check_assistant_workspace_mode(
    requested_mode_id: &str,
    is_assistant_workspace: bool,
) -> Result<(), String> {
    if is_assistant_workspace && !is_assistant_mode_id(requested_mode_id) {
        return Err(format!(
            "{SESSION_MODE_LOCKED_CODE}: assistant workspaces only support {}; cannot switch to {}",
            ASSISTANT_MODE_ID,
            canonical_mode_id(requested_mode_id)
        ));
    }
    Ok(())
}

/// A session that already ran a turn keeps the mode its transcript was produced
/// under; only the same mode (any alias) is accepted.
pub fn check_session_mode_rebind(
    session: &SessionModeFacts,
    requested_mode_id: &str,
) -> Result<(), String> {
    check_session_mode_rebind_for_workspace(session, requested_mode_id, false)
}

/// Workspace-aware rebind check: assistant workspaces (and `Claw` sessions)
/// only accept `Claw`, and any started session keeps the mode its transcript
/// was produced under.
pub fn check_session_mode_rebind_for_workspace(
    session: &SessionModeFacts,
    requested_mode_id: &str,
    is_assistant_workspace: bool,
) -> Result<(), String> {
    check_assistant_workspace_mode(
        requested_mode_id,
        is_assistant_workspace || is_assistant_mode_id(&session.mode_id),
    )?;
    if !session.started || mode_ids_match(&session.mode_id, requested_mode_id) {
        return Ok(());
    }
    Err(format!(
        "{SESSION_MODE_LOCKED_CODE}: this session already started as {}; start a new session to use {}",
        canonical_mode_id(&session.mode_id),
        canonical_mode_id(requested_mode_id)
    ))
}

// ── Session commands ────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionCommandId {
    Compact,
    Prune,
    Init,
    Reload,
}

impl SessionCommandId {
    pub const ALL: [Self; 4] = [Self::Compact, Self::Prune, Self::Init, Self::Reload];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Compact => "compact",
            Self::Prune => "prune",
            Self::Init => "init",
            Self::Reload => "reload",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        let key = value.trim().trim_start_matches('/').to_ascii_lowercase();
        Self::ALL.into_iter().find(|id| id.as_str() == key)
    }

    /// Commands that start or rewrite a turn wait until the running one ends.
    pub const fn idle_only(self) -> bool {
        matches!(self, Self::Compact | Self::Prune | Self::Init)
    }

    const fn description(self) -> &'static str {
        match self {
            Self::Compact => "Summarize the conversation to free context",
            Self::Prune => "Prune context without a model call (default: keep 3 turns)",
            Self::Init => "Generate or update AGENTS.md for this workspace",
            Self::Reload => "Reload skills and project instructions",
        }
    }

    const fn args(self) -> &'static [&'static str] {
        match self {
            Self::Reload => &["skills", "instructions"],
            _ => &[],
        }
    }
}

/// One command as every surface offers it. `labelKey` is the client catalog key;
/// `description` is the English fallback for surfaces without that catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCommandDescriptor {
    pub id: SessionCommandId,
    pub command: String,
    pub label_key: String,
    pub description: String,
    pub idle_only: bool,
    /// Whether the command can run right now (idle-only commands wait for the
    /// running turn).
    pub available: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arg_hint: Option<String>,
}

/// The commands a session offers, in menu order.
pub fn session_commands(running: bool) -> Vec<SessionCommandDescriptor> {
    SessionCommandId::ALL
        .into_iter()
        .map(|id| SessionCommandDescriptor {
            id,
            command: format!("/{}", id.as_str()),
            label_key: format!("chat.slash.{}", id.as_str()),
            description: id.description().to_string(),
            idle_only: id.idle_only(),
            available: !(running && id.idle_only()),
            arg_hint: (id == SessionCommandId::Prune).then(|| "[N]".into()),
            args: id.args().iter().map(|arg| (*arg).to_string()).collect(),
        })
        .collect()
}

/// The command a whole message names (`/reload skills` included), if any.
/// Anything else, including `/compact now please`, is an ordinary message.
pub fn parse_session_command(text: &str) -> Option<(SessionCommandId, Option<String>)> {
    let trimmed = text.trim();
    let rest = trimmed.strip_prefix('/')?;
    let mut parts = rest.split_whitespace();
    let id = SessionCommandId::parse(parts.next()?)?;
    if id == SessionCommandId::Prune {
        // Claim malformed invocations too, so syntax errors never become model prompts.
        let arg = rest
            .split_once(char::is_whitespace)
            .map(|(_, arg)| arg.trim().to_owned());
        return Some((id, arg));
    }
    let arg = parts.next().map(str::to_ascii_lowercase);
    if parts.next().is_some() {
        return None;
    }
    match (&arg, id.args()) {
        (None, _) => Some((id, None)),
        (Some(arg), allowed) if allowed.contains(&arg.as_str()) => Some((id, Some(arg.clone()))),
        _ => None,
    }
}

/// Number of recent dialog turns retained by the model-free prune command.
pub fn prune_turn_count(arg: Option<&str>) -> Result<usize, &'static str> {
    let Some(value) = arg.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(3);
    };
    const USAGE: &str = "Usage: /prune [N] (N must be a non-negative integer)";
    if !value.bytes().all(|c| c.is_ascii_digit()) {
        return Err(USAGE);
    }
    value.parse().map_err(|_| USAGE)
}

// ── Unread / failed ─────────────────────────────────────────────────

/// The read state a session row shows, derived from the host's unread receipt
/// (`unread_completion`: completed / error / interrupted).
pub fn session_attention(unread_completion: Option<&str>) -> (bool, bool) {
    match unread_completion
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some("error") => (true, true),
        Some(_) => (true, false),
        None => (false, false),
    }
}

/// Clears a session's unread receipt for the user who just looked at it.
///
/// `seen_through_ms` is the newest activity the reader saw; a result that
/// settled later stays unread. A read without it acknowledges the current
/// result. Returns whether anything changed.
pub fn acknowledge_session_unread(
    metadata: &mut openbitfun_services_core::session::SessionMetadata,
    seen_through_ms: Option<u64>,
) -> bool {
    if metadata.unread_completion.is_none() {
        return false;
    }
    let target = openbitfun_services_core::session::unread_completion_target(metadata);
    let settled_at = target
        .as_ref()
        .and_then(|turn| turn.end_time)
        .or(metadata.last_finished_at);
    let acknowledged = match (seen_through_ms, settled_at) {
        (None, _) => true,
        (Some(seen), Some(settled)) => seen >= settled,
        // Without a settle time the reader cannot prove it saw this result.
        (Some(_), None) => false,
    };
    if !acknowledged {
        return false;
    }
    metadata.unread_completion = None;
    if let Some(object) = metadata
        .custom_metadata
        .as_mut()
        .and_then(serde_json::Value::as_object_mut)
    {
        object.remove("unreadCompletionTarget");
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(id: &str, name: &str) -> SessionModeSource {
        SessionModeSource {
            id: id.into(),
            name: name.into(),
            description: String::new(),
            ..Default::default()
        }
    }

    #[test]
    fn mid_turn_route_follows_the_stored_policy() {
        assert_eq!(
            resolve_user_message_route(ChatInputSendDuringTurn::Immediate, Some("turn-1")),
            UserMessageRoute::Steer {
                turn_id: "turn-1".into()
            }
        );
        assert_eq!(
            resolve_user_message_route(ChatInputSendDuringTurn::Queue, Some("turn-1")),
            UserMessageRoute::Submit
        );
        assert_eq!(
            resolve_user_message_route(ChatInputSendDuringTurn::Immediate, None),
            UserMessageRoute::Submit
        );
        assert_eq!(
            resolve_user_message_route(ChatInputSendDuringTurn::Immediate, Some("  ")),
            UserMessageRoute::Submit
        );
    }

    #[test]
    fn catalog_orders_profiles_first_and_drops_ineligible_and_duplicate_ids() {
        let rows = vec![
            source("my-agent", "Mine"),
            source("Ultra", "Ultimate"),
            source("claw", "Claw"),
            source("agentic", ""),
            source("Plan", "Plan"),
            source("minimal", "Minimal"),
            source("MY-AGENT", "Duplicate"),
            source("multitask", "Old"),
            source("Cowork", "Retired"),
        ];
        let catalog = build_session_mode_catalog(&rows, &Default::default(), None);
        let ids: Vec<_> = catalog
            .entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect();
        assert_eq!(ids, ["Minimal", "Standard", "Ultimate", "my-agent"]);
        assert_eq!(catalog.entries[1].label, "Standard");
        assert!(catalog.entries[0].profile);
        assert!(!catalog.entries[3].profile);
        assert!(catalog.entries.iter().all(|entry| entry.switchable));
        assert_eq!(catalog.default_mode_id, "Standard");
        assert!(!catalog.session_started);
    }

    #[test]
    fn catalog_default_honours_strategy_aliases_and_membership() {
        let rows = vec![
            source("Standard", "Standard"),
            source("Ultimate", "Ultimate"),
            source("custom", "Custom"),
        ];
        let follow_last = SessionModePreference {
            strategy: Some(ChatInputDefaultModeStrategy::FollowLast),
            default_mode_id: Some("custom".into()),
            last_mode_id: Some("ultra".into()),
        };
        assert_eq!(
            build_session_mode_catalog(&rows, &follow_last, None).default_mode_id,
            "Ultimate"
        );
        let fixed = SessionModePreference {
            strategy: Some(ChatInputDefaultModeStrategy::Fixed),
            ..follow_last.clone()
        };
        assert_eq!(
            build_session_mode_catalog(&rows, &fixed, None).default_mode_id,
            "custom"
        );
        // Legacy shape: no strategy but a pinned id stays fixed.
        let legacy = SessionModePreference {
            strategy: None,
            ..follow_last.clone()
        };
        assert_eq!(
            build_session_mode_catalog(&rows, &legacy, None).default_mode_id,
            "custom"
        );
        // An ineligible or unlisted stored id falls back to Standard.
        let stale = SessionModePreference {
            strategy: None,
            default_mode_id: None,
            last_mode_id: Some("plan".into()),
        };
        assert_eq!(
            build_session_mode_catalog(&rows, &stale, None).default_mode_id,
            "Standard"
        );
        let gone = SessionModePreference {
            last_mode_id: Some("removed-agent".into()),
            ..stale
        };
        assert_eq!(
            build_session_mode_catalog(&rows, &gone, None).default_mode_id,
            "Standard"
        );
    }

    #[test]
    fn started_session_only_keeps_its_own_mode_switchable() {
        let rows = vec![
            source("Standard", ""),
            source("Ultimate", ""),
            source("custom", ""),
        ];
        let session = SessionModeFacts {
            mode_id: "agentic".into(),
            started: true,
        };
        let catalog = build_session_mode_catalog(&rows, &Default::default(), Some(&session));
        let switchable: Vec<_> = catalog
            .entries
            .iter()
            .map(|entry| (entry.id.as_str(), entry.switchable))
            .collect();
        assert_eq!(
            switchable,
            [("Standard", true), ("Ultimate", false), ("custom", false)]
        );
        assert_eq!(catalog.session_mode_id.as_deref(), Some("Standard"));
        assert!(catalog.session_started);

        let fresh = SessionModeFacts {
            mode_id: "Standard".into(),
            started: false,
        };
        let catalog = build_session_mode_catalog(&rows, &Default::default(), Some(&fresh));
        assert!(catalog.entries.iter().all(|entry| entry.switchable));
    }

    #[test]
    fn rebind_is_refused_with_a_stable_code_once_started() {
        let started = SessionModeFacts {
            mode_id: "Standard".into(),
            started: true,
        };
        assert!(check_session_mode_rebind(&started, "agentic").is_ok());
        let error = check_session_mode_rebind(&started, "Ultimate").unwrap_err();
        assert!(error.starts_with(SESSION_MODE_LOCKED_CODE), "{error}");
        let fresh = SessionModeFacts {
            mode_id: "Standard".into(),
            started: false,
        };
        assert!(check_session_mode_rebind(&fresh, "Ultimate").is_ok());
    }

    #[test]
    fn assistant_workspace_catalog_contains_only_claw_and_ignores_project_preferences() {
        let rows = vec![
            source("Minimal", "Minimal"),
            source("Standard", "Standard"),
            source("Ultimate", "Ultimate"),
            SessionModeSource {
                id: "Claw".into(),
                name: "Claw".into(),
                description: "Personal assistant for daily tasks".into(),
                ..Default::default()
            },
            source("custom-agent", "Custom Agent"),
        ];
        let preference = SessionModePreference {
            strategy: Some(ChatInputDefaultModeStrategy::Fixed),
            default_mode_id: Some("Ultimate".into()),
            last_mode_id: Some("Creative".into()),
        };

        let catalog = build_session_mode_catalog_for_workspace(&rows, &preference, None, true);
        assert_eq!(catalog.default_mode_id, ASSISTANT_MODE_ID);
        assert_eq!(catalog.entries.len(), 1);
        assert_eq!(
            catalog.entries[0],
            SessionModeCatalogEntry {
                id: ASSISTANT_MODE_ID.into(),
                label: "Claw".into(),
                description: "Personal assistant for daily tasks".into(),
                profile: false,
                switchable: true,
                runtime_kind: None,
                client_id: None,
                availability: None,
                status_hint: None,
            }
        );

        // Even when the host registry omits the Claw row, assistant workspaces
        // still expose only Claw with a clean fallback entry.
        let fallback = build_session_mode_catalog_for_workspace(
            &[source("Standard", "Standard")],
            &preference,
            None,
            true,
        );
        assert_eq!(fallback.default_mode_id, ASSISTANT_MODE_ID);
        assert_eq!(fallback.entries.len(), 1);
        assert_eq!(fallback.entries[0].id, ASSISTANT_MODE_ID);
        assert_eq!(fallback.entries[0].label, "Claw");
        assert_eq!(fallback.entries[0].description, "");
        assert!(!fallback.entries[0].profile);
        assert!(fallback.entries[0].switchable);

        // Claw never pollutes project workspace defaults.
        assert_eq!(eligible_default_mode_id(Some("claw")), None);
        assert_eq!(eligible_default_mode_id(Some("Claw")), None);
        assert_eq!(
            resolve_session_agent_type_for_workspace("Standard", true),
            ASSISTANT_MODE_ID
        );
        assert_eq!(
            resolve_session_agent_type_for_workspace("Creative", false),
            "Creative"
        );
    }

    #[test]
    fn assistant_workspace_and_claw_sessions_refuse_non_claw_rebind() {
        let fresh_claw = SessionModeFacts {
            mode_id: "Claw".into(),
            started: false,
        };
        assert!(check_session_mode_rebind_for_workspace(&fresh_claw, "claw", true).is_ok());
        assert!(check_session_mode_rebind_for_workspace(&fresh_claw, "Claw", true).is_ok());
        let err =
            check_session_mode_rebind_for_workspace(&fresh_claw, "Standard", true).unwrap_err();
        assert!(err.starts_with(SESSION_MODE_LOCKED_CODE), "{err}");

        // Even when workspace flag is false, a Claw session refuses non-Claw rebind.
        let err = check_session_mode_rebind(&fresh_claw, "Ultimate").unwrap_err();
        assert!(err.starts_with(SESSION_MODE_LOCKED_CODE), "{err}");

        // An unstarted legacy assistant session can be normalized to Claw,
        // while a started legacy session remains locked to its transcript mode.
        let fresh_legacy = SessionModeFacts {
            mode_id: "Standard".into(),
            started: false,
        };
        assert!(check_session_mode_rebind_for_workspace(&fresh_legacy, "Claw", true).is_ok());
        let err =
            check_session_mode_rebind_for_workspace(&fresh_legacy, "Ultimate", true).unwrap_err();
        assert!(err.starts_with(SESSION_MODE_LOCKED_CODE), "{err}");

        let started_legacy = SessionModeFacts {
            mode_id: "Standard".into(),
            started: true,
        };
        let err =
            check_session_mode_rebind_for_workspace(&started_legacy, "Claw", true).unwrap_err();
        assert!(err.starts_with(SESSION_MODE_LOCKED_CODE), "{err}");

        let catalog = build_session_mode_catalog_for_workspace(
            &[source("Claw", "Claw")],
            &Default::default(),
            Some(&started_legacy),
            true,
        );
        assert_eq!(catalog.entries.len(), 1);
        assert!(!catalog.entries[0].switchable);
    }

    #[test]
    fn prune_arguments_belong_to_the_command_even_when_invalid() {
        assert_eq!(prune_turn_count(None), Ok(3));
        assert_eq!(prune_turn_count(Some("0")), Ok(0));
        for arg in ["-1", "1.5", "two", "3 2", "999999999999999999999999999"] {
            let (id, raw) = parse_session_command(&format!("/prune {arg}")).unwrap();
            assert_eq!(id, SessionCommandId::Prune);
            assert!(prune_turn_count(raw.as_deref()).is_err());
        }
    }

    #[test]
    fn session_commands_parse_and_gate_on_running_turns() {
        assert_eq!(
            parse_session_command("/compact"),
            Some((SessionCommandId::Compact, None))
        );
        assert_eq!(
            parse_session_command(" /Reload Skills "),
            Some((SessionCommandId::Reload, Some("skills".into())))
        );
        assert_eq!(parse_session_command("/reload everything"), None);
        assert_eq!(parse_session_command("/compact now please"), None);
        assert_eq!(parse_session_command("compact"), None);
        assert_eq!(parse_session_command("/menu"), None);

        let idle: Vec<_> = session_commands(false)
            .into_iter()
            .map(|command| (command.command, command.available))
            .collect();
        assert_eq!(
            idle,
            [
                ("/compact".to_string(), true),
                ("/prune".to_string(), true),
                ("/init".to_string(), true),
                ("/reload".to_string(), true)
            ]
        );
        let running: Vec<_> = session_commands(true)
            .into_iter()
            .map(|command| command.available)
            .collect();
        assert_eq!(running, [false, false, false, true]);
        let wire = serde_json::to_value(&session_commands(false)[3]).unwrap();
        assert_eq!(wire["id"], "reload");
        assert_eq!(wire["labelKey"], "chat.slash.reload");
        assert_eq!(wire["args"], serde_json::json!(["skills", "instructions"]));
    }

    #[test]
    fn attention_reads_the_host_unread_receipt() {
        assert_eq!(session_attention(None), (false, false));
        assert_eq!(session_attention(Some("completed")), (true, false));
        assert_eq!(session_attention(Some("interrupted")), (true, false));
        assert_eq!(session_attention(Some("error")), (true, true));
        assert_eq!(session_attention(Some("")), (false, false));
    }

    fn unread_metadata(
        end_time: Option<u64>,
    ) -> openbitfun_services_core::session::SessionMetadata {
        let mut metadata: openbitfun_services_core::session::SessionMetadata =
            serde_json::from_value(serde_json::json!({
                "sessionId": "s", "sessionName": "S", "agentType": "Standard",
                "modelName": "m", "createdAt": 1, "lastActiveAt": 2, "turnCount": 1,
                "messageCount": 2, "toolCallCount": 0, "status": "active",
                "unreadCompletion": "error",
                "customMetadata": {"unreadCompletionTarget": {
                    "turnId": "t1", "turnIndex": 0, "status": "error"
                }}
            }))
            .unwrap();
        if let Some(end) = end_time {
            metadata.custom_metadata.as_mut().unwrap()["unreadCompletionTarget"]["endTime"] =
                serde_json::json!(end);
        }
        metadata
    }

    #[test]
    fn seen_marks_acknowledge_only_results_the_reader_saw() {
        let mut metadata = unread_metadata(Some(1_000));
        assert!(!acknowledge_session_unread(&mut metadata, Some(999)));
        assert_eq!(metadata.unread_completion.as_deref(), Some("error"));
        assert!(acknowledge_session_unread(&mut metadata, Some(1_000)));
        assert_eq!(metadata.unread_completion, None);
        assert!(metadata.custom_metadata.as_ref().unwrap()["unreadCompletionTarget"].is_null());
        assert!(!acknowledge_session_unread(&mut metadata, None));

        // A live read acknowledges the current result; a migrated mark without
        // a settle time to compare with leaves it unread.
        let mut live = unread_metadata(None);
        assert!(!acknowledge_session_unread(&mut live, Some(u64::MAX)));
        assert!(acknowledge_session_unread(&mut live, None));
    }

    #[test]
    fn acp_agent_lookup_accepts_unicode_in_native_and_external_ids() {
        assert_eq!(acp_client_id_from_mode_id("设计"), None);
        assert_eq!(acp_client_id_from_mode_id(" ACP:设计 "), Some("设计"));
        assert_eq!(acp_client_id_from_mode_id("acp:"), None);
    }

    #[test]
    fn acp_entries_group_after_native_modes_respect_readiness_and_never_pollute_defaults() {
        let rows = vec![
            SessionModeSource {
                id: "acp:claude-code".into(),
                name: "Claude Code".into(),
                description: "npx --yes @agentclientprotocol/claude-agent-acp@latest".into(),
                runtime_kind: Some("acp".into()),
                client_id: Some("claude-code".into()),
                availability: Some("ready".into()),
                status_hint: Some("runnable".into()),
            },
            SessionModeSource {
                id: "acp:pi".into(),
                name: "Pi".into(),
                description: "npx --yes pi-acp@0.0.35".into(),
                runtime_kind: Some("acp".into()),
                client_id: Some("pi".into()),
                availability: Some("needs_setup".into()),
                status_hint: Some("missing pi-acp".into()),
            },
            source("Standard", "Standard"),
            source("custom-native", "Custom Native"),
        ];
        let pref = SessionModePreference {
            strategy: Some(ChatInputDefaultModeStrategy::FollowLast),
            default_mode_id: None,
            last_mode_id: Some("acp:claude-code".into()),
        };

        // Project workspace: profiles -> custom native -> external ACP.
        let catalog = build_session_mode_catalog_for_workspace(&rows, &pref, None, false);
        let ids: Vec<_> = catalog.entries.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            ids,
            ["Standard", "custom-native", "acp:claude-code", "acp:pi"]
        );
        // External ACP never overwrites default new-session mode.
        assert_eq!(catalog.default_mode_id, "Standard");
        assert_eq!(eligible_default_mode_id(Some("acp:claude-code")), None);
        assert_eq!(
            acp_client_id_from_mode_id("acp:claude-code"),
            Some("claude-code")
        );
        assert!(catalog.entries[2].switchable);
        assert_eq!(catalog.entries[2].runtime_kind.as_deref(), Some("acp"));
        assert_eq!(catalog.entries[2].client_id.as_deref(), Some("claude-code"));
        assert_eq!(catalog.entries[2].availability.as_deref(), Some("ready"));
        assert!(!catalog.entries[3].switchable);
        assert_eq!(
            catalog.entries[3].availability.as_deref(),
            Some("needs_setup")
        );

        // Started ACP session locks to its own ACP agent.
        let started_acp = SessionModeFacts {
            mode_id: "acp:claude-code".into(),
            started: true,
        };
        let locked =
            build_session_mode_catalog_for_workspace(&rows, &pref, Some(&started_acp), false);
        let switchable: Vec<_> = locked
            .entries
            .iter()
            .map(|e| (e.id.as_str(), e.switchable))
            .collect();
        assert_eq!(
            switchable,
            [
                ("Standard", false),
                ("custom-native", false),
                ("acp:claude-code", true),
                ("acp:pi", false)
            ]
        );

        // Assistant workspace excludes external ACP completely.
        let assistant = build_session_mode_catalog_for_workspace(&rows, &pref, None, true);
        assert_eq!(assistant.entries.len(), 1);
        assert_eq!(assistant.entries[0].id, ASSISTANT_MODE_ID);

        assert_eq!(acp_client_id_for_external_ecosystem("codex"), Some("codex"));
        assert_eq!(
            acp_client_id_for_external_ecosystem("claude-code"),
            Some("claude-code")
        );
        assert_eq!(
            acp_client_id_for_external_ecosystem("opencode"),
            Some("opencode")
        );
        assert_eq!(acp_client_id_for_external_ecosystem("pi"), Some("pi"));
        assert_eq!(
            acp_client_id_for_external_ecosystem("deepseek-harness"),
            Some("dsh")
        );
        assert_eq!(acp_client_id_for_external_ecosystem("cursor"), None);
        assert_eq!(acp_client_id_for_external_ecosystem("zcode"), None);
    }
}
