//! Private, versioned pipe protocol. Only the media binary links native capture libraries.
//! The parent owns all authority, discovery, clipboard, file and device operations.

use serde::{Deserialize, Serialize};

pub const PROTOCOL: u8 = 2;
pub const TOKEN_LEN: usize = 64;
pub const VIEWER_DIR: &str = "viewer";
/// Only these fixed files may be read from the packaged viewer directory.
pub const VIEWER_FILES: &[&str] = &[
    "index.html",
    "viewer.css",
    "viewer.js",
    "proto.js",
    "video-stream.js",
    "input.js",
    "keymap.js",
    "scroll.js",
    "audio-worklet.js",
    "sound.js",
    "controls.js",
];

/// Passive preflight, without capture or permission prompts.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub protocol: u8,
    pub input: bool,
    pub screen: bool,
    pub portal: bool,
    pub hevc: bool,
}

/// Delivered exclusively on a new subprocess's stdin. Never log or derive Debug for this.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub protocol: u8,
    pub token: String,
    pub viewer_dir: std::path::PathBuf,
    pub display_id: Option<u32>,
    pub max_width: u32,
    pub max_height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub prefer_hevc: bool,
    pub audio: bool,
    pub view_only: bool,
    pub swap_cmd_ctrl: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Display {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub scale: f32,
    pub primary: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Telemetry {
    pub fps: f32,
    pub bitrate_kbps: u32,
    pub target_kbps: u32,
    pub rtt_ms: u32,
    pub width: u32,
    pub height: u32,
    pub encode_ms: f32,
    pub decode_ms: f32,
    pub frames_encoded: u64,
    pub frames_presented: u64,
    pub frames_dropped: u64,
    pub codec: String,
    pub hardware_encoder: bool,
    pub audio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Ready {
        port: u16,
        protocol: u8,
        input: bool,
        hevc: bool,
    },
    Layout {
        active: u32,
        displays: Vec<Display>,
    },
    Stats {
        stats: Telemetry,
    },
    Detached,
    Error {
        code: String,
    },
}
