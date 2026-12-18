//! Stable contracts for multi-device Remote Desktop over OpenBitFun Link
//! (managed Sunshine host + Moonlight-Web viewer sidecars).
//!
//! All shapes deserialize tolerantly (`#[serde(default)]`) so mixed 2.0 builds
//! interoperate cleanly across upgrades.

use serde::{Deserialize, Serialize};

/// Capability advertised in OBP `hello` / `/obp/mesh/info` when a host supports
/// Remote Desktop signaling and media.
pub const REMOTE_DESKTOP_CAPABILITY: &str = "remote_desktop_v1";

/// Event emitted to the controlled device's own UI (`owner` scope only) when an
/// incoming remote desktop session starts, updates, or stops.
pub const REMOTE_DESKTOP_HOST_INDICATOR_EVENT: &str = "remote-desktop://host-indicator";

/// Supported video codecs negotiated between host and viewer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum RemoteDesktopCodec {
    #[default]
    H264,
    Hevc,
    Av1,
}

impl RemoteDesktopCodec {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
            Self::Av1 => "av1",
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
    pub supports_virtual_display: bool,
    pub supports_privacy_screen: bool,
    pub supports_link_udp: bool,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
    pub active_sessions: u32,
    pub engine: String,
    pub sunshine_installed: bool,
    pub moonlight_installed: bool,
}

/// Request for `remote_desktop_capabilities`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopCapabilitiesRequest {
    pub include_displays: bool,
}

/// Session configuration sent by the viewer when opening a session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopSessionConfig {
    pub display_id: Option<String>,
    pub max_width: u32,
    pub max_height: u32,
    pub target_fps: u32,
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub enable_audio: bool,
    pub enable_clipboard: bool,
    pub privacy_screen: bool,
    pub virtual_display: bool,
    pub transport_mode: RemoteDesktopTransportMode,
    /// When `true`, viewer prefers mapping macOS Cmd <-> Windows/Linux Ctrl.
    pub swap_cmd_ctrl: bool,
}

impl Default for RemoteDesktopSessionConfig {
    fn default() -> Self {
        Self {
            display_id: None,
            max_width: 1920,
            max_height: 1080,
            target_fps: 60,
            codec: RemoteDesktopCodec::H264,
            chroma_444: false,
            enable_audio: true,
            enable_clipboard: true,
            privacy_screen: false,
            virtual_display: false,
            transport_mode: RemoteDesktopTransportMode::SunshineMoonlight,
            swap_cmd_ctrl: false,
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
    pub config: RemoteDesktopSessionConfig,
}

/// Response from `remote_desktop_open`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopOpenResponse {
    pub session_id: String,
    pub transport_mode: RemoteDesktopTransportMode,
    /// Active Sunshine base HTTP port on the host (offsets: HTTPS `-5`, WebUI `+1`, Video `+9`, Control `+10`, Audio `+11`, RTSP `+21`).
    pub sunshine_base_port: Option<u16>,
    /// Effective negotiated codec & display info.
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
    pub route_tier: RemoteDesktopRouteTier,
    pub capabilities: RemoteDesktopCapabilities,
}

/// Control action sent to an active host session (`remote_desktop_control`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
}

/// Request for `remote_desktop_control`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDesktopControlRequest {
    pub session_id: String,
    pub control: RemoteDesktopControlAction,
}

/// Response from `remote_desktop_control`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopControlResponse {
    pub ok: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Option<Vec<RemoteDesktopDisplayInfo>>,
    pub stats: Option<RemoteDesktopStats>,
    pub notice: Option<String>,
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
    pub encode_ms: f32,
    pub decode_ms: f32,
    pub frames_encoded: u64,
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
    pub config: RemoteDesktopSessionConfig,
}

/// Response from `remote_desktop_local_viewer_open`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteDesktopLocalViewerOpenResponse {
    pub viewer_id: String,
    pub session_id: String,
    /// Authenticated loopback Moonlight-Web URL (`http://127.0.0.1:<port>/api/session-login?...`)
    /// loaded inside the standalone NSH OS window `<WebView>`.
    pub viewer_url: String,
    pub transport_mode: RemoteDesktopTransportMode,
    pub route_tier: RemoteDesktopRouteTier,
    pub codec: RemoteDesktopCodec,
    pub chroma_444: bool,
    pub active_display: Option<RemoteDesktopDisplayInfo>,
    pub displays: Vec<RemoteDesktopDisplayInfo>,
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
    fn open_request_deserializes_tolerantly_with_defaults() {
        let parsed: RemoteDesktopOpenRequest = serde_json::from_str("{}").unwrap();
        assert_eq!(parsed.config.target_fps, 60);
        assert_eq!(parsed.config.codec, RemoteDesktopCodec::H264);
        assert_eq!(
            parsed.config.transport_mode,
            RemoteDesktopTransportMode::SunshineMoonlight
        );
        assert!(parsed.config.enable_clipboard);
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
    }
}
