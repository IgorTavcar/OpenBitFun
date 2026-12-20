//! One authenticated viewer. Source frames, input and presentation feedback share the
//! controller's Link socket. Input is read even when the writer is waiting on the network.
use std::{
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use axum::extract::ws::{Message, WebSocket};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use glass_media::{
    clock::now_us, flow, media::VideoSource, opus_audio::AudioTap, rate, read_frame_ack_waited,
    KIND_FRAME_ACK, KIND_KEYFRAME_REQUEST, KIND_PING,
};
use openbitfun_rd_stream::{Event, Telemetry, PROTOCOL};
use serde::Deserialize;
use serde_json::json;
use tokio::{
    sync::{broadcast, mpsc, watch},
    time::{interval, timeout, MissedTickBehavior},
};

use crate::{
    adaptive::{Adaptive, Limits, PathProbe, StillFrame},
    capture::{self, Desktop},
    emit,
    input::{Command, DisplayTarget, Input},
    viewer::Hello,
    Host,
};

type Result<T> = std::result::Result<T, &'static str>;
type Writer = SplitSink<WebSocket, Message>;

/// Verify presentation in socket order. The first click can arrive in the
/// same read as its ACK, while the writer is busy sending the next picture.
struct DisplayGate {
    layout: watch::Receiver<(DisplayTarget, u32)>,
    sent: Arc<AtomicU32>,
    last: u32,
    armed: Option<DisplayTarget>,
}

impl DisplayGate {
    fn confirm(&mut self, requested: DisplayTarget, id: u32, wait: u64) -> bool {
        if id <= self.last || id > self.sent.load(Ordering::Acquire) {
            return false;
        }
        self.last = id;
        // Discards also release congestion pressure. Only a painted frame
        // from the requested, still-current layout may enable injection.
        if wait == 0 || self.armed == Some(requested) {
            return false;
        }
        let (target, after) = *self.layout.borrow();
        if target != requested || id <= after {
            return false;
        }
        self.armed = Some(target);
        true
    }
}

const INPUT: u8 = 0x20;
const TOUCH: u8 = 0x21;
const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const PING_INTERVAL: Duration = Duration::from_millis(500);
// A Link socket can stay established through a radio outage and replay
// queued clicks seconds later. Invalidate the whole reader (and thus its
// input worker) after four missed round trips plus scheduling slack.
const LIVE_TIMEOUT: Duration = Duration::from_millis(2250);
// Let an active picture survive a short interruption. A modifier or a
// drag cannot safely stay held for the entire video recovery window.
const INPUT_TIMEOUT: Duration = Duration::from_millis(1350);

struct ViewerLease {
    last: Instant,
    live: bool,
    released_at: Option<Instant>,
}

impl ViewerLease {
    fn new(now: Instant) -> Self {
        Self {
            last: now,
            live: false,
            released_at: None,
        }
    }

    fn deadline(&self) -> Instant {
        self.last
            + if self.live {
                LIVE_TIMEOUT
            } else {
                Duration::from_secs(9)
            }
    }

    fn next_check(&self) -> Instant {
        if self.live && self.released_at.is_none() {
            self.last + INPUT_TIMEOUT
        } else {
            self.deadline()
        }
    }

    fn release_if_late(&mut self, now: Instant) -> bool {
        if self.live && self.released_at.is_none() && now >= self.last + INPUT_TIMEOUT {
            self.released_at = Some(now);
            return true;
        }
        false
    }

    fn presented(&mut self, now: Instant) {
        if !self.live {
            self.last = now;
            self.live = true;
        }
    }

    fn pong(&mut self, now: Instant, elapsed: Duration) {
        // A delayed pong only proves that the peer was reachable when the
        // host issued that ping. Input itself must never extend the lease.
        if let Some(sent) = now.checked_sub(elapsed) {
            self.last = self.last.max(sent);
            // WebSocket frames are ordered. Only a round trip initiated
            // after release can put subsequent input in the new interval.
            if elapsed < INPUT_TIMEOUT && self.released_at.is_some_and(|cut| sent >= cut) {
                self.released_at = None;
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Control {
    Release,
    Viewport {
        width: u32,
        height: u32,
    },
    Presented {
        width: u32,
        height: u32,
    },
    Quality {
        max_width: u32,
        max_height: u32,
        target_fps: u32,
        bitrate_kbps: u32,
    },
    Audio {
        enabled: bool,
    },
    Display {
        id: u32,
    },
    Fallback,
    Paused {
        paused: bool,
    },
    Close,
}

enum Signal {
    ResetInput,
    TouchUnavailable,
    Ack(u32, u64),
    Pong(u64),
    Ping(Vec<u8>),
    Keyframe,
    Control(Control),
}

fn json_message(value: &impl serde::Serialize) -> Message {
    Message::Text(
        serde_json::to_string(value)
            .expect("infallible session event")
            .into(),
    )
}

async fn write(writer: &mut Writer, msg: Message) -> Result<()> {
    timeout(SEND_TIMEOUT, writer.send(msg))
        .await
        .map_err(|_| "send_timeout")?
        .map_err(|_| "viewer_disconnected")
}

struct Active(Arc<Desktop>);
impl Drop for Active {
    fn drop(&mut self) {
        self.0.detach();
    }
}

pub(crate) async fn run(host: &Arc<Host>, socket: WebSocket, hello: Hello) {
    let (mut writer, reader) = socket.split();
    let mut stop = host.stop.subscribe();
    let result = tokio::select! {
        _ = stop.wait_for(|v| *v) => return,
        result = attach(host, &mut writer, reader, hello) => result,
    };
    if let Err(code) = result {
        let _ = timeout(
            Duration::from_millis(300),
            writer.send(json_message(&json!({"type":"error", "code":code}))),
        )
        .await;
        if !matches!(code, "viewer_disconnected" | "send_timeout") {
            emit(&Event::Error { code: code.into() });
        }
    }
}

// The first Wayland share can block on a local chooser. While it is open
// honor a viewer closing the socket and never replay pre-consent input.
#[cfg(target_os = "linux")]
async fn wait_for_share<T>(
    opening: impl std::future::Future<Output = T>,
    mut reader: SplitStream<WebSocket>,
    host: &Host,
) -> Result<(T, SplitStream<WebSocket>)> {
    if glass_media::platform::is_x11() || glass_media::platform::permissions::has_screen_recording()
    {
        return Ok((opening.await, reader));
    }
    tokio::pin!(opening);
    loop {
        tokio::select! {
            opened = &mut opening => return Ok((opened, reader)),
            message = reader.next() => {
                match message {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {}
                    Some(Ok(Message::Text(text))) if matches!(
                        serde_json::from_str::<Control>(&text), Ok(Control::Close)
                    ) => {}
                    _ => continue,
                }
                host.stop.send_replace(true);
                return Err("viewer_disconnected");
            }
        }
    }
}

fn attach_error(_error: anyhow::Error, display: Option<u32>) -> &'static str {
    #[cfg(target_os = "linux")]
    {
        use glass_media::platform::portal::NotApproved;
        if let Some(reason) = _error.downcast_ref::<NotApproved>() {
            return match reason {
                NotApproved::Share => "screen_share_denied",
                NotApproved::Input => "input_permission_required",
            };
        }
    }
    if display.is_some() {
        "display_unavailable"
    } else {
        "screen_capture_failed"
    }
}

async fn attach(
    host: &Arc<Host>,
    writer: &mut Writer,
    reader: SplitStream<WebSocket>,
    hello: Hello,
) -> Result<()> {
    let supports = |codec: &str| hello.codecs.iter().any(|c| c == codec);
    let hevc = supports("hevc") && host.start.prefer_hevc && capture::hevc_available();
    let raster = !supports("h264") && !hevc;
    let opus = supports("opus");
    let can_h264 = supports("h264");
    let resuming = host.capture.get().is_some();
    let desktop = host
        .capture
        .get_or_init(|| async { Desktop::new(&host.start) })
        .await
        .clone();
    #[cfg(windows)]
    let _timer = glass_media::clock::CaptureTimer::acquire();
    let _active = Active(desktop.clone());
    let mut audio = desktop.audio.subscribe();
    let limits = Limits::from_start(&host.start);
    let initial_bps = hello.initial_bps(limits.bps, resuming);
    let viewport = [hello.width, hello.height];
    let display = desktop
        .selection
        .get()
        .map(|s| s.borrow().id)
        .or(host.start.display_id);
    let mac_keyboard = hello.mac_keyboard;
    let configure = desktop.clone();
    let task = tokio::task::spawn_blocking(move || {
        let previous = configure.before_attach()?;
        let active = configure.attach(display, limits, viewport, initial_bps, hevc, raster)?;
        Ok::<_, anyhow::Error>((active, previous))
    });
    let opening = timeout(Duration::from_secs(35), task);
    #[cfg(target_os = "linux")]
    let (opened, reader) = wait_for_share(opening, reader, host).await?;
    #[cfg(not(target_os = "linux"))]
    let opened = opening.await;
    let ((adaptive, layout, mut frames), previous) = opened
        .map_err(|_| {
            // Native UI (e.g. a Wayland portal) can still be waiting for consent.
            // Do not let that late result restart capture without a viewer.
            host.stop.send_replace(true);
            "screen_share_timeout"
        })?
        .map_err(|_| "capture_failed")?
        .map_err(|error| attach_error(error, display))?;
    let Event::Layout { active, displays } = &layout else {
        return Err("display_unavailable");
    };
    let mut available = displays.iter().any(|d| d.id == *active);
    let selection = desktop
        .selection
        .get_or_init(|| {
            let (selection, _) = watch::channel(DisplayTarget::new(*active));
            let changed = selection.clone();
            desktop
                .video
                .on_resize(Arc::new(move || changed.send_modify(DisplayTarget::resize)));
            selection
        })
        .clone();
    let mut requests = previous.unwrap_or_else(|| selection.subscribe());
    let selected = *requests.borrow();
    let mut input =
        Input::new(requests.clone(), host.start.view_only).map_err(|_| "input_unavailable")?;
    let native_touch = hello.native_touch && input.enable_touch().await;
    let mut shortcut_keys = input.shortcut_keys.clone();
    if !host.start.view_only {
        // Slow OS lookups may finish after the hello. Bound startup time and
        // send their result as a normal mapping change in that case.
        let _ = timeout(Duration::from_millis(80), shortcut_keys.changed()).await;
    }
    let initial_keys = *shortcut_keys.borrow_and_update();
    let (target, changes) = watch::channel((selected, 0));
    let tap = AudioTap::default();
    tap.set_opus(opus);
    tap.set_on(host.start.audio && available);
    let mut stream = Stream::new(adaptive, initial_bps, hevc, raster, host.start.audio);
    emit(&layout);
    write(
        writer,
        json_message(&json!({
            "type": "hello", "protocol": PROTOCOL, "layout": layout,
            "platform": std::env::consts::OS, "viewOnly": host.start.view_only,
            "swapCmdCtrl": host.start.swap_cmd_ctrl, "macKeyboard": mac_keyboard,
            "codec": stream.stats.codec, "opus": opus, "audio": host.start.audio,
            "textInput": native_text(), "nativeTouch": native_touch,
            "shortcutKeys": initial_keys, "logicalShortcuts": !host.start.view_only,
        })),
    )
    .await?;
    if !available {
        write(
            writer,
            json_message(&json!({"type": "notice", "code": "display_unavailable"})),
        )
        .await?;
    }
    let (tx, mut rx) = mpsc::channel(128);
    let gate = DisplayGate {
        layout: changes,
        sent: stream.id.clone(),
        last: 0,
        armed: None,
    };
    let input_notices = input.notices.clone();
    let read = receive(reader, input, tx, gate, selection, &host.stop);
    let send = async {
        let mut tick = interval(rate::ACK_TICK);
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Keep transport feedback independent of the UI statistics tick.
        let mut pings = interval(PING_INTERVAL);
        pings.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut metrics = interval(Duration::from_secs(1));
        metrics.set_missed_tick_behavior(MissedTickBehavior::Skip);
        metrics.tick().await;
        loop {
            tokio::select! {
                _ = input_notices.text.notified() => {
                    write(writer, json_message(&json!({"type":"notice","code":"input_text_unavailable"}))).await?;
                }
                _ = input_notices.shortcut.notified() => {
                    write(writer, json_message(&json!({"type":"notice","code":"shortcut_layout_unavailable"}))).await?;
                }
                changed = shortcut_keys.changed(), if !host.start.view_only => {
                    changed.map_err(|_| "input_unavailable")?;
                    let keys = *shortcut_keys.borrow_and_update();
                    write(writer, json_message(&json!({"type":"shortcutKeys","shortcutKeys":keys}))).await?;
                }
                result = rx.recv() => {
                    let msg = result.ok_or("viewer_disconnected")?;
                    match msg {
                        Signal::TouchUnavailable => {
                            write(writer, json_message(&json!({"type":"notice","code":"native_touch_unavailable"}))).await?;
                        }
                        Signal::ResetInput => {
                            write(writer, json_message(&json!({"type":"inputReset"}))).await?;
                            write(writer, Message::Ping(now_us().to_le_bytes().to_vec().into())).await?;
                        }
                        Signal::Ack(id, wait) => stream.ack(id, wait),
                        Signal::Ping(reply) => write(writer, Message::Binary(reply.into())).await?,
                        Signal::Pong(sent) => {
                            let rtt = Duration::from_micros(now_us().saturating_sub(sent));
                            stream.link.set_rtt(rtt, Instant::now());
                            stream.stats.rtt_ms = rtt.as_millis().min(u32::MAX as u128) as u32;
                            if stream.probe.improved(stream.stats.rtt_ms) {
                                stream.rate.probe_again(Instant::now());
                            } else if let Some(delay) = stream.probe.new_floor(stream.link.rtt_ms(), Instant::now()) {
                                stream.link.path_floor(delay, Instant::now());
                            }
                        }
                        Signal::Keyframe => if available { stream.keyframe(&desktop) },
                        Signal::Control(control) => match control {
                            Control::Release | Control::Close | Control::Display { .. } => {}
                            Control::Viewport { width, height } => stream.adaptive.viewport = [width, height],
                            Control::Presented { width, height } => {
                                stream.stats.width = width.min(16384);
                                stream.stats.height = height.min(16384);
                            }
                            Control::Quality { max_width, max_height, target_fps, bitrate_kbps } => {
                                let limits = Limits::new(max_width, max_height, target_fps, bitrate_kbps);
                                // NSH repeats its current preferences when the WebView
                                // becomes ready. Preserve measured cold-start capacity.
                                if limits.bps != stream.adaptive.limits.bps {
                                    stream.rate.set_limit(limits.bps);
                                }
                                stream.adaptive.limits = limits;
                            }
                            Control::Audio { enabled } => {
                                stream.audio = host.start.audio && enabled;
                                tap.set_on(available && stream.audio && !stream.paused);
                            }
                            Control::Paused { paused } => {
                                let was_paused = stream.paused;
                                stream.paused = paused;
                                tap.set_on(available && stream.audio && !paused);
                                stream.link.forget();
                                if paused {
                                    desktop.video.suspend();
                                } else if available {
                                    desktop.video.resume();
                                    if was_paused {
                                        stream.expect_picture(Instant::now());
                                    }
                                    stream.invalidate(&desktop);
                                }
                            }
                            Control::Fallback => {
                                if stream.hevc && can_h264 {
                                    stream.hevc = false;
                                    desktop.video.set_hevc(false);
                                } else if !stream.raster {
                                    stream.hevc = false;
                                    stream.raster = true;
                                    desktop.video.set_full_colour(true);
                                } else {
                                    return Err("decoder_unavailable");
                                }
                                stream.expect_picture(Instant::now());
                                stream.invalidate(&desktop);
                            }
                        },
                    }
                }
                changed = requests.changed() => {
                    changed.map_err(|_| "viewer_disconnected")?;
                    let selected = *requests.borrow_and_update();
                    let (display, event) = desktop.layout(selected.id).await.map_err(|_| "display_unavailable")?;
                    if requests.has_changed().unwrap_or(true) {
                        continue;
                    }
                    let was_available = available;
                    available = display.is_some();
                    tap.set_on(available && stream.audio && !stream.paused);
                    if !available && was_available {
                        desktop.video.suspend();
                    }
                    emit(&event);
                    write(writer, json_message(&event)).await?;
                    if let Some(display) = display {
                        stream.adaptive.source = [display.width, display.height];
                        stream.expect_picture(Instant::now());
                        frames = desktop.frames.subscribe();
                        if !was_available {
                            audio = desktop.audio.subscribe();
                            if !stream.paused {
                                desktop.video.resume();
                            }
                        }
                        stream.invalidate(&desktop);
                        target.send_replace((selected, stream.id.load(Ordering::Relaxed)));
                    } else {
                        write(writer, json_message(&json!({"type": "notice", "code": "display_unavailable"}))).await?;
                    }
                }
                _ = tick.tick(), if available && !requests.has_changed().unwrap_or(true) => {
                    stream.update(&desktop)?;
                    stream.flush_raster(writer, &desktop).await?;
                }
                _ = metrics.tick() => {
                    desktop.heal();
                    #[cfg(any(windows, target_os = "linux"))]
                    if available && stream.audio && !stream.paused && glass_media::platform::audio_unavailable() {
                        stream.audio = false;
                        tap.set_on(false);
                        write(writer, json_message(&json!({"type": "notice", "code": "audio_unavailable"}))).await?;
                    }
                    let event = stream.report();
                    emit(&event);
                    write(writer, json_message(&event)).await?;
                }
                _ = pings.tick() => {
                    write(writer, Message::Ping(now_us().to_le_bytes().to_vec().into())).await?;
                }
                packet = audio.recv(), if available && stream.audio && !stream.paused => {
                    if let Ok(packet) = packet {
                        if tap.wants(&packet) {
                            stream.link.other(packet.len());
                            stream.stats.audio = true;
                            write(writer, Message::Binary(packet.as_ref().clone().into())).await?;
                        }
                    }
                }
                frame = frames.recv(), if available => match frame {
                    Ok(frame) if !stream.paused && !requests.has_changed().unwrap_or(true) => stream.send(writer, &desktop, &frame).await?,
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        stream.stats.frames_dropped += n;
                        stream.invalidate(&desktop);
                    }
                    Err(_) => return Err("capture_stopped"),
                },
            }
        }
    };
    tokio::select! {
        result = read => result,
        result = send => result,
    }
}

fn native_text() -> bool {
    #[cfg(target_os = "linux")]
    {
        glass_media::platform::is_x11()
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

async fn receive(
    mut reader: SplitStream<WebSocket>,
    mut input: Input,
    tx: mpsc::Sender<Signal>,
    mut gate: DisplayGate,
    selection: watch::Sender<DisplayTarget>,
    stop: &watch::Sender<bool>,
) -> Result<()> {
    let mut paused = false;
    let mut requests = selection.subscribe();
    let mut lease = ViewerLease::new(Instant::now());
    loop {
        let deadline = lease.deadline();
        let msg = tokio::select! {
            biased;
            _ = tokio::time::sleep_until(lease.next_check().into()) => None,
            _ = input.touch_failed() => {
                tx.try_send(Signal::TouchUnavailable).map_err(|_| "viewer_overloaded")?;
                continue;
            }
            changed = requests.changed() => {
                changed.map_err(|_| "viewer_disconnected")?;
                if gate.armed != Some(*requests.borrow_and_update()) {
                    input.send(Command::Release)?;
                }
                continue;
            }
            message = reader.next() => Some(message.ok_or("viewer_disconnected")?.map_err(|_| "viewer_disconnected")?),
        };
        // The executor might wake with both a timer and a stale input
        // batch ready. Never let select's branch order decide this race.
        let now = Instant::now();
        if now >= deadline {
            return Err("viewer_disconnected");
        }
        if lease.release_if_late(now) {
            input.send(Command::Release)?;
            tx.try_send(Signal::ResetInput)
                .map_err(|_| "viewer_overloaded")?;
        }
        let Some(msg) = msg else { continue };
        let signal = match msg {
            Message::Binary(packet) => match packet.first().copied() {
                Some(kind @ (INPUT | TOUCH)) => {
                    lease.presented(now);
                    // Cancellations have no coordinates and cannot begin a gesture. They
                    // can arrive before the post-reset pong, or while a view is hidden.
                    let cancelling = kind == TOUCH && packet[1..] == [1];
                    if cancelling || (!paused && lease.released_at.is_none()) {
                        if kind == TOUCH {
                            input.touch(&packet[1..])?;
                        } else {
                            input.events(&packet[1..])?;
                        }
                    }
                    continue;
                }
                Some(KIND_FRAME_ACK) => {
                    let Some((0, id, waited)) = read_frame_ack_waited(&packet) else {
                        return Err("invalid_feedback");
                    };
                    let requested = *requests.borrow();
                    if gate.confirm(requested, id, waited) {
                        input.send(Command::Target(requested))?;
                    }
                    Signal::Ack(id, waited)
                }
                Some(KIND_KEYFRAME_REQUEST) => Signal::Keyframe,
                Some(KIND_PING) => Signal::Ping(
                    glass_media::pong(&packet, now_us())
                        .ok_or("invalid_ping")?
                        .to_vec(),
                ),
                _ => return Err("invalid_message"),
            },
            Message::Pong(bytes) if bytes.len() == 8 => {
                let sent =
                    u64::from_le_bytes(bytes.as_ref().try_into().map_err(|_| "invalid_ping")?);
                let Some(age) = now_us().checked_sub(sent) else {
                    continue;
                };
                lease.pong(now, Duration::from_micros(age));
                Signal::Pong(sent)
            }
            Message::Pong(_) | Message::Ping(_) => continue,
            Message::Text(text) => {
                let c: Control = serde_json::from_str(&text).map_err(|_| "invalid_control")?;
                // WebSocket close can arrive in the same read as the last control.
                // A queued signal would race the reader being dropped by select!.
                if matches!(c, Control::Close) {
                    stop.send_replace(true);
                    return Ok(());
                }
                if let Control::Paused { paused: state } = c {
                    paused = state;
                }
                if let Control::Display { id } = c {
                    selection.send_modify(|request| request.select(id));
                    continue;
                }
                if matches!(c, Control::Presented { .. }) {
                    lease.presented(now);
                }
                if matches!(c, Control::Release | Control::Paused { paused: true }) {
                    input.send(Command::Release)?;
                }
                Signal::Control(c)
            }
            Message::Close(_) => return Ok(()),
        };
        tx.try_send(signal).map_err(|_| "viewer_overloaded")?;
    }
}

struct Stream {
    probe: PathProbe,
    still: Option<StillFrame>,
    adaptive: Adaptive,
    rate: rate::AckRate,
    link: flow::Link,
    viewer: flow::Viewer,
    stats: Telemetry,
    hevc: bool,
    raster: bool,
    audio: bool,
    paused: bool,
    need_key: bool,
    requested: Option<Instant>,
    pending_picture: Option<(u32, Instant)>,
    raster_due: Instant,
    pending_raster: Option<bool>,
    last_report: Instant,
    last_presented: u32,
    presented: u32,
    bytes: u64,
    id: Arc<AtomicU32>,
}

impl Stream {
    fn new(adaptive: Adaptive, initial_bps: u32, hevc: bool, raster: bool, audio: bool) -> Self {
        let now = Instant::now();
        let mut link = flow::Link::ordered_stream();
        let bps = adaptive.limits.bps;
        link.expect_acks();
        link.set_pace(initial_bps);
        Self {
            probe: PathProbe::default(),
            still: None,
            rate: rate::AckRate::with_start(bps, initial_bps, now),
            adaptive,
            link,
            viewer: flow::Viewer::new(),
            stats: Telemetry {
                codec: if raster {
                    "jpeg"
                } else if hevc {
                    "hevc"
                } else {
                    "h264"
                }
                .into(),
                target_kbps: initial_bps / 1000,
                ..Telemetry::default()
            },
            // Desktop::attach has already requested an initial keyframe. The
            // first tick is immediate and must not force a second large IDR.
            hevc,
            raster,
            audio,
            paused: false,
            need_key: true,
            requested: Some(now),
            pending_picture: Some((0, now)),
            raster_due: now,
            pending_raster: None,
            last_report: now,
            last_presented: 0,
            presented: 0,
            bytes: 0,
            id: Arc::new(AtomicU32::new(0)),
        }
    }

    fn keyframe(&mut self, desktop: &Desktop) {
        if self
            .requested
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(250))
        {
            desktop.video.request_keyframe(None);
            self.requested = Some(Instant::now());
        }
    }

    fn awaiting_key_retry(&self, now: Instant) -> bool {
        self.need_key
            && self
                .requested
                .is_none_or(|at| now.saturating_duration_since(at) >= Duration::from_millis(1500))
    }

    fn invalidate(&mut self, desktop: &Desktop) {
        self.link.forget();
        self.still = None;
        self.need_key = true;
        self.requested = None;
        self.raster_due = Instant::now();
        self.pending_raster = None;
        self.keyframe(desktop);
    }

    // A new monitor, codec or resumed capture needs its own first paint.
    // Keep lifetime statistics intact. A late paint from the previous
    // layout and a discarded frame cannot satisfy this boundary.
    fn expect_picture(&mut self, now: Instant) {
        self.pending_picture = Some((self.id.load(Ordering::Relaxed), now));
    }

    fn picture_overdue(&self, now: Instant) -> bool {
        self.pending_picture.is_some_and(|(_, start)| {
            !self.paused && now.saturating_duration_since(start) > Duration::from_secs(12)
        })
    }

    fn ack(&mut self, id: u32, wait_us: u64) {
        if id > self.id.load(Ordering::Relaxed) || id <= self.last_presented {
            return;
        }
        self.last_presented = id;
        if let Some(still) = self.still.as_mut() {
            let now = Instant::now();
            still.presented(id, Duration::from_micros(wait_us), now);
            if let Some(bps) = still.slow_delivery(&self.probe) {
                self.rate.note_slow_keyframe(bps, now);
                self.still = None;
            }
        }
        self.link
            .acked_waited(0, id, Duration::from_micros(wait_us), Instant::now());
        self.viewer.update(&mut self.link, Instant::now());
        // The Glass decoder also acknowledges discarded frames to release pressure.
        if wait_us > 0 {
            if self.pending_picture.is_some_and(|(after, _)| id > after) {
                self.pending_picture = None;
            }
            self.stats.decode_ms = wait_us as f32 / 1000.0;
            self.stats.frames_presented += 1;
            self.presented += 1;
        } else {
            self.stats.frames_dropped += 1;
        }
    }

    fn report(&mut self) -> Event {
        let seconds = self.last_report.elapsed().as_secs_f32().max(0.001);
        self.stats.fps = self.presented as f32 / seconds;
        self.stats.bitrate_kbps = (self.bytes as f32 * 0.008 / seconds).round() as u32;
        self.bytes = 0;
        self.presented = 0;
        self.last_report = Instant::now();
        let stats = self.stats.clone();
        self.stats.audio = false;
        Event::Stats { stats }
    }

    fn update(&mut self, desktop: &Arc<Desktop>) -> Result<()> {
        if self.paused {
            return Ok(());
        }
        let now = Instant::now();
        if self.picture_overdue(now) {
            return Err("no_first_frame");
        }
        // The hardware codec may still be starting. A 250 ms decoder
        // recovery tick during startup would queue a second full IDR behind
        // the first and block input feedback for a whole extra frame upload.
        // Explicit decoder requests still take the short, independent path.
        if self.link.acks_silent(now) || self.awaiting_key_retry(now) {
            self.keyframe(desktop);
        }
        self.viewer.update(&mut self.link, now);
        let mut bps = self.rate.update_ordered(self.link.ack_sample(now), now);
        if !self.link.busy() && !self.rate.draining() {
            if let Some(observed) = self
                .still
                .as_ref()
                .and_then(|frame| frame.capacity(&self.probe, now))
            {
                self.still = None;
                bps = self.rate.refine_still(observed, now);
            }
        }
        if bps <= 1_500_000 && self.stats.target_kbps > 1_500 {
            self.probe.backoff(now);
        }
        self.link.set_pace(bps);
        if self.stats.target_kbps != bps / 1000 {
            if self.raster
                && self.adaptive.raster_size(self.stats.target_kbps)
                    != self.adaptive.raster_size(bps / 1000)
            {
                // The raw image may already be idle when a larger JPEG fits.
                self.pending_raster.get_or_insert(false);
            }
            self.stats.target_kbps = bps / 1000;
            desktop.video.set_bitrate(bps);
        }
        if let Some(profile) = self.adaptive.adjust(bps, now, self.rate.draining()) {
            desktop.adapt(profile);
        }
        Ok(())
    }

    async fn send(
        &mut self,
        writer: &mut Writer,
        desktop: &Arc<Desktop>,
        frame: &glass_media::media::EncodedFrame,
    ) -> Result<()> {
        if frame.stream != 0 {
            return Ok(());
        }
        if self.raster {
            // Keep only the newest reference to the desktop's raw image. When
            // capture becomes idle the timer must still publish its last edit.
            self.pending_raster = Some(frame.refresh);
            return self.flush_raster(writer, desktop).await;
        }
        self.stats.frames_encoded += 1;
        if !frame.keyframe && self.need_key {
            return Ok(());
        }
        // A hardware encoder can reject an otherwise advertised profile
        // at the negotiated size. Continue on the same transport in AVC.
        if !self.hevc && frame.hevc {
            return Ok(());
        }
        if self.hevc && !frame.hevc && frame.keyframe {
            self.hevc = false;
            desktop.video.set_hevc(false);
        }
        self.stats.hardware_encoder = frame.hardware;
        self.stats.codec = if frame.hevc { "hevc" } else { "h264" }.into();
        let id = self.id.load(Ordering::Relaxed).wrapping_add(1);
        let packet = capture::video_packet(frame, id);
        self.stats.encode_ms = now_us().saturating_sub(frame.capture_us) as f32 / 1000.0;
        self.send_packet(writer, id, packet, frame.keyframe, frame.refresh)
            .await
    }

    async fn flush_raster(&mut self, writer: &mut Writer, desktop: &Arc<Desktop>) -> Result<()> {
        let Some(refresh) = self.pending_raster else {
            return Ok(());
        };
        if self.paused || self.link.busy() || Instant::now() < self.raster_due {
            return Ok(());
        }
        let start = Instant::now();
        let id = self.id.load(Ordering::Relaxed).wrapping_add(1);
        let kbps = self.stats.target_kbps.max(250);
        let size = self.adaptive.raster_size(kbps);
        let Some(packet) =
            capture::raster_packet(desktop.clone(), id, size, refresh && kbps >= 8000, kbps).await
        else {
            self.keyframe(desktop);
            return Ok(());
        };
        self.pending_raster = None;
        self.stats.codec = "jpeg".into();
        self.stats.hardware_encoder = false;
        self.stats.encode_ms = start.elapsed().as_secs_f32() * 1000.0;
        self.stats.frames_encoded += 1;
        // Rate-limit in bytes as well as frames. Never accumulate bitmaps.
        let ms = (packet.len() as u64 * 8 / u64::from(kbps)).clamp(90, 800);
        self.raster_due = start + Duration::from_millis(ms);
        self.send_packet(writer, id, packet, true, refresh).await
    }

    async fn send_packet(
        &mut self,
        writer: &mut Writer,
        id: u32,
        packet: Vec<u8>,
        keyframe: bool,
        refresh: bool,
    ) -> Result<()> {
        if keyframe {
            self.still = (self.stats.target_kbps < rate::ACK_START_BPS / 1000)
                .then(|| StillFrame::new(id, packet.len(), Instant::now()));
        } else if self
            .still
            .as_mut()
            .is_some_and(|sample| !sample.quiet_after(packet.len(), refresh))
        {
            self.still = None;
        }
        self.need_key = false;
        self.id.store(id, Ordering::Release);

        self.bytes += packet.len() as u64;
        self.link.sent(0, id, packet.len(), Instant::now());
        self.viewer.update(&mut self.link, Instant::now());
        write(writer, Message::Binary(packet.into())).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn chooser_outcome_is_not_masked_by_an_explicit_display() {
        use glass_media::platform::portal::NotApproved;
        for display in [None, Some(4)] {
            assert_eq!(
                attach_error(
                    anyhow::Error::new(NotApproved::Share).context("capture"),
                    display
                ),
                "screen_share_denied"
            );
            assert_eq!(
                attach_error(NotApproved::Input.into(), display),
                "input_permission_required"
            );
        }
        assert_eq!(
            attach_error(anyhow::anyhow!("pipewire"), None),
            "screen_capture_failed"
        );
        assert_eq!(
            attach_error(anyhow::anyhow!("display"), Some(4)),
            "display_unavailable"
        );
    }

    #[test]
    fn screen_input_requires_a_painted_frame_after_the_layout() {
        let mut screen = DisplayTarget::new(3);
        let (layout, rx) = watch::channel((screen, 51));
        let mut gate = DisplayGate {
            layout: rx,
            sent: Arc::new(AtomicU32::new(53)),
            last: 48,
            armed: None,
        };
        assert!(!gate.confirm(screen, 51, 99), "old display");
        assert!(!gate.confirm(screen, 52, 0), "discarded frame");
        assert!(!gate.confirm(screen, 52, 99), "duplicate ACK");
        assert!(!gate.confirm(screen, 54, 99), "not sent yet");
        assert!(gate.confirm(screen, 53, 1));
        assert_eq!(gate.armed, Some(screen), "same-read input is ready");
        screen.resize();
        gate.sent.store(55, Ordering::Release);
        assert!(!gate.confirm(screen, 54, 1), "rotation pending");
        layout.send_replace((screen, 54));
        assert!(gate.confirm(screen, 55, 1));
    }

    #[test]
    fn queued_input_and_stale_pongs_cannot_renew_a_live_viewer() {
        let start = Instant::now();
        let mut lease = ViewerLease::new(start);
        assert_eq!(lease.deadline(), start + Duration::from_secs(9));
        let ready = start + Duration::from_secs(3);
        lease.presented(ready);
        lease.presented(ready + Duration::from_secs(1));
        lease.pong(ready + Duration::from_secs(2), Duration::from_secs(3));
        assert_eq!(lease.deadline(), ready + LIVE_TIMEOUT);
        let sent = ready + PING_INTERVAL;
        lease.pong(sent + Duration::from_millis(99), Duration::from_millis(99));
        assert_eq!(lease.deadline(), sent + LIVE_TIMEOUT);
    }

    #[test]
    fn lost_heartbeats_release_input_before_the_stream_expires() {
        let start = Instant::now();
        let mut lease = ViewerLease::new(start);
        assert_eq!(lease.next_check(), lease.deadline());
        assert!(!lease.release_if_late(start + INPUT_TIMEOUT));
        let ready = start + Duration::from_secs(2);
        lease.presented(ready);
        let cut = ready + INPUT_TIMEOUT;
        assert_eq!(lease.next_check(), cut);
        assert!(lease.release_if_late(cut));
        assert!(!lease.release_if_late(cut));
        assert!(lease.next_check() > cut);
        let lag = Duration::from_millis(80);
        // A queued key or even a recent pong *sent before* the release
        // must not reopen the input path for stale clicks.
        lease.presented(cut + lag);
        lease.pong(cut + lag, lag + lag);
        assert_eq!(lease.released_at, Some(cut));
        let fresh = cut + lag + lag;
        lease.pong(fresh + lag, lag);
        assert_eq!(lease.released_at, None);
        assert_eq!(lease.next_check(), fresh + INPUT_TIMEOUT);
        assert_eq!(lease.deadline(), fresh + LIVE_TIMEOUT);
    }

    #[test]
    fn layout_waits_for_a_new_paint_even_when_the_stats_are_alive() {
        let plan = Adaptive::new(
            Limits::new(1920, 1080, 30, 8_000),
            [3840, 2160],
            [1920, 1080],
        );
        let mut stream = Stream::new(plan, 900_000, true, false, false);
        let now = Instant::now();
        let late = now + Duration::from_secs(13);
        assert!(stream.picture_overdue(late));
        stream.id.store(2, Ordering::Release);
        stream.ack(1, 1_000);
        assert!(!stream.picture_overdue(late));
        stream.expect_picture(now);
        stream.ack(2, 1_000);
        stream.id.store(4, Ordering::Release);
        stream.ack(3, 0);
        stream.report();
        assert_eq!(stream.stats.frames_presented, 2);
        assert!(stream.picture_overdue(late));
        stream.paused = true;
        assert!(!stream.picture_overdue(late));
        stream.paused = false;
        stream.expect_picture(late);
        assert!(!stream.picture_overdue(late));
        assert!(stream.picture_overdue(late + Duration::from_secs(13)));
        stream.ack(4, 1_000);
        assert!(stream.picture_overdue(late + Duration::from_secs(13)));
        stream.id.store(5, Ordering::Release);
        stream.ack(5, 1_000);
        assert!(!stream.picture_overdue(late + Duration::from_secs(60)));
    }

    #[test]
    fn a_slow_first_frame_does_not_queue_another_idr_during_encoder_startup() {
        let plan = Adaptive::new(
            Limits::new(1920, 1080, 30, 8_000),
            [3840, 2160],
            [1920, 1080],
        );
        let mut stream = Stream::new(plan, 900_000, true, false, false);
        let issued = stream.requested.unwrap();
        assert!(!stream.awaiting_key_retry(issued + Duration::from_millis(500)));
        assert!(stream.awaiting_key_retry(issued + Duration::from_secs(2)));
        stream.need_key = false;
        assert!(!stream.awaiting_key_retry(issued + Duration::from_secs(3)));
    }
}
