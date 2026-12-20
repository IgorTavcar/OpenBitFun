//! The only HTTP routes are a fixed set of viewer assets and a single session socket.
use std::collections::HashMap;
use std::io::Write;
use std::net::SocketAddrV4;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Result};
use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use flate2::{write::GzEncoder, Compression};
use openbitfun_rd_stream::{Event, PROTOCOL};
use serde::Deserialize;
use subtle::ConstantTimeEq;

use crate::{emit, session, Host};

struct Asset {
    plain: Bytes,
    gzip: Bytes,
}

pub(crate) struct Assets(HashMap<&'static str, Asset>);

impl Assets {
    pub(crate) fn load(root: &Path) -> Result<Self> {
        ensure!(root.is_absolute());
        let mut assets = HashMap::new();
        for &name in openbitfun_rd_stream::VIEWER_FILES {
            let bytes = std::fs::read(root.join(name))?;
            ensure!(!bytes.is_empty() && bytes.len() <= 512 * 1024);
            // Static assets contain no session data. Compute once at launch
            // so the viewer needs no extra round trips for content negotiation.
            let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
            gzip.write_all(&bytes)?;
            assets.insert(
                name,
                Asset {
                    plain: bytes.into(),
                    gzip: gzip.finish()?.into(),
                },
            );
        }
        Ok(Self(assets))
    }
}

pub(crate) fn routes(host: Arc<Host>) -> Router {
    Router::new()
        .route("/", get(asset))
        .route("/{asset}", get(asset))
        .route("/stream", get(upgrade))
        .with_state(host)
}

fn local_host(headers: &HeaderMap) -> Option<&str> {
    let host = headers.get(header::HOST)?.to_str().ok()?;
    let addr = host.parse::<SocketAddrV4>().ok()?;
    (*addr.ip() == std::net::Ipv4Addr::LOCALHOST && addr.port() != 0 && addr.to_string() == host)
        .then_some(host)
}

fn same_origin(headers: &HeaderMap) -> bool {
    // The controller's ephemeral loopback port and this process's port are different.
    local_host(headers).is_some_and(|host| {
        headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|origin| origin.strip_prefix("http://") == Some(host))
    })
}

async fn asset(State(state): State<Arc<Host>>, headers: HeaderMap, uri: Uri) -> Response {
    let Some(host) = local_host(&headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let name = match uri.path() {
        "/" => "index.html",
        path => path.trim_start_matches('/'),
    };
    let Some(bytes) = state.viewer.0.get(name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = match name {
        "index.html" => "text/html; charset=utf-8",
        "viewer.css" => "text/css; charset=utf-8",
        _ => "text/javascript; charset=utf-8",
    };
    let csp = format!("default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws://{host}; img-src 'self' blob:; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    let compressed = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(',')
                .any(|name| name.trim().eq_ignore_ascii_case("gzip"))
        });
    let body = if compressed {
        &bytes.gzip
    } else {
        &bytes.plain
    };
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::VARY, "Accept-Encoding"),
            (
                header::CONTENT_ENCODING,
                if compressed { "gzip" } else { "identity" },
            ),
            (header::CONTENT_SECURITY_POLICY, csp.as_str()),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::X_FRAME_OPTIONS, "DENY"),
        ],
        body.clone(),
    )
        .into_response()
}

async fn upgrade(
    State(state): State<Arc<Host>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(guard) = state.handshakes.clone().try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    ws.max_message_size(16 * 1024)
        .max_frame_size(16 * 1024)
        .write_buffer_size(0)
        .on_upgrade(move |mut socket| async move {
            let Some(hello) = authenticate(&mut socket, &state.start.token).await else {
                return;
            };
            drop(guard);
            let Ok(_lease) = state.viewer_slot.try_acquire() else {
                let _ = socket
                    .send(Message::Text(
                        r#"{"type":"error","code":"viewer_busy"}"#.into(),
                    ))
                    .await;
                return;
            };
            if *state.stop.borrow() {
                return;
            }
            state.detached.send_replace(None);
            // Also restore the reconnect deadline if an OS API panics.
            let _reset = OnDisconnect(&state);
            session::run(&state, socket, hello).await;
        })
}

struct OnDisconnect<'a>(&'a Host);

impl Drop for OnDisconnect<'_> {
    fn drop(&mut self) {
        self.0.detached.send_replace(Some(Instant::now()));
        emit(&Event::Detached);
    }
}

#[derive(Deserialize)]
struct Handshake {
    protocol: u8,
    token: String,
    #[serde(flatten)]
    hello: Hello,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Hello {
    pub(crate) codecs: Vec<String>,
    pub(crate) native_touch: bool,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) mac_keyboard: bool,
    pub(crate) loaded_bytes: u32,
    pub(crate) loaded_ms: u32,
}

impl Hello {
    pub(crate) fn initial_bps(&self, max: u32, resuming: bool) -> u32 {
        // The bootstrap download measured the path when the page loaded.
        // A reconnect can follow a switch from Ethernet to a mobile link.
        // Bound the first keyframe until fresh ACKs can drive the encoder.
        let default = if resuming {
            glass_media::rate::DRAIN_BPS
        } else {
            glass_media::rate::ACK_START_BPS
        }
        .min(max);
        if self.loaded_bytes < 8192 || self.loaded_ms < 25 {
            return default;
        }
        // At most 80% of the observed payload throughput. No estimate may
        // raise the negotiated cap or leave the encoder starved.
        (u64::from(self.loaded_bytes) * 6400 / u64::from(self.loaded_ms))
            .max(250_000)
            .min(u64::from(default)) as u32
    }
}

async fn authenticate(socket: &mut WebSocket, expected: &str) -> Option<Hello> {
    let msg = tokio::time::timeout(Duration::from_secs(5), socket.recv())
        .await
        .ok()??
        .ok()?;
    let Message::Text(text) = msg else {
        return None;
    };
    let request: Handshake = serde_json::from_str(text.as_str()).ok()?;
    (request.protocol == PROTOCOL
        && bool::from(request.token.as_bytes().ct_eq(expected.as_bytes())))
    .then_some(request.hello)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_estimate_only_lowers_the_first_target() {
        let mut hello = Hello::default();
        assert_eq!(hello.initial_bps(8_000_000, false), 4_000_000);
        assert_eq!(
            hello.initial_bps(8_000_000, true),
            glass_media::rate::DRAIN_BPS
        );
        assert_eq!(hello.initial_bps(250_000, true), 250_000);
        hello.loaded_bytes = 16_000;
        hello.loaded_ms = 100;
        assert_eq!(hello.initial_bps(8_000_000, false), 1_024_000);
        assert_eq!(hello.initial_bps(500_000, false), 500_000);
        hello.loaded_ms = u32::MAX;
        assert_eq!(hello.initial_bps(8_000_000, false), 250_000);
    }

    #[test]
    fn only_the_exact_numeric_loopback_origin_can_connect() {
        for (host, origin, expected) in [
            ("127.0.0.1:4040", "http://127.0.0.1:4040", true),
            ("127.0.0.1:4040", "http://127.0.0.1:4041", false),
            ("127.0.0.1:4040", "null", false),
            ("127.0.0.1:4040", "https://example.org", false),
            ("evil.example:80", "http://evil.example:80", false),
            ("127.0.0.1:0", "http://127.0.0.1:0", false),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, host.parse().unwrap());
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(same_origin(&headers), expected);
        }
    }
}
