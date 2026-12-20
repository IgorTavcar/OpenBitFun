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
}

impl StillFrame {
    pub(crate) fn new(id: u32, bytes: usize, sent: Instant) -> Self {
        Self {
            id,
            bytes,
            sent,
            network: None,
        }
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
}

impl Limits {
    pub(crate) fn new(width: u32, height: u32, fps: u32, kbps: u32) -> Self {
        Self {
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

    pub(crate) fn raster_size(&self) -> [u32; 2] {
        let width = self.current.map_or(self.limits.width, |p| p.width);
        [
            width.min(self.limits.width).min(1920),
            self.limits.height.min(1920),
        ]
    }

    pub(crate) fn next(&mut self, bps: u32, now: Instant) -> Option<Profile> {
        self.adjust(bps, now, false)
    }

    pub(crate) fn adjust(&mut self, bps: u32, now: Instant, draining: bool) -> Option<Profile> {
        let [w, h] = self.source.map(|v| v.max(2));
        // Bound pixels, rather than width alone, so a portrait screen has the same budget.
        let pixel_budget = match bps {
            ..=599_999 => 640 * 360,
            ..=1_699_999 => 800 * 450,
            ..=2_299_999 => 960 * 540,
            ..=2_999_999 => 1280 * 720,
            ..=5_999_999 => 1920 * 1080,
            ..=11_999_999 => 3840 * 2160,
            _ => 7680 * 4320,
        };
        let scale = |vw: u32, vh: u32| (vw as f64 / w as f64).min(vh as f64 / h as f64);
        let view = match self.viewport {
            [0, _] | [_, 0] => 1.0,
            [vw, vh] => scale(vw, vh),
        };
        // A portrait phone may show a very small letterboxed desktop. Keep enough pixels for zoom.
        let fit = view
            .max((960.0 / w.max(h) as f64).min(1.0))
            .min(scale(self.limits.width, self.limits.height))
            .min((pixel_budget as f64 / (w as f64 * h as f64)).sqrt())
            .min(1.0);
        let wanted = Profile {
            width: ((w as f64 * fit).round() as u32).clamp(2, w) & !1,
            fps: rate::policy(bps, false, self.limits.fps).0,
        };
        if let Some(current) = self.current {
            // Recreating a codec for tiny layout jitter makes text pop and wastes a keyframe.
            if current.fps == wanted.fps
                && current.width.abs_diff(wanted.width) < 16
                && current.width <= self.limits.width
                && current.width <= w
            {
                self.pending = None;
                return None;
            }
            let reducing = |p: Profile| p.width < current.width || p.fps < current.fps;
            let delay = if reducing(wanted) {
                Duration::from_millis(400)
            } else {
                Duration::from_millis(1500)
            };
            match self.pending {
                // The rate controller has already observed a prolonged
                // stall. Don't send another large frame while waiting for
                // the usual hysteresis. Keep all upgrades debounced.
                _ if draining && wanted.width < current.width => {}
                // A continuing ramp can cross several adjacent tiers. Waiting
                // for a complete plateau at each one holds a recovered link at
                // a blurry resolution even when capacity has steadily improved.
                Some((candidate, since)) if reducing(wanted) == reducing(candidate) => {
                    if now.saturating_duration_since(since) < delay {
                        return None;
                    }
                }
                _ => {
                    self.pending = Some((wanted, now));
                    return None;
                }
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
    fn a_confirmed_stall_reduces_frame_size_without_spending_another_rtt() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 30, 8000), [1920, 1080], [1920, 1080]);
        let start = Instant::now();
        assert_eq!(plan.next(8_000_000, start).unwrap().width, 1920);
        let lower = plan.adjust(rate::DRAIN_BPS, start + Duration::from_secs(2), true);
        assert_eq!(
            lower,
            Some(Profile {
                width: 640,
                fps: 10
            })
        );
        assert_eq!(
            plan.adjust(8_000_000, start + Duration::from_secs(3), true),
            None
        );
    }

    #[test]
    fn congestion_must_last_and_upgrades_wait_longer() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 30, 8000), [3840, 2160], [1920, 1080]);
        let at = Instant::now();
        let t = |n| at + Duration::from_millis(n);
        assert_eq!(
            plan.next(8_000_000, at),
            Some(Profile {
                width: 1920,
                fps: 30
            })
        );
        assert_eq!(plan.next(500_000, t(100)), None);
        assert_eq!(plan.next(8_000_000, t(150)), None);
        assert_eq!(plan.next(500_000, t(200)), None);
        assert_eq!(
            plan.next(500_000, t(600)),
            Some(Profile {
                width: 640,
                fps: 10
            })
        );
        assert_eq!(plan.next(8_000_000, t(700)), None);
        assert_eq!(plan.next(8_000_000, t(1900)), None);
        assert_eq!(
            plan.next(8_000_000, t(2200)),
            Some(Profile {
                width: 1920,
                fps: 30
            })
        );
    }

    #[test]
    fn improving_across_multiple_tiers_does_not_restart_the_wait() {
        let mut plan = Adaptive::new(Limits::new(0, 0, 30, 8000), [1920, 1080], [1920, 1080]);
        let start = Instant::now();
        assert_eq!(plan.next(500_000, start).unwrap().width, 640);
        for (i, bps) in [1_200_000, 1_900_000, 2_400_000].into_iter().enumerate() {
            assert_eq!(
                plan.next(bps, start + Duration::from_millis(i as u64 * 500 + 100)),
                None
            );
        }
        assert_eq!(
            plan.next(4_000_000, start + Duration::from_millis(1600)),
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
