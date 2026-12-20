//! Glass estimates bandwidth from presentation ACKs. Resolution follows the visible
//! viewport and sustained capacity, independently of the OS's display configuration.
use std::time::{Duration, Instant};

use glass_media::rate;
use openbitfun_rd_stream::Start;

/// Compare a pair of pings with the best of the preceding two seconds.
/// One large resize keyframe can hold up multiple pongs on a slow path.
#[derive(Default)]
pub(crate) struct PathProbe {
    pings: [u32; 6],
    downshift: Option<Instant>,
}

impl PathProbe {
    pub(crate) fn backoff(&mut self, now: Instant) {
        self.downshift = Some(now);
    }

    /// Only rebase once per severe congestion event. Wait for the old
    /// frames to drain, use the quickest of three pongs, reject obvious
    /// queueing and leave room for measurement noise.
    pub(crate) fn new_floor(&mut self, base_ms: f64, now: Instant) -> Option<Duration> {
        let elapsed = now.saturating_duration_since(self.downshift?);
        if elapsed > Duration::from_secs(4) {
            self.downshift = None;
            return None;
        }
        if elapsed < Duration::from_millis(1300) {
            return None;
        }
        let [.., a, b, c] = self.pings;
        let low = a.min(b).min(c);
        let high = a.max(b).max(c);
        if low > 220
            || f64::from(low) < (base_ms + 22.0).max(base_ms * 1.4)
            || high - low > (low / 2).max(18)
        {
            return None;
        }
        self.downshift = None;
        Some(Duration::from_millis(u64::from(low.saturating_sub(6))))
    }

    // Two small packets, as opposed to the time it took a large video
    // frame to arrive. Do not estimate spare capacity across a route change.
    fn stable_delay(&self) -> Option<Duration> {
        let [.., a, b] = self.pings;
        let low = a.min(b);
        (low != 0 && a.abs_diff(b) <= (low / 3).max(10))
            .then(|| Duration::from_millis(u64::from(low)))
    }

    pub(crate) fn improved(&mut self, rtt_ms: u32) -> bool {
        self.pings.rotate_left(1);
        self.pings[5] = rtt_ms.max(1);
        let [a, b, c, d, e, f] = self.pings;
        let old = a.min(b).min(c).min(d);
        let new = e.max(f);
        new < 100 && old > new.saturating_add(20) && old.saturating_mul(5) >= new.saturating_mul(7)
    }
}

/// A quiet desktop may send only one frame after reconnect. Its measured
/// delivery is the only opportunity to refine the initial low resolution.
/// Never use an unpresented frame, a stale ping alone or a discarded ACK.
pub(crate) struct StillFrame {
    id: u32,
    bytes: usize,
    sent: Instant,
    network: Option<Duration>,
    changed_bytes: usize,
}

impl StillFrame {
    pub(crate) fn new(id: u32, bytes: usize, sent: Instant) -> Self {
        Self {
            id,
            bytes,
            sent,
            network: None,
            changed_bytes: 0,
        }
    }

    // VideoToolbox may refine a static picture several times before the
    // second pong. Cursor deltas are small too. Only abandon the sample
    // when new content is large enough for normal frame-rate estimation.
    pub(crate) fn quiet_after(&mut self, bytes: usize, refresh: bool) -> bool {
        if !refresh {
            self.changed_bytes = self.changed_bytes.saturating_add(bytes);
        }
        self.changed_bytes < 8192
    }

    pub(crate) fn presented(&mut self, id: u32, waited: Duration, now: Instant) {
        if id == self.id && !waited.is_zero() {
            let elapsed = now.saturating_duration_since(self.sent);
            self.network = Some(
                elapsed
                    .checked_sub(waited)
                    .filter(|d| !d.is_zero())
                    .unwrap_or(elapsed),
            );
        }
    }

    /// A substantial keyframe can demonstrate a slow uplink even while the
    /// following cursor deltas are cheap. Discount the full small-packet RTT
    /// so that latency alone does not impose a bandwidth limit.
    pub(crate) fn slow_delivery(&self, path: &PathProbe) -> Option<u32> {
        // A large image can hold up a pong behind it. Use the median
        // of three when a single delayed sample breaks the latest pair.
        let rtt = path.stable_delay().or_else(|| {
            let [.., a, b, c] = path.pings;
            let mut times = [a, b, c];
            times.sort_unstable();
            let [low, mid, _] = times;
            (low != 0 && mid - low <= (low / 3).max(10))
                .then(|| Duration::from_millis(u64::from(mid)))
        })?;
        let wire = self.network?.saturating_sub(rtt);
        if self.bytes < 16 * 1024 || wire < Duration::from_millis(200) {
            return None;
        }
        let bps = (self.bytes as f64 * 8.0 / wire.as_secs_f64()) as u32;
        (bps < 1_000_000).then_some(bps)
    }

    /// Estimate the wire rate conservatively. Count the entire visible
    /// keyframe but discount at most 90% of the quicker small-packet RTT.
    /// A flat wallpaper may compress to almost nothing. In that case only
    /// allow a single intermediate step on a demonstrably short path.
    pub(crate) fn capacity(&self, path: &PathProbe, now: Instant) -> Option<u32> {
        let rtt = path.stable_delay()?;
        let elapsed = now.saturating_duration_since(self.sent);
        if elapsed < Duration::from_millis(850) || elapsed > Duration::from_secs(5) {
            return None;
        }
        let wire = self
            .network?
            .saturating_sub(rtt.mul_f64(0.9))
            .max(Duration::from_millis(12));
        let rate = (self.bytes as f64 * 7.2 / wire.as_secs_f64()) as u32;
        let floor = if self.bytes < 8192
            && rtt <= Duration::from_millis(50)
            && wire <= Duration::from_millis(30)
        {
            2_300_000
        } else {
            0
        };
        Some(rate.max(floor).min(rate::ACK_START_BPS))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Profile {
    pub(crate) width: u32,
    pub(crate) fps: u32,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) fps: u32,
    pub(crate) bps: u32,
    fit_window: bool,
}

impl Limits {
    pub(crate) fn new(width: u32, height: u32, fps: u32, kbps: u32) -> Self {
        Self {
            fit_window: width == 0 && height == 0,
            width: if width == 0 {
                7680
            } else {
                width.clamp(320, 7680)
            },
            height: if height == 0 {
                4320
            } else {
                height.clamp(180, 7680)
            },
            fps: if fps == 0 { 60 } else { fps.clamp(5, 120) },
            bps: if kbps == 0 {
                16_000_000
            } else {
                kbps.clamp(250, 100_000) * 1000
            },
        }
    }

    pub(crate) fn from_start(start: &Start) -> Self {
        Self::new(
            start.max_width,
            start.max_height,
            start.fps,
            start.bitrate_kbps,
        )
    }
}

/// Spend the first megabits on pixels. A 4K surface has four times
/// the pixels of a 1080p one, so it needs more bits per frame. Keep
/// discrete rates to avoid reconfiguring fixed-rate encoders every tick.
fn desktop_fps(bps: u32, pixels: u64, limit: u32) -> u32 {
    const HD: u64 = 1920 * 1080;
    let equivalent = u64::from(bps) * HD / pixels.max(HD);
    let fps = match equivalent {
        ..=599_999 => 5,
        600_000..=999_999 => 6,
        1_000_000..=1_499_999 => 8,
        1_500_000..=1_999_999 => 10,
        2_000_000..=2_999_999 => 15,
        3_000_000..=3_999_999 => 20,
        4_000_000..=4_999_999 => 24,
        5_000_000..=7_999_999 => 30,
        8_000_000..=9_999_999 => 45,
        10_000_000..=14_999_999 => 60,
        15_000_000..=19_999_999 => 90,
        _ => 120,
    };
    fps.min(limit)
}

pub(crate) struct Adaptive {
    pub(crate) limits: Limits,
    pub(crate) source: [u32; 2],
    pub(crate) viewport: [u32; 2],
    current: Option<Profile>,
    pending: Option<(Profile, Instant)>,
}

impl Adaptive {
    pub(crate) fn new(limits: Limits, source: [u32; 2], viewport: [u32; 2]) -> Self {
        Self {
            limits,
            source,
            viewport,
            current: None,
            pending: None,
        }
    }

    pub(crate) fn raster_size(&self, kbps: u32) -> [u32; 2] {
        // Every JPEG sends a complete desktop. Even one large image can
        // delay the next heartbeat on the ordered stream, regardless of FPS.
        let edge = match kbps {
            ..=599 => 640,
            600..=1699 => 800,
            1700..=2299 => 960,
            2300..=2999 => 1280,
            _ => 1920,
        };
        let width = self.current.map_or(self.limits.width, |p| p.width);
        [
            width.min(self.limits.width).min(edge),
            self.limits.height.min(edge),
        ]
    }

    pub(crate) fn next(&mut self, bps: u32, now: Instant) -> Option<Profile> {
        self.adjust(bps, now, false)
    }

    pub(crate) fn adjust(&mut self, bps: u32, now: Instant, draining: bool) -> Option<Profile> {
        let [w, h] = self.source.map(|v| v.max(2));
        // A desktop needs readable glyphs even when very few frames fit.
        // Reserve the smallest picture for a sustained sub-400 kbps link.
        // Equal pixel budgets work for landscape and portrait sources.
        let pixel_budget = match bps {
            ..=399_999 => 960 * 540,
            400_000..=999_999 => 1280 * 720,
            1_000_000..=2_999_999 => 1920 * 1080,
            3_000_000..=5_999_999 => 2560 * 1440,
            6_000_000..=11_999_999 => 3840 * 2160,
            _ => 7680 * 4320,
        };
        let scale = |vw: u32, vh: u32| (vw as f64 / w as f64).min(vh as f64 / h as f64);
        // Only the "window" setting follows the viewport. A fixed preset
        // also supplies detail for zooming on a small controller.
        let mut fit = scale(self.limits.width, self.limits.height).min(1.0);
        let max_width = ((w as f64 * fit).round() as u32).clamp(2, w) & !1;
        if self.limits.fit_window {
            let [vw, vh] = self.viewport;
            if vw != 0 && vh != 0 {
                fit = fit.min(scale(vw, vh).max(1280.0 / w.max(h) as f64));
            }
        }
        fit = fit.min((pixel_budget as f64 / (w as f64 * h as f64)).sqrt());
        let width = ((w as f64 * fit).round() as u32).clamp(2, w) & !1;
        let mut wanted = Profile {
            width,
            fps: desktop_fps(
                bps,
                (w as f64 * h as f64 * fit * fit).round() as u64,
                self.limits.fps,
            ),
        };
        if let Some(current) = self.current {
            // Don't restart the codec for small viewport fluctuations.
            if current.width.abs_diff(width) < 16 && current.width <= max_width {
                wanted.width = current.width;
            }
            if current == wanted {
                self.pending = None;
                return None;
            }
            // Cut cadence first, without spending a full keyframe on a
            // brief dip. Only resize if the pressure outlasts the hold.
            // On recovery, allow a ramp to cross tiers without restarting
            // the timer at each change in frame rate or pixel budget.
            let shrinking = wanted.width < current.width;
            let hold = if shrinking && draining {
                Duration::from_millis(1000)
            } else if shrinking {
                Duration::from_millis(2200)
            } else {
                Duration::from_millis(1500)
            };
            let since = match self.pending {
                Some((previous, since)) if (previous.width < current.width) == shrinking => since,
                _ => now,
            };
            if now.saturating_duration_since(since) < hold {
                self.pending = Some((wanted, since));
                if wanted.fps >= current.fps {
                    return None;
                }
                let paced = Profile {
                    fps: wanted.fps,
                    ..current
                };
                self.current = Some(paced);
                return Some(paced);
            }
        }
        self.pending = None;
        self.current = Some(wanted);
        Some(wanted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn static_refinement_requires_a_real_presentation_and_two_consistent_pongs() {
        let t = Instant::now();
        let ready = t + Duration::from_secs(1);
        let mut frame = StillFrame::new(7, 11_000, t);
        let mut path = PathProbe::default();
        path.improved(8);
        path.improved(9);
        assert_eq!(frame.capacity(&path, ready), None);
        frame.presented(8, Duration::from_millis(3), t + Duration::from_millis(25));
        frame.presented(7, Duration::ZERO, t + Duration::from_millis(25));
        assert_eq!(frame.capacity(&path, ready), None);
        frame.presented(7, Duration::from_millis(7), t + Duration::from_millis(25));
        assert_eq!(frame.capacity(&path, t + Duration::from_millis(500)), None);
        assert_eq!(frame.capacity(&path, ready), Some(rate::ACK_START_BPS));
        assert_eq!(frame.capacity(&path, t + Duration::from_secs(7)), None);
        path.improved(130);
        assert_eq!(frame.capacity(&path, ready), None);
        path.improved(125);
        let mut slow = StillFrame::new(2, 9_000, t);
        slow.presented(2, Duration::from_millis(8), t + Duration::from_millis(258));
        assert!(slow.capacity(&path, ready).unwrap() <= rate::DRAIN_BPS);
    }

    #[test]
    fn a_lone_or_variable_slow_pong_does_not_raise_the_floor() {
        let t = Instant::now();
        let mut probe = PathProbe::default();
        for rtt in [30, 95, 94, 96] {
            probe.improved(rtt);
        }
        assert_eq!(probe.new_floor(30.0, t), None);
        probe.backoff(t);
        assert_eq!(probe.new_floor(30.0, t + Duration::from_millis(500)), None);
        probe.improved(600);
        for rtt in [115, 92] {
            probe.improved(rtt);
            assert_eq!(probe.new_floor(30.0, t + Duration::from_secs(2)), None);
        }
        probe.improved(104);
        assert_eq!(
            probe.new_floor(30.0, t + Duration::from_millis(2500)),
            Some(Duration::from_millis(86))
        );
        assert_eq!(probe.new_floor(30.0, t + Duration::from_secs(3)), None);
    }

    #[test]
    fn recovery_distinguishes_a_drained_resize_from_a_faster_path() {
        let mut probe = PathProbe::default();
        for rtt in [55, 500, 57, 54, 125, 115, 52, 50, 105, 118, 125, 115, 52] {
            assert!(!probe.improved(rtt));
        }
        assert!(probe.improved(50));
        assert!(!probe.improved(48));
        assert!(!probe.improved(123));
        assert!(!probe.improved(119));
        assert!(!probe.improved(113));
        assert!(!probe.improved(114));
        assert!(!probe.improved(76));
        assert!(probe.improved(73));
    }

    #[test]
    fn congestion_cuts_fps_first_and_only_a_sustained_stall_resizes() {
        let mut plan = Adaptive::new(
            Limits::new(1920, 1080, 15, 8000),
            [3840, 2160],
            [2560, 1440],
        );
        let start = Instant::now();
        let t = |ms| start + Duration::from_millis(ms);
        let full = Profile {
            width: 1920,
            fps: 15,
        };
        let paced = Profile {
            width: 1920,
            fps: 5,
        };
        let reduced = Profile {
            width: 1280,
            fps: 5,
        };
        assert_eq!(plan.next(8_000_000, start), Some(full));
        assert_eq!(plan.adjust(rate::DRAIN_BPS, t(100), true), Some(paced));
        assert_eq!(plan.adjust(rate::DRAIN_BPS, t(1000), true), None);
        assert_eq!(plan.adjust(rate::DRAIN_BPS, t(1100), true), Some(reduced));
        assert_eq!(plan.next(4_000_000, t(1200)), None);
        assert_eq!(plan.next(8_000_000, t(2600)), None);
        assert_eq!(plan.next(8_000_000, t(2700)), Some(full));
    }

    #[test]
    fn a_brief_rate_dip_never_spends_a_resize_keyframe() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 30, 8000), [3840, 2160], [1920, 1080]);
        let start = Instant::now();
        let t = |ms| start + Duration::from_millis(ms);
        let full = Profile {
            width: 1920,
            fps: 30,
        };
        let paced = Profile {
            width: 1920,
            fps: 5,
        };
        assert_eq!(plan.next(8_000_000, start), Some(full));
        assert_eq!(plan.next(500_000, t(100)), Some(paced));
        assert_eq!(plan.next(500_000, t(2100)), None);
        assert_eq!(plan.next(8_000_000, t(2200)), None);
        assert_eq!(plan.next(8_000_000, t(3700)), Some(full));
        assert_eq!(plan.next(500_000, t(3800)), Some(paced));
        assert_eq!(
            plan.next(500_000, t(6000)),
            Some(Profile {
                width: 1280,
                fps: 5
            })
        );
    }

    #[test]
    fn desktop_text_retains_pixels_before_spending_bits_on_motion() {
        let start = Instant::now();
        for (bps, width, fps) in [
            (250_000, 960, 5),
            (480_000, 1280, 5),
            (750_000, 1280, 6),
            (1_000_000, 1920, 8),
            (1_500_000, 1920, 10),
            (2_000_000, 1920, 15),
            (4_000_000, 1920, 15),
            (8_000_000, 1920, 15),
        ] {
            let mut plan =
                Adaptive::new(Limits::new(1920, 1080, 15, 8000), [3840, 2160], [800, 480]);
            assert_eq!(plan.next(bps, start), Some(Profile { width, fps }));
        }
        let mut window = Adaptive::new(Limits::new(0, 0, 60, 8000), [3840, 2160], [1536, 864]);
        assert_eq!(window.next(8_000_000, start).unwrap().width, 1536);
        let mut uhd = Adaptive::new(Limits::new(3840, 2160, 60, 8000), [3840, 2160], [1536, 864]);
        assert_eq!(
            uhd.next(8_000_000, start),
            Some(Profile {
                width: 3840,
                fps: 15
            })
        );
        let mut small = Adaptive::new(Limits::new(1920, 1080, 15, 8000), [800, 600], [0, 0]);
        assert_eq!(small.next(8_000_000, start).unwrap().width, 800);
    }

    #[test]
    fn small_window_jitter_does_not_resize_in_either_direction() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 15, 8000), [3840, 2160], [1536, 864]);
        let t = Instant::now();
        assert_eq!(plan.next(8_000_000, t).unwrap().width, 1536);
        for (i, width) in [1534, 1534, 1538, 1538].into_iter().enumerate() {
            plan.viewport = [width, 900];
            assert_eq!(
                plan.next(8_000_000, t + Duration::from_secs(i as u64 * 3)),
                None
            );
        }
        plan.limits = Limits::new(1534, 900, 15, 8000);
        assert_eq!(plan.next(8_000_000, t + Duration::from_secs(12)), None);
        assert_eq!(
            plan.next(8_000_000, t + Duration::from_secs(15))
                .unwrap()
                .width,
            1534
        );
    }

    #[test]
    fn raster_fallback_bounds_full_images_even_during_the_video_resize_delay() {
        let mut plan = Adaptive::new(
            Limits::new(1920, 1080, 15, 8000),
            [3840, 2160],
            [2560, 1440],
        );
        assert_eq!(plan.next(8_000_000, Instant::now()).unwrap().width, 1920);
        assert_eq!(plan.raster_size(480), [640, 640]);
        assert_eq!(plan.raster_size(2_400), [1280, 1080]);
        assert_eq!(plan.raster_size(4_000), [1920, 1080]);
    }

    #[test]
    fn only_a_slow_presented_large_frame_can_hold_back_idle_upgrades() {
        let t = Instant::now();
        let mut path = PathProbe::default();
        path.improved(121);
        path.improved(120);
        let assess = |bytes, wire_ms: u64, wait_ms| {
            let mut frame = StillFrame::new(1, bytes, t);
            frame.presented(
                1,
                Duration::from_millis(wait_ms),
                t + Duration::from_millis(120 + wire_ms + wait_ms),
            );
            frame.slow_delivery(&path)
        };
        assert_eq!(assess(42_000, 448, 2), Some(750_000));
        assert_eq!(assess(42_000, 448, 0), None);
        assert_eq!(assess(42_000, 20, 500), None);
        assert_eq!(assess(42_000, 280, 2), None);
        assert_eq!(assess(208, 300, 2), None);
        path.improved(530);
        let mut frame = StillFrame::new(2, 42_000, t);
        frame.presented(2, Duration::from_millis(2), t + Duration::from_millis(571));
        assert_eq!(frame.slow_delivery(&path), Some(750_000));
        // The fallback only holds back expensive probes. Raising the
        // bitrate still needs two consecutive consistent pongs.
        assert_eq!(frame.capacity(&path, t + Duration::from_secs(1)), None);
    }

    #[test]
    fn a_quiet_reconnect_survives_refinements_and_cursor_deltas() {
        let t = Instant::now();
        let mut path = PathProbe::default();
        path.improved(34);
        path.improved(35);
        let mut still = StillFrame::new(622, 20_000, t);
        still.presented(622, Duration::from_millis(2), t + Duration::from_millis(60));
        for _ in 0..3 {
            assert!(still.quiet_after(4096, true));
            assert!(still.quiet_after(208, false));
        }
        assert_eq!(
            still.capacity(&path, t + Duration::from_secs(1)),
            Some(rate::ACK_START_BPS)
        );
        assert!(!still.quiet_after(8000, false));
    }

    #[test]
    fn improving_across_multiple_tiers_does_not_restart_the_wait() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 30, 8000), [1920, 1080], [1920, 1080]);
        let start = Instant::now();
        assert_eq!(plan.next(500_000, start).unwrap().width, 1280);
        for (i, bps) in [1_200_000, 1_900_000, 2_400_000].into_iter().enumerate() {
            assert_eq!(
                plan.next(bps, start + Duration::from_millis(i as u64 * 500 + 100)),
                None
            );
        }
        assert_eq!(
            plan.next(5_000_000, start + Duration::from_millis(1600)),
            Some(Profile {
                width: 1920,
                fps: 30
            })
        );
    }

    #[test]
    fn clamps_both_axes_and_preserves_portrait_aspect_ratio() {
        let mut plan = Adaptive::new(Limits::new(1920, 1080, 15, 4000), [1080, 1920], [0, 0]);
        assert_eq!(
            plan.next(4_000_000, Instant::now()),
            Some(Profile {
                width: 608,
                fps: 15
            })
        );
        assert_eq!(
            Limits::new(u32::MAX, 0, u32::MAX, u32::MAX).bps,
            100_000_000
        );
    }
}
