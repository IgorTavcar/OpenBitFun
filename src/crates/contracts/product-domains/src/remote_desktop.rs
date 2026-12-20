//! Stable contracts for multi-device Remote Desktop over OpenBitFun Link
//! (negotiated media engine and independent clipboard/file channel).

use serde::{Deserialize, Serialize};

/// Capability advertised in OBP `hello` / `/obp/mesh/info` when a host supports
/// Remote Desktop signaling and media.
pub const REMOTE_DESKTOP_CAPABILITY: &str = "remote_desktop_v1";

/// Keep OS permission prompts and saved-login settings on the local device.
/// Do not forward them even for a peer to reject.
pub fn is_local_desktop_setting(command: &str) -> bool {
    matches!(
        command,
        "remote_desktop_set_unlock" | "remote_desktop_unlock_status" | "remote_desktop_local_setup"
    )
}

/// Event emitted to the controlled device's own UI (`owner` scope only) when an
/// incoming remote desktop session starts, updates, or stops.
pub const REMOTE_DESKTOP_HOST_INDICATOR_EVENT: &str = "remote-desktop://host-indicator";

/// Supported video codecs negotiated between host and viewer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum RemoteDesktopCodec {
    H264,
    #[default]
    Hevc,
    Av1,
    /// Display-only codec reported after a WebCodecs fallback.
    Jpeg,
}

impl RemoteDesktopCodec {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Av1 => "av1",
            Self::Jpeg => "jpeg",
        }
    }
}

/// Media transport mode negotiated for a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDesktopTransportMode {
    /// Sunshine host + Moonlight-Web viewer tunneled over OpenBitFun Link virtual TCP/UDP.
    #[default]
    SunshineMoonlight,
    /// Per-session Glass media helper over an authenticated Link stream.
    GlassLink,
}

/// Link route tier driving adaptive UI indicators.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDesktopRouteTier {
    DirectLan,
    DirectWan,
    RelayedPeer,
    RelayedServer,
    #[default]
    Unknown,
}

/// Information about one physical or virtual display on the controlled host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopDisplayInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f32,
    pub refresh_hz: u32,
    pub is_primary: bool,
    pub is_virtual: bool,
    pub origin_x: i32,
    pub origin_y: i32,
}

/// Bounds for a single mobile clipboard control message, including room
/// for JSON escaping and base64. Desktop streaming uses its own framing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDesktopClipboardLimits {
    pub max_image_bytes: u32,
    /// UTF-16 code units as reported by the controller's native JS string.
    pub max_text_units: u32,
}

/// Host capabilities reported before or during session setup.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopCapabilities {
    pub supported: bool,
    pub remote_control_allowed: bool,
    pub permissions_granted: bool,
    pub screen_recording_granted: bool,
    pub input_control_granted: bool,
    pub permission_reason: Option<String>,
    pub platform: String,
    pub codecs: Vec<RemoteDesktopCodec>,
    pub supports_444: bool,
    pub supports_audio: bool,
    pub supports_clipboard: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mobile_clipboard_limits: Option<RemoteDesktopClipboardLimits>,
    pub supports_virtual_display: bool,
    pub supports_privacy_screen: bool,
    pub supports_link_udp: bool,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
    pub active_sessions: u32,
    pub engine: String,
    pub sunshine_installed: bool,
    pub moonlight_installed: bool,
    /// `true` when this host can run `moonlight-web` locally and expose it over Link
    /// for mobile controllers (iOS / Android / HarmonyOS).
    pub supports_host_viewer: bool,
    /// Advertise separately. Older peers only understand the v1 transport enum.
    pub supports_glass_link: bool,
    /// Optional, session-scoped file exchange independent of automatic clipboard sync.
    pub supports_file_transfer: bool,
    /// An explicit lock of the host's current interactive login, confirmed by the OS.
    pub supports_lock_and_disconnect: bool,
    /// `true` when the user opted in to "Allow unlocking this device" with a locally stored
    /// login password on this host.
    pub allow_unlock_device: bool,
    /// `true` when the host OS currently reports an active lock screen / secure desktop.
    pub screen_locked: bool,
}

/// Request for `remote_desktop_capabilities`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopCapabilitiesRequest {
    pub include_displays: bool,
}

/// Only a deliberate action in local device settings may ask the OS for access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDesktopSetupAction {
    Check,
    RequestScreen,
    RequestInput,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDesktopLocalSetupRequest {
    pub action: RemoteDesktopSetupAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDesktopLocalSetupStatus {
    Ready,
    NeedsScreen,
    NeedsInput,
    PortalConsent,
}

fn default_bitrate_kbps() -> u32 {
    4000
}

/// Session configuration sent by the viewer when opening a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopSessionConfig {
    pub display_id: Option<String>,
    pub max_width: u32,
    pub max_height: u32,
    pub target_fps: u32,
    #[serde(default = "default_bitrate_kbps")]
    pub bitrate_kbps: u32,
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub enable_audio: bool,
    pub enable_clipboard: bool,
    pub privacy_screen: bool,
    pub virtual_display: bool,
    pub transport_mode: RemoteDesktopTransportMode,
    /// When `true`, viewer prefers mapping macOS Cmd <-> Windows/Linux Ctrl.
    pub swap_cmd_ctrl: bool,
    /// A view-only session cannot inject input, unlock, or access either clipboard.
    pub view_only: bool,
}

impl Default for RemoteDesktopSessionConfig {
    fn default() -> Self {
        Self {
            display_id: None,
            max_width: 1920,
            max_height: 1080,
            target_fps: 15,
            bitrate_kbps: default_bitrate_kbps(),
            codec: RemoteDesktopCodec::Hevc,
            chroma_444: false,
            enable_audio: true,
            enable_clipboard: true,
            privacy_screen: false,
            virtual_display: false,
            transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
            swap_cmd_ctrl: false,
            view_only: false,
        }
    }
}

/// Request for `remote_desktop_open` (sent to the controlled host via OBP / `fleet_call`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopOpenRequest {
    /// Human-readable controller device name for the controlled host's indicator banner.
    pub controller_name: Option<String>,
    /// Controller device id (for Link route monitoring on the host).
    pub controller_device_id: Option<String>,
    /// Preferred Sunshine base port slot requested by controller (`47989`, `48029`, ...).
    pub sunshine_base_port: Option<u16>,
    /// When `true` (used by mobile controllers on iOS / Android / HarmonyOS), the host also
    /// runs `moonlight-web` against its own loopback Sunshine and exposes it on Link virtual
    /// TCP port `host_viewer_port`.
    pub host_viewer: bool,
    /// A v1 peer ignores this field. Do not send a new enum variant in an offer.
    pub offer_glass_link: bool,
    pub config: RemoteDesktopSessionConfig,
}

/// Response from `remote_desktop_open`.
#[derive(Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopOpenResponse {
    pub session_id: String,
    pub transport_mode: RemoteDesktopTransportMode,
    /// Active Sunshine base HTTP port on the host (offsets: HTTPS `-5`, WebUI `+1`, Video `+9`, Control `+10`, Audio `+11`, RTSP `+21`).
    pub sunshine_base_port: Option<u16>,
    /// Link TCP endpoint for the negotiated viewer.
    pub host_viewer_port: Option<u16>,
    /// Private, session-scoped path for the controller's loopback tunnel.
    pub host_viewer_path: Option<String>,
    /// EasyTier virtual TCP port serving the full-duplex bidirectional clipboard & file transfer
    /// channel (text, PNG images, and arbitrarily large files/folders).
    pub clipboard_port: Option<u16>,
    /// Per-session secret authenticating the controller on `clipboard_port`.
    pub clipboard_token: Option<String>,
    /// `true` when the host was locked and unlocked automatically during session setup.
    pub unlocked_automatically: bool,
    /// Effective negotiated codec & display info.
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
    pub route_tier: RemoteDesktopRouteTier,
    pub capabilities: RemoteDesktopCapabilities,
}

impl std::fmt::Debug for RemoteDesktopOpenResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopOpenResponse")
            .field("session_id", &self.session_id)
            .field("transport_mode", &self.transport_mode)
            .field("sunshine_base_port", &self.sunshine_base_port)
            .field("host_viewer_port", &self.host_viewer_port)
            .field("clipboard_port", &self.clipboard_port)
            .field("has_clipboard_token", &self.clipboard_token.is_some())
            .field("unlocked_automatically", &self.unlocked_automatically)
            .field("codec", &self.codec)
            .field("route_tier", &self.route_tier)
            .finish()
    }
}

/// Control action sent to an active host session (`remote_desktop_control`).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "action")]
pub enum RemoteDesktopControlAction {
    /// Completes zero-PIN pairing against the host's loopback-only Sunshine WebUI.
    SubmitPairPin {
        pin: String,
        #[serde(default)]
        client_name: Option<String>,
    },
    /// Queries live Link route tier and session telemetry.
    GetStats,
    /// Unlocks the controlled host using its locally stored device password (only when the
    /// host has opted in to "Allow unlocking this device").
    Unlock,
    /// One explicit controller action. An ordinary close never requests a lock.
    LockAndDisconnect,
    /// Establish the mobile clipboard revision without disclosing earlier content.
    ClipboardCursor,
    /// Reads the controlled host's OS clipboard (text or PNG image) if its sequence is newer than
    /// `since_seq` (used by mobile controllers; desktop controllers stream text, images, and files
    /// over `clipboard_port`).
    GetClipboard {
        #[serde(default, rename = "sinceSeq")]
        since_seq: u64,
    },
    /// Writes UTF-8 text or an image from a mobile controller. The legacy PNG field
    /// also accepts JPEG and GIF from native phone pasteboards on a Glass Link host.
    SetClipboard {
        #[serde(default)]
        text: Option<String>,
        #[serde(default, rename = "imagePngBase64")]
        image_png_base64: Option<String>,
    },
    /// Enables or pauses bidirectional clipboard & file synchronization for this session.
    SetClipboardSync { enabled: bool },
    /// Explicit, user-initiated transfers. The target never accepts a host path.
    FileTransfer {
        #[serde(rename = "transferId")]
        transfer_id: String,
        request: RemoteDesktopFileAction,
    },
}

impl std::fmt::Debug for RemoteDesktopControlAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::SubmitPairPin { .. } => "SubmitPairPin",
            Self::GetStats => "GetStats",
            Self::Unlock => "Unlock",
            Self::LockAndDisconnect => "LockAndDisconnect",
            Self::ClipboardCursor => "ClipboardCursor",
            Self::GetClipboard { .. } => "GetClipboard",
            Self::SetClipboard { .. } => "SetClipboard",
            Self::SetClipboardSync { .. } => "SetClipboardSync",
            Self::FileTransfer { .. } => "FileTransfer",
        })
    }
}

/// A chunk is acknowledged by its absolute byte offset. An id is scoped to
/// one active desktop session. No controller-supplied path is interpreted on a peer.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum RemoteDesktopFileAction {
    Begin {
        name: String,
        total_bytes: u64,
    },
    Append {
        offset: u64,
        content_base64: String,
    },
    Publish {
        sha256: String,
    },
    /// A snapshot of files copied on the controlled desktop since attachment.
    Offer,
    Read {
        offset: u64,
        /// A zero value requests the legacy maximum.
        #[serde(default)]
        max_bytes: u32,
    },
    Release,
}

impl std::fmt::Debug for RemoteDesktopFileAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Begin { .. } => "Begin",
            Self::Append { .. } => "Append",
            Self::Publish { .. } => "Publish",
            Self::Offer => "Offer",
            Self::Read { .. } => "Read",
            Self::Release => "Release",
        })
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteDesktopFileReceipt {
    pub transfer_id: String,
    pub name: String,
    pub total_bytes: u64,
    pub next_offset: u64,
    pub complete: bool,
    /// Advertised on Begin/Offer only. Missing means one outstanding chunk.
    /// Larger windows require exact replay of every non-final chunk in flight.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_in_flight: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

impl std::fmt::Debug for RemoteDesktopFileReceipt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopFileReceipt")
            .field("next_offset", &self.next_offset)
            .field("total_bytes", &self.total_bytes)
            .field("complete", &self.complete)
            .finish_non_exhaustive()
    }
}

/// Native desktop file selection stays on the controller, even in a peer workspace.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDesktopLocalTransferRequest {
    pub viewer_id: String,
    pub operation: RemoteDesktopLocalTransferAction,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum RemoteDesktopLocalTransferAction {
    Send { paths: Vec<String> },
    Receive,
    Status,
    Pause,
    Resume,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RemoteDesktopTransferPhase {
    #[default]
    Preparing,
    Transferring,
    Paused,
    Completed,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct RemoteDesktopTransferStatus {
    pub phase: RemoteDesktopTransferPhase,
    pub name: String,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub notice: Option<String>,
    /// Controller-local only. Set by the native desktop after successfully
    /// publishing into Downloads, never populated from a peer receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_path: Option<String>,
}

impl std::fmt::Debug for RemoteDesktopTransferStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopTransferStatus")
            .field("phase", &self.phase)
            .field("total_bytes", &self.total_bytes)
            .field("transferred_bytes", &self.transferred_bytes)
            .finish_non_exhaustive()
    }
}

/// Request for `remote_desktop_control`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDesktopControlRequest {
    pub session_id: String,
    pub control: RemoteDesktopControlAction,
}

/// Response from `remote_desktop_control`.
#[derive(Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopControlResponse {
    pub ok: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Option<Vec<RemoteDesktopDisplayInfo>>,
    pub stats: Option<RemoteDesktopStats>,
    pub notice: Option<String>,
    pub clipboard_text: Option<String>,
    pub clipboard_image_png_base64: Option<String>,
    pub clipboard_seq: Option<u64>,
    pub clipboard_changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer: Option<RemoteDesktopFileReceipt>,
}

impl std::fmt::Debug for RemoteDesktopControlResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopControlResponse")
            .field("ok", &self.ok)
            .field("clipboard_seq", &self.clipboard_seq)
            .field("clipboard_changed", &self.clipboard_changed)
            .field("transfer", &self.transfer)
            .finish_non_exhaustive()
    }
}

/// Request for `remote_desktop_close`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopCloseRequest {
    pub session_id: String,
    pub reason: Option<String>,
}

/// Response from `remote_desktop_close`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopCloseResponse {
    pub closed: bool,
}

/// Live telemetry reported to the viewer HUD.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopStats {
    pub fps: f32,
    pub bitrate_kbps: u32,
    pub rtt_ms: u32,
    pub packet_loss_pct: f32,
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub width: u32,
    pub height: u32,
    pub route_tier: RemoteDesktopRouteTier,
    pub transport_mode: RemoteDesktopTransportMode,
    /// Null for older peers which did not expose the active encoder.
    pub hardware_encoder: Option<bool>,
    pub encode_ms: f32,
    pub decode_ms: f32,
    pub frames_encoded: u64,
    pub frames_presented: u64,
    pub frames_dropped: u64,
    pub target_kbps: u32,
    pub frames_skipped_idle: u64,
    pub secure_desktop_active: bool,
    pub audio_enabled: bool,
    pub privacy_screen_active: bool,
}

/// Active incoming remote desktop session summary shown on the controlled device.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopHostSessionInfo {
    pub session_id: String,
    /// Older 2.0 hosts did not distinguish observation from control.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_only: Option<bool>,
    pub controller_name: String,
    pub controller_device_id: Option<String>,
    pub started_at_ms: u64,
    pub display_name: String,
    pub transport_mode: RemoteDesktopTransportMode,
    pub route_tier: RemoteDesktopRouteTier,
    pub privacy_screen_active: bool,
}

/// Response from `remote_desktop_host_status` (`ControllerLocal`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopHostStatusResponse {
    pub active_sessions: Vec<RemoteDesktopHostSessionInfo>,
    pub remote_control_allowed: bool,
}

/// Request for `remote_desktop_local_viewer_open` (`ControllerLocal` on native Desktop).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopLocalViewerOpenRequest {
    pub target_device_id: String,
    pub target_device_name: String,
    pub offer_glass_link: bool,
    pub config: RemoteDesktopSessionConfig,
}

/// Response from `remote_desktop_local_viewer_open`.
#[derive(Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopLocalViewerOpenResponse {
    pub viewer_id: String,
    pub session_id: String,
    /// Private session URL served at the controller's loopback address.
    /// Never log the fragment or the legacy login parameters.
    pub viewer_url: String,
    pub transport_mode: RemoteDesktopTransportMode,
    pub route_tier: RemoteDesktopRouteTier,
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
    /// `true` when the controlled host was locked and unlocked automatically during connect.
    pub unlocked_automatically: bool,
    /// `true` when the controlled host allows remote unlocking during this session.
    pub allow_unlock_device: bool,
    /// `true` when the native Rust Link clipboard & file channel is active for this viewer.
    pub clipboard_channel_connected: bool,
    pub supports_file_transfer: bool,
    pub supports_lock_and_disconnect: bool,
}

impl std::fmt::Debug for RemoteDesktopLocalViewerOpenResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopLocalViewerOpenResponse")
            .field("viewer_id", &self.viewer_id)
            .field("transport_mode", &self.transport_mode)
            .field("route_tier", &self.route_tier)
            .finish_non_exhaustive()
    }
}

/// Response from `remote_desktop_unlock_status` (`ControllerLocal`).
///
/// Never exposes the stored password — only non-sensitive readiness flags.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopUnlockStatusResponse {
    /// Whether "Allow unlocking this device" is enabled (defaults to `false`).
    pub enabled: bool,
    /// Whether an encrypted local device password is currently stored on this machine.
    pub has_password: bool,
    /// Whether this OS supports remote lock-screen unlocking.
    pub supported: bool,
    /// Whether the OS unlock prerequisite is ready (e.g., macOS Screen Sharing or Windows unlock helper).
    pub helper_ready: bool,
    /// Machine-readable reason when `supported == false` or `helper_ready == false`.
    pub setup_reason: Option<String>,
    /// Local OS username that will be unlocked.
    pub username: String,
    /// Host OS identifier (`macos`, `windows`, `linux`).
    pub platform: String,
    /// Whether this device's screen is currently locked.
    pub screen_locked: bool,
}

/// Request for `remote_desktop_set_unlock` (`ControllerLocal`).
#[derive(Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopSetUnlockRequest {
    pub enabled: bool,
    /// Local OS login password/PIN. Stored strictly encrypted on this machine; cleared
    /// immediately when `enabled == false`.
    pub password: Option<String>,
    /// Optional OS account username override (defaults to current OS user).
    pub username: Option<String>,
}

impl std::fmt::Debug for RemoteDesktopSetUnlockRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteDesktopSetUnlockRequest")
            .field("enabled", &self.enabled)
            .field(
                "has_password",
                &self.password.as_ref().is_some_and(|p| !p.is_empty()),
            )
            .field("username", &self.username)
            .finish()
    }
}

/// A controller-local intent, scoped to the current native viewer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDesktopLocalPreparePasteRequest {
    pub viewer_id: String,
}

/// Request for `remote_desktop_local_viewer_close` (`ControllerLocal`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopLocalViewerCloseRequest {
    pub viewer_id: String,
}

/// Response from `remote_desktop_local_viewer_close`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopLocalViewerCloseResponse {
    pub closed: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_indicator_preserves_unknown_access_from_older_peers() {
        let mut info: RemoteDesktopHostSessionInfo =
            serde_json::from_str(r#"{"sessionId":"previous"}"#).unwrap();
        assert_eq!(info.view_only, None);
        assert!(serde_json::to_value(&info)
            .unwrap()
            .get("viewOnly")
            .is_none());
        for access in [false, true] {
            info.view_only = Some(access);
            let wire = serde_json::to_value(&info).unwrap();
            assert_eq!(wire["viewOnly"], access);
            assert_eq!(
                serde_json::from_value::<RemoteDesktopHostSessionInfo>(wire).unwrap(),
                info
            );
        }
    }

    #[test]
    fn transfer_window_is_an_optional_peer_capability() {
        let mut receipt: RemoteDesktopFileReceipt =
            serde_json::from_str(r#"{"name":"old","totalBytes":128}"#).unwrap();
        assert_eq!(receipt.max_in_flight, None);
        assert!(serde_json::to_value(&receipt)
            .unwrap()
            .get("maxInFlight")
            .is_none());
        receipt.max_in_flight = Some(3);
        let wire = serde_json::to_value(&receipt).unwrap();
        assert_eq!(wire["maxInFlight"], 3);
        assert_eq!(
            serde_json::from_value::<RemoteDesktopFileReceipt>(wire).unwrap(),
            receipt
        );
    }

    #[test]
    fn transfer_destination_is_optional_and_never_round_trips_in_peer_receipts() {
        let old: RemoteDesktopTransferStatus =
            serde_json::from_str(r#"{"phase":"completed","name":"file"}"#).unwrap();
        assert!(old.destination_path.is_none());
        assert!(serde_json::to_value(old)
            .unwrap()
            .get("destinationPath")
            .is_none());
        let mut forged = serde_json::to_value(RemoteDesktopFileReceipt::default()).unwrap();
        forged["destinationPath"] = serde_json::json!("/peer/private");
        let receipt: RemoteDesktopFileReceipt = serde_json::from_value(forged).unwrap();
        assert!(serde_json::to_value(receipt)
            .unwrap()
            .get("destinationPath")
            .is_none());
    }

    #[test]
    fn open_request_defaults_to_hevc_1080p_15fps_4mbps() {
        let parsed: RemoteDesktopOpenRequest = serde_json::from_str("{}").unwrap();
        assert!(!parsed.offer_glass_link);
        assert!(!parsed.config.view_only);
        assert_eq!(parsed.config.max_width, 1920);
        assert_eq!(parsed.config.max_height, 1080);
        assert_eq!(parsed.config.target_fps, 15);
        assert_eq!(parsed.config.bitrate_kbps, 4000);
        assert_eq!(parsed.config.codec, RemoteDesktopCodec::Hevc);
        assert_eq!(
            parsed.config.transport_mode,
            RemoteDesktopTransportMode::SunshineMoonlight
        );
        assert!(parsed.config.enable_clipboard);
    }

    #[test]
    fn glass_is_an_additive_offer_and_a_negotiated_reply() {
        let old: RemoteDesktopCapabilities =
            serde_json::from_str(r#"{"supported":true,"supportsHostViewer":true}"#).unwrap();
        assert!(!old.supports_glass_link);
        let offer = RemoteDesktopOpenRequest {
            offer_glass_link: true,
            ..Default::default()
        };
        let wire = serde_json::to_value(&offer).unwrap();
        assert_eq!(wire["offerGlassLink"], true);
        assert_eq!(wire["config"]["transportMode"], "sunshine_moonlight");
        let accepted = RemoteDesktopOpenResponse {
            transport_mode: RemoteDesktopTransportMode::GlassLink,
            host_viewer_path: Some("/#private".into()),
            clipboard_token: Some("private".into()),
            ..Default::default()
        };
        let wire = serde_json::to_value(&accepted).unwrap();
        assert_eq!(wire["transportMode"], "glass_link");
        assert_eq!(accepted, serde_json::from_value(wire).unwrap());
        assert!(!format!("{accepted:?}").contains("private"));
        let viewer = RemoteDesktopLocalViewerOpenResponse {
            viewer_url: "http://127.0.0.1:3000/#private".into(),
            ..Default::default()
        };
        assert!(!format!("{viewer:?}").contains("private"));
    }

    #[test]
    fn lock_requires_a_new_control_and_explicit_capability() {
        let caps: RemoteDesktopCapabilities =
            serde_json::from_str(r#"{"supportsGlassLink":true,"allowUnlockDevice":true}"#).unwrap();
        assert!(!caps.supports_lock_and_disconnect);
        let viewer: RemoteDesktopLocalViewerOpenResponse =
            serde_json::from_str(r#"{"allowUnlockDevice":true}"#).unwrap();
        assert!(!viewer.supports_lock_and_disconnect);
        let cmd: RemoteDesktopControlRequest =
            serde_json::from_str(r#"{"sessionId":"a","control":{"action":"lock_and_disconnect"}}"#)
                .unwrap();
        assert_eq!(cmd.control, RemoteDesktopControlAction::LockAndDisconnect);
        assert_eq!(
            serde_json::to_value(cmd).unwrap()["control"]["action"],
            "lock_and_disconnect"
        );
    }

    #[test]
    fn control_action_round_trip() {
        let req = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::SubmitPairPin {
                pin: "1234".to_string(),
                client_name: Some("Studio Mac".to_string()),
            },
        };
        let json = serde_json::to_string(&req).unwrap();
        let back: RemoteDesktopControlRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(back, req);

        let stats_req = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::GetStats,
        };
        let stats_json = serde_json::to_string(&stats_req).unwrap();
        let stats_back: RemoteDesktopControlRequest = serde_json::from_str(&stats_json).unwrap();
        assert_eq!(stats_back, stats_req);

        let unlock_req = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::Unlock,
        };
        let unlock_json = serde_json::to_string(&unlock_req).unwrap();
        let unlock_back: RemoteDesktopControlRequest = serde_json::from_str(&unlock_json).unwrap();
        assert_eq!(unlock_back, unlock_req);

        let get_clip = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::GetClipboard { since_seq: 42 },
        };
        let get_clip_json = serde_json::to_string(&get_clip).unwrap();
        let get_clip_back: RemoteDesktopControlRequest =
            serde_json::from_str(&get_clip_json).unwrap();
        assert_eq!(get_clip_back, get_clip);

        let set_clip = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::SetClipboard {
                text: Some("hello 中文".to_string()),
                image_png_base64: None,
            },
        };
        let set_clip_json = serde_json::to_string(&set_clip).unwrap();
        let set_clip_back: RemoteDesktopControlRequest =
            serde_json::from_str(&set_clip_json).unwrap();
        assert_eq!(set_clip_back, set_clip);

        let toggle_clip = RemoteDesktopControlRequest {
            session_id: "rd-1".to_string(),
            control: RemoteDesktopControlAction::SetClipboardSync { enabled: false },
        };
        let toggle_json = serde_json::to_string(&toggle_clip).unwrap();
        let toggle_back: RemoteDesktopControlRequest = serde_json::from_str(&toggle_json).unwrap();
        assert_eq!(toggle_back, toggle_clip);
    }

    #[test]
    fn sensitive_fields_are_redacted_in_debug() {
        for control in [
            RemoteDesktopControlAction::SubmitPairPin {
                pin: "fixture-secret-pin".into(),
                client_name: Some("fixture-secret-name".into()),
            },
            RemoteDesktopControlAction::SetClipboard {
                text: Some("fixture-secret-copy".into()),
                image_png_base64: Some("fixture-secret-photo".into()),
            },
        ] {
            let request = RemoteDesktopControlRequest {
                session_id: "rd-test".into(),
                control,
            };
            assert!(!format!("{request:?}").contains("fixture-secret"));
            assert!(serde_json::to_string(&request)
                .unwrap()
                .contains("fixture-secret"));
        }
        let reply = RemoteDesktopControlResponse {
            clipboard_text: Some("fixture-secret-text".into()),
            clipboard_image_png_base64: Some("fixture-secret-image".into()),
            ..Default::default()
        };
        assert!(!format!("{reply:?}").contains("fixture-secret"));
        let status = RemoteDesktopTransferStatus {
            name: "fixture-secret-filename".into(),
            destination_path: Some("fixture-secret-directory".into()),
            ..Default::default()
        };
        assert!(!format!("{status:?}").contains("fixture-secret"));
        let req = RemoteDesktopSetUnlockRequest {
            enabled: true,
            password: Some("super-secret-pass".to_string()),
            username: Some("alice".to_string()),
        };
        let debug_str = format!("{req:?}");
        assert!(!debug_str.contains("super-secret-pass"));
        assert!(debug_str.contains("has_password: true"));

        let open_resp = RemoteDesktopOpenResponse {
            session_id: "rd-1".to_string(),
            clipboard_token: Some("super-secret-clip-token".to_string()),
            ..Default::default()
        };
        let resp_debug = format!("{open_resp:?}");
        assert!(!resp_debug.contains("super-secret-clip-token"));
        assert!(resp_debug.contains("has_clipboard_token: true"));
    }
}
