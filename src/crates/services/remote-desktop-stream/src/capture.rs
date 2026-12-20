use std::{
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use glass_media::{
    media::{self, DisplayInfo, EncodedFrame, Layout, VideoSource},
    opus_audio,
    video::{Video, VideoConfig},
};
use openbitfun_rd_stream::{Display, Event, Start};
use tokio::sync::{broadcast, watch};

use crate::adaptive::{Adaptive, Limits, Profile};
use crate::input::DisplayTarget;

// 0x01..0x0a are Glass datagrams. A complete independently decodable raster uses
// the same id/timestamp offsets as VideoHeader so it participates in pacing too.
pub(crate) const JPEG: u8 = 0x31;
pub(crate) const PNG: u8 = 0x32;

pub(crate) fn hevc_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        glass_media::platform::supports_hevc()
    }
    #[cfg(windows)]
    {
        glass_media::video::supports_hevc()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        false
    }
}

pub(crate) struct Desktop {
    pub(crate) video: Video,
    pub(crate) frames: broadcast::Sender<Arc<EncodedFrame>>,
    pub(crate) audio: media::AudioPackets,
    /// Only this authenticated media process remembers a display selection.
    pub(crate) selection: OnceLock<watch::Sender<DisplayTarget>>,
    // Only the applied size counts. A queued resize can be superseded by
    // another change before the reconfiguration worker gets to it.
    applied_width: AtomicU32,
    generation: AtomicU64,
    healing: AtomicBool,
}

fn describe(d: &DisplayInfo) -> Display {
    Display {
        id: d.id,
        width: d.width as u32,
        height: d.height as u32,
        x: d.x.round() as i32,
        y: d.y.round() as i32,
        #[cfg(windows)]
        scale: glass_media::video::display_scale(d.id),
        #[cfg(not(windows))]
        scale: (d.width as f64 / d.points_width.max(1.0)).max(1.0) as f32,
        primary: d.main,
    }
}

impl Desktop {
    pub(crate) fn new(start: &Start) -> Arc<Self> {
        let (frames, _) = broadcast::channel(6);
        let (audio, _) = broadcast::channel(48);
        if start.audio {
            opus_audio::start(audio.clone());
        }
        let max = Limits::from_start(start);
        let video = Video::new(
            VideoConfig {
                // The backend has a lifetime ceiling, but the user can raise a
                // session's live rate after starting on a lower preset.
                fps: 120,
                bitrate: max.bps.min(glass_media::rate::ACK_START_BPS) as i32,
                scale: 1.0,
            },
            frames.clone(),
            start.audio.then(|| audio.clone()),
        );
        #[cfg(target_os = "linux")]
        video.request_input(!start.view_only);
        video.set_max_fps(max.fps);
        Arc::new(Self {
            video,
            frames,
            audio,
            selection: OnceLock::new(),
            applied_width: AtomicU32::new(0),
            generation: AtomicU64::new(0),
            healing: AtomicBool::new(false),
        })
    }

    fn refresh_layout(&self) -> Result<()> {
        #[cfg(windows)]
        self.video.heal();
        #[cfg(target_os = "linux")]
        self.video.refresh_displays()?;
        Ok(())
    }

    pub(crate) fn before_attach(&self) -> Result<Option<watch::Receiver<DisplayTarget>>> {
        let Some(selection) = self.selection.get() else {
            return Ok(None);
        };
        self.video.suspend();
        self.refresh_layout()?;
        Ok(Some(selection.subscribe()))
    }

    pub(crate) fn attach(
        self: &Arc<Self>,
        display: Option<u32>,
        limits: Limits,
        viewport: [u32; 2],
        bps: u32,
        hevc: bool,
        raster: bool,
    ) -> Result<(Adaptive, Event, broadcast::Receiver<Arc<EncodedFrame>>)> {
        self.generation.fetch_add(1, Ordering::AcqRel);
        let redial = self.selection.get().is_some();
        self.video.set_cursor_baked(true);
        self.video.set_full_colour(raster);
        self.video.set_hevc(hevc);
        if let Some(active) = display.filter(|_| redial) {
            let displays: Vec<_> = self.video.displays()?.iter().map(describe).collect();
            if !displays.iter().any(|d| d.id == active) {
                // No source until a present screen is selected. Do not
                // start the primary in its place, even for one frame.
                self.video.set_bitrate(bps);
                return Ok((
                    Adaptive::new(limits, [0, 0], viewport),
                    Event::Layout { active, displays },
                    self.frames.subscribe(),
                ));
            }
        }
        let active = self
            .video
            .set_layout(Layout::Single(display))?
            .into_iter()
            .next()
            .context("no_display")?;
        anyhow::ensure!(
            display.is_none_or(|id| active.id == id),
            "display_unavailable"
        );
        let mut adaptive = Adaptive::new(
            limits,
            [active.width as u32, active.height as u32],
            viewport,
        );
        self.video.set_bitrate(bps);
        if let Some(profile) = adaptive.next(bps, Instant::now()) {
            self.apply(profile);
        }
        let displays = self.video.displays()?;
        anyhow::ensure!(
            displays.iter().any(|d| d.id == active.id),
            "display_unavailable"
        );
        let event = Event::Layout {
            active: active.id,
            displays: displays.iter().map(describe).collect(),
        };
        // A reconnect can reuse this capture process. Subscribe only after the
        // previous output was retired, then request a new independently decodable frame.
        let frames = self.frames.subscribe();
        self.video.resume();
        self.video.request_keyframe(None);
        Ok((adaptive, event, frames))
    }

    pub(crate) async fn layout(self: &Arc<Self>, id: u32) -> Result<(Option<Display>, Event)> {
        let desktop = self.clone();
        tokio::task::spawn_blocking(move || {
            desktop.refresh_layout()?;
            // Reopen the exact output even if just its orientation/scale changed.
            // An absent id stays selected until the viewer chooses a replacement.
            let selected = desktop
                .video
                .set_layout(Layout::Single(Some(id)))
                .is_ok_and(|streams| streams.first().is_some_and(|d| d.id == id));
            let displays: Vec<_> = desktop
                .video
                .displays()
                .unwrap_or_default()
                .iter()
                .filter(|d| selected || d.id != id)
                .map(describe)
                .collect();
            let display = displays.iter().find(|d| d.id == id).cloned();
            Ok((
                display,
                Event::Layout {
                    active: id,
                    displays,
                },
            ))
        })
        .await?
    }

    fn apply(&self, profile: Profile) -> bool {
        self.video.set_max_fps(profile.fps);
        if self.applied_width.swap(profile.width, Ordering::AcqRel) == profile.width {
            return false;
        }
        self.video.set_target_widths(&[Some(profile.width)]);
        true
    }

    pub(crate) fn adapt(self: &Arc<Self>, profile: Profile) {
        let desktop = self.clone();
        let current = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        media::reconfigure(move || {
            if current == desktop.generation.load(Ordering::Acquire) && desktop.apply(profile) {
                desktop.video.request_keyframe(None);
            }
        });
    }

    pub(crate) fn heal(self: &Arc<Self>) {
        if !self.healing.swap(true, Ordering::AcqRel) {
            let desktop = self.clone();
            media::reconfigure(move || {
                desktop.video.heal();
                desktop.healing.store(false, Ordering::Release);
            });
        }
    }

    pub(crate) fn detach(self: &Arc<Self>) {
        let current = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        let desktop = self.clone();
        media::reconfigure(move || {
            if current == desktop.generation.load(Ordering::Acquire) {
                desktop.video.suspend();
            }
        });
    }
}

/// One WebSocket message per complete Glass access unit. Reliable streams need no
/// attempt to request individual missing fragments.
pub(crate) fn video_packet(frame: &EncodedFrame, id: u32) -> Vec<u8> {
    use glass_media::*;
    let mut out = Vec::with_capacity(VIDEO_HEADER_LEN + frame.data.len());
    out.resize(VIDEO_HEADER_LEN, 0);
    VideoHeader {
        flags: (u8::from(frame.keyframe) * FLAG_KEYFRAME)
            | (u8::from(frame.hevc) * FLAG_HEVC)
            | (u8::from(frame.refresh) * FLAG_REFRESH),
        stream: 0,
        frag_idx: 0,
        frag_count: 1,
        frame_id: id,
        capture_us: frame.capture_us,
        checksum: fletcher16(&frame.data),
    }
    .write(&mut out);
    out.extend_from_slice(&frame.data);
    out
}

/// Fallback for WebViews without WebCodecs. Bound both decoder memory and CPU work
/// and encode off the transport threads. A PNG is used for a still-text refresh.
pub(crate) async fn raster_packet(
    desktop: Arc<Desktop>,
    id: u32,
    size: [u32; 2],
    lossless: bool,
    kbps: u32,
) -> Option<Vec<u8>> {
    use glass_media::VIDEO_HEADER_LEN;
    use image::{
        codecs::{jpeg::JpegEncoder, png::PngEncoder},
        ExtendedColorType, ImageEncoder,
    };
    let task = tokio::task::spawn_blocking(move || {
        let raw = desktop.video.raw_frame(0)?;
        let bounds = size.map(|axis| axis.clamp(2, 1920));
        let frame = glass_media::downscale(
            &raw.bgra,
            raw.width,
            raw.height,
            raw.width * 4,
            false,
            bounds,
        )?;
        let mut rgb = Vec::with_capacity(frame.width * frame.height * 3);
        for px in frame.bgra.as_chunks::<4>().0 {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        let mut out = vec![0; VIDEO_HEADER_LEN];
        out[0] = if lossless { PNG } else { JPEG };
        out[8..12].copy_from_slice(&id.to_le_bytes());
        out[12..20].copy_from_slice(&raw.capture_us.to_le_bytes());
        let (w, h) = (frame.width as u32, frame.height as u32);
        if lossless {
            PngEncoder::new(&mut out)
                .write_image(&rgb, w, h, ExtendedColorType::Rgb8)
                .ok()?;
        } else {
            let quality = match kbps {
                ..=800 => 49,
                801..=1800 => 62,
                1801..=4000 => 70,
                _ => 77,
            };
            JpegEncoder::new_with_quality(&mut out, quality)
                .encode(&rgb, w, h, ExtendedColorType::Rgb8)
                .ok()?;
        }
        Some(out)
    });
    tokio::time::timeout(Duration::from_secs(3), task)
        .await
        .ok()?
        .ok()?
}
