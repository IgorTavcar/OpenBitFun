//! The parts of Windows capture and hardware encoding that don't call Windows: turning and
//! cropping duplicated pictures, NV12, fixing up encoder output to Annex B with parameter
//! sets, and which windows are worth listing. Kept apart so their tests run on every OS.
#![cfg_attr(not(windows), allow(dead_code))]

use std::time::{Duration, Instant};

use crate::soft_encode::Frame;

/// How a display's scan-out is turned relative to the desktop (DXGI_MODE_ROTATION).
/// Desktop Duplication hands over the picture as scanned out, so a portrait display's
/// picture arrives on its side.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rotation {
    None,
    Cw90,
    Cw180,
    Cw270,
}

impl Rotation {
    /// From DXGI_MODE_ROTATION (0 unspecified, 1 identity, 2/3/4 a quarter turn each).
    pub fn from_dxgi(value: i32) -> Self {
        match value {
            2 => Self::Cw90,
            3 => Self::Cw180,
            4 => Self::Cw270,
            _ => Self::None,
        }
    }

    /// The upright size of a picture that's `size` as scanned out.
    pub fn upright(self, (w, h): (usize, usize)) -> (usize, usize) {
        match self {
            Self::Cw90 | Self::Cw270 => (h, w),
            Self::None | Self::Cw180 => (w, h),
        }
    }

    /// Where upright pixel (`x`, `y`) of a `w`×`h` upright picture is in the scanned-out
    /// one. Matches the Desktop Duplication sample's rotation handling.
    fn source(self, (w, h): (usize, usize), x: usize, y: usize) -> (usize, usize) {
        match self {
            Self::None => (x, y),
            Self::Cw90 => (y, w - 1 - x),
            Self::Cw180 => (w - 1 - x, h - 1 - y),
            Self::Cw270 => (h - 1 - y, x),
        }
    }

    /// A rectangle of the scanned-out picture (`scanned` pixels; left, top, right, bottom,
    /// as Desktop Duplication's dirty and move rectangles are) in the upright one, as
    /// (x0, y0, x1, y1). `None` when it's empty or off the picture.
    #[cfg(test)]
    pub fn upright_rect(self, scanned: (usize, usize), [l, t, r, b]: [i32; 4]) -> Option<(u32, u32, u32, u32)> {
        let clamp = |v: i32, max: usize| (v.max(0) as usize).min(max);
        let (l, r) = (clamp(l, scanned.0), clamp(r, scanned.0));
        let (t, b) = (clamp(t, scanned.1), clamp(b, scanned.1));
        if r <= l || b <= t {
            return None;
        }
        let (w, h) = self.upright(scanned);
        // Inverse of `source`, on the first and last pixels inside.
        let up = |sx: usize, sy: usize| match self {
            Self::None => (sx, sy),
            Self::Cw90 => (w - 1 - sy, sx),
            Self::Cw180 => (w - 1 - sx, h - 1 - sy),
            Self::Cw270 => (sy, h - 1 - sx),
        };
        let ((ax, ay), (bx, by)) = (up(l, t), up(r - 1, b - 1));
        Some((ax.min(bx) as u32, ay.min(by) as u32, ax.max(bx) as u32 + 1, ay.max(by) as u32 + 1))
    }
}

/// A rectangle of a picture, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Crop {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
}

/// Square blocks rotated at a time, so reads down a column stay in cache.
const TILE: usize = 32;

/// Copies `crop` of the upright picture into `dst` (rows `crop.w * 4` bytes, no padding),
/// from `src`: 4-byte pixels as scanned out, `size` pixels, rows `stride` bytes apart.
pub fn blit(src: &[u8], size: (usize, usize), stride: usize, rotation: Rotation, crop: Crop, dst: &mut Vec<u8>) {
    let up = rotation.upright(size);
    assert!(crop.x + crop.w <= up.0 && crop.y + crop.h <= up.1, "crop outside the picture");
    let row = crop.w * 4;
    // The mailbox recycles an initialized frame. Both paths below
    // overwrite every byte. Clearing first zeroes an entire 4K image for
    // every desktop update, even if the encoder skips that frame.
    dst.resize(row * crop.h, 0);
    if crop.w == 0 || crop.h == 0 {
        return;
    }
    if rotation == Rotation::None {
        if stride == row && crop.x == 0 {
            let at = crop.y * stride;
            dst.copy_from_slice(&src[at..at + row * crop.h]);
            return;
        }
        for (y, out) in dst.chunks_exact_mut(row).enumerate() {
            let at = (crop.y + y) * stride + crop.x * 4;
            out.copy_from_slice(&src[at..at + row]);
        }
        return;
    }
    // Bands of rows rotate in parallel: at 4K a single thread took about a frame's time.
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).clamp(1, 4);
    let band = crop.h.div_ceil(threads).div_ceil(TILE) * TILE;
    std::thread::scope(|s| {
        for (i, out) in dst.chunks_mut(band * row).enumerate() {
            s.spawn(move || {
                let rows = out.len() / row;
                rotate_band(src, up, stride, rotation, crop, i * band, rows, out);
            });
        }
    });
}

/// Rotates upright rows `y0..y0 + rows` of `crop` into `out`, a tile at a time.
#[allow(clippy::too_many_arguments)]
fn rotate_band(src: &[u8], up: (usize, usize), stride: usize, rotation: Rotation, crop: Crop, y0: usize, rows: usize, out: &mut [u8]) {
    // Bytes between the source pixels of neighbouring upright pixels in a row.
    let step: isize = match rotation {
        Rotation::None => 4,
        Rotation::Cw90 => -(stride as isize),
        Rotation::Cw180 => -4,
        Rotation::Cw270 => stride as isize,
    };
    let row = crop.w * 4;
    for ty in (0..rows).step_by(TILE) {
        for tx in (0..crop.w).step_by(TILE) {
            let tw = TILE.min(crop.w - tx);
            for y in ty..(ty + TILE).min(rows) {
                let (sx, sy) = rotation.source(up, crop.x + tx, crop.y + y0 + y);
                let mut at = (sy * stride + sx * 4) as isize;
                let dst = &mut out[y * row + tx * 4..][..tw * 4];
                for px in dst.chunks_exact_mut(4) {
                    let a = at as usize;
                    px.copy_from_slice(&src[a..a + 4]);
                    at += step;
                }
            }
        }
    }
}

/// The part of a window on a display that gets streamed: the window's rect relative to the
/// display (`window` as left, top, right, bottom and `display` as x, y, width, height, both
/// desktop pixels), at `size` (kept steady while the window is being resized), moved
/// inside the display where it overhangs. `None` when the window isn't on this display.
pub fn window_crop(window: [i32; 4], display: [i32; 4], size: (usize, usize)) -> Option<Crop> {
    let [l, t, r, b] = window;
    let [dx, dy, dw, dh] = display;
    if r <= dx || b <= dy || l >= dx + dw || t >= dy + dh || dw <= 0 || dh <= 0 {
        return None;
    }
    let w = size.0.min(dw as usize) & !1;
    let h = size.1.min(dh as usize) & !1;
    if w == 0 || h == 0 {
        return None;
    }
    let x = (l - dx).clamp(0, dw - w as i32) as usize;
    let y = (t - dy).clamp(0, dh - h as i32) as usize;
    Some(Crop { x, y, w, h })
}

/// A size that only changes once it has held still for a moment: a window being dragged
/// bigger changes size every frame, and each new size costs a new encoder and a keyframe.
#[derive(Debug, Default)]
pub struct SteadySize {
    size: Option<(usize, usize)>,
    pending: Option<((usize, usize), Instant)>,
}

/// How long a new size must hold before it's used.
const SIZE_SETTLE: Duration = Duration::from_millis(300);

impl SteadySize {
    /// The size to use now that the wanted one is `wanted`.
    pub fn update(&mut self, wanted: (usize, usize), now: Instant) -> (usize, usize) {
        let Some(size) = self.size else {
            self.size = Some(wanted);
            return wanted;
        };
        if wanted == size {
            self.pending = None;
            return size;
        }
        match self.pending {
            Some((p, since)) if p == wanted => {
                if now.duration_since(since) >= SIZE_SETTLE {
                    self.size = Some(wanted);
                    self.pending = None;
                    return wanted;
                }
            }
            _ => self.pending = Some((wanted, now)),
        }
        size
    }
}

/// Re-encodes of a still picture after it went out, each refining the last, as the Mac's
/// capture does: a frame made under CBR during motion, or a keyframe for a viewer who just
/// joined, is blurry, and a still screen sends nothing more, so without these it stays blurry.
/// They stop when the budget for the bitrate is spent (rate::refresh_budget) or after 3 tiny
/// outputs (already sharp).
#[derive(Debug, Default)]
pub struct StillRefine {
    /// Re-encodes allowed, and bytes they may take in all.
    budget: (u32, u64),
    done: u32,
    bytes: u64,
    tiny: u32,
    /// When the next one is due; none before a picture has gone out.
    next: Option<Instant>,
}

/// Refining starts once a picture has been out this long with nothing new.
pub const REFINE_AFTER: Duration = Duration::from_millis(150);
/// And goes on this often.
pub const REFINE_EVERY: Duration = Duration::from_millis(83);
/// A re-encode this small changed next to nothing.
const TINY_FRAME: usize = 1024;

impl StillRefine {
    /// A picture went out that wasn't a refinement (a change, or a keyframe), encoded at
    /// `bps`: refining it starts over.
    pub fn restart(&mut self, now: Instant, bps: u32, fps: u32) {
        *self = Self { budget: crate::rate::refresh_budget(bps, fps), next: Some(now + REFINE_AFTER), ..Self::default() };
    }

    /// Nothing to refine (no encoder, nobody watching).
    pub fn stop(&mut self) {
        *self = Self::default();
    }

    /// When the next refinement is due, if there's one to come.
    pub fn due_at(&self) -> Option<Instant> {
        let (count, bytes) = self.budget;
        if self.done >= count || self.bytes >= bytes || self.tiny >= 3 {
            return None;
        }
        self.next
    }

    /// A refinement came out at `size` bytes (0: nothing came out).
    pub fn sent(&mut self, size: usize, now: Instant, fps: u32) {
        self.done += 1;
        self.bytes += size as u64;
        if size < TINY_FRAME {
            self.tiny += 1;
        }
        self.next = Some(now + REFINE_EVERY.max(Duration::from_secs(1) / fps.max(1)));
    }
}

/// How long an encoder's thread waits for the next picture: until the frame that's waiting is
/// due, when there is one and it's for a stream being shown; else a while. A picture nobody
/// is shown stays unsent, and waiting for it to be "due" would spin.
pub fn encode_wait(shown: bool, unsent: bool, due: Instant, now: Instant, idle: Duration) -> Duration {
    if shown && unsent { due.saturating_duration_since(now) } else { idle }
}

/// Whether the hardware encoder may be tried. One asked not to be used, or that isn't there,
/// never is. One that failed is given a rest, longer each time, and tried again: a stall of
/// half a second or a GPU reset shouldn't mean software encoding until the host restarts.
/// Each display's encoder falls back on its own; others keep what's working for them.
#[derive(Debug)]
pub struct HardwarePolicy {
    never: bool,
    failures: u32,
    retry_at: Option<Instant>,
}

/// The first rest, doubling up to the longest.
const HARDWARE_REST: Duration = Duration::from_secs(60);
const HARDWARE_MAX_REST: Duration = Duration::from_secs(3600);
/// An encoder that ran this long had its failure forgiven: it's a new problem.
const HARDWARE_PROVEN: Duration = Duration::from_secs(600);

impl HardwarePolicy {
    pub const fn new() -> Self {
        Self { never: false, failures: 0, retry_at: None }
    }

    /// Asked for software, or no hardware encoder is installed.
    pub fn never(&mut self) {
        self.never = true;
    }

    pub fn is_never(&self) -> bool {
        self.never
    }

    pub fn allowed(&self, now: Instant) -> bool {
        !self.never && self.retry_at.is_none_or(|at| now >= at)
    }

    /// One failed after running for `ran`; how long until it's tried again.
    pub fn failed(&mut self, now: Instant, ran: Duration) -> Duration {
        if ran >= HARDWARE_PROVEN {
            self.failures = 0;
        }
        let rest = HARDWARE_REST.saturating_mul(1u32 << self.failures.min(10)).min(HARDWARE_MAX_REST);
        self.failures = self.failures.saturating_add(1);
        self.retry_at = Some(now + rest);
        rest
    }
}

/// Largest picture side H.264 hardware encoders take (level 5.1); bigger screens are halved.
const MAX_SIDE: usize = 4096;
/// Smallest picture side hardware encoders reliably take.
const MIN_SIDE: usize = 64;

/// Whether the hardware encoder halves the picture: asked to (`scale` of 0.5 or less), or
/// too big for H.264. Unlike OpenH264 it encodes 4K whole.
pub fn hardware_divisor((w, h): (usize, usize), scale: f64) -> usize {
    if scale <= 0.5 || w > MAX_SIDE || h > MAX_SIDE { 2 } else { 1 }
}

/// What the hardware encoder encodes a `w`×`h` picture at (even sides).
pub fn hardware_size((w, h): (usize, usize), scale: f64) -> (usize, usize) {
    let div = hardware_divisor((w, h), scale);
    ((w / div) & !1, (h / div) & !1)
}

/// Whether a picture this size can go to the hardware encoder (otherwise it's OpenH264's,
/// without giving up on hardware for other pictures).
pub fn hardware_fits(size: (usize, usize), scale: f64) -> bool {
    let (w, h) = hardware_size(size, scale);
    (MIN_SIDE..=MAX_SIDE).contains(&w) && (MIN_SIDE..=MAX_SIDE).contains(&h)
}

/// Converts `frame` to NV12 at `out` size (`div` box-filters it down): `out_buf` gets the
/// Y plane then interleaved U/V, `w * h * 3 / 2` bytes. The same BT.601 limited-range
/// conversion as OpenH264's input; `u` and `v` are scratch.
/// The frame in NV12 (`out_buf`: the luma plane, then interleaved chroma).
pub fn to_nv12(frame: &Frame, div: usize, (w, h): (usize, usize), out_buf: &mut [u8]) {
    let (y, uv) = out_buf[..w * h + (w / 2) * (h / 2) * 2].split_at_mut(w * h);
    crate::soft_encode::to_nv12(frame, div, (w, h), y, uv);
}

/// What's known about a top-level window, to decide whether it's listed for streaming.
#[derive(Debug, Clone, Default)]
pub struct WindowFacts<'a> {
    pub visible: bool,
    /// Hidden by DWM: on another virtual desktop, or a suspended UWP app.
    pub cloaked: bool,
    pub minimized: bool,
    /// WS_EX_TOOLWINDOW: palettes and floating toolbars, left out of Alt+Tab.
    pub tool: bool,
    /// WS_EX_APPWINDOW: listed in Alt+Tab even when owned or a tool window.
    pub app_window: bool,
    /// Has an owner window: dialogs and popups belonging to another window.
    pub owned: bool,
    pub own_process: bool,
    pub title: &'a str,
    /// Size in pixels (the visible frame).
    pub width: i32,
    pub height: i32,
}

/// Windows smaller than this (pixels) aren't worth listing: badges, tooltips, menus.
const MIN_WINDOW: i32 = 100;

/// Whether a window is one people would pick to stream: what Alt+Tab shows, on screen,
/// titled, not tiny and not the host's own.
pub fn listable(w: &WindowFacts) -> bool {
    w.visible
        && !w.cloaked
        && !w.minimized
        && !w.own_process
        && !w.title.trim().is_empty()
        && w.width >= MIN_WINDOW
        && w.height >= MIN_WINDOW
        && (w.app_window || !(w.tool || w.owned))
}

/// An app's name from its executable's path: `C:\...\Code.exe` → `Code`.
pub fn app_name(path: &str) -> String {
    let file = path.rsplit(['\\', '/']).next().unwrap_or(path);
    let stem = match file.len().checked_sub(4) {
        Some(at) if file.is_char_boundary(at) && file[at..].eq_ignore_ascii_case(".exe") => &file[..at],
        _ => file,
    };
    stem.to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_still_picture_is_refined_a_while_then_left() {
        let t0 = Instant::now();
        let mut r = StillRefine::default();
        assert_eq!(r.due_at(), None, "nothing went out yet");
        r.restart(t0, 8_000_000, 60);
        assert_eq!(r.due_at(), Some(t0 + REFINE_AFTER));
        let mut now = t0 + REFINE_AFTER;
        let mut n = 0;
        while let Some(at) = r.due_at() {
            assert!(at <= now + REFINE_EVERY);
            now = at;
            r.sent(20_000, now, 60);
            n += 1;
            assert!(n <= 8, "budget at 8 Mbps is 8 re-encodes");
        }
        assert_eq!(n, 8);
        // New motion: it starts over.
        r.restart(now, 8_000_000, 60);
        assert!(r.due_at().is_some());
    }

    #[test]
    fn refining_stops_once_sharp_or_out_of_bytes() {
        let t0 = Instant::now();
        let mut r = StillRefine::default();
        r.restart(t0, 36_000_000, 60);
        for _ in 0..3 {
            assert!(r.due_at().is_some());
            r.sent(100, t0, 60);
        }
        assert_eq!(r.due_at(), None, "three tiny ones: already sharp");
        // 2 Mbps at 30 fps: 3 re-encodes of ~16 KB in all; one huge one spends it.
        r.restart(t0, 2_000_000, 30);
        r.sent(200_000, t0, 30);
        assert_eq!(r.due_at(), None);
        r.restart(t0, 2_000_000, 30);
        r.stop();
        assert_eq!(r.due_at(), None);
    }

    use super::*;
    use crate::soft_encode::to_i420;
    use crate::soft_encode::PixelFormat;

    /// A `w`×`h` picture whose pixels hold their own coordinates, rows padded.
    fn coords(w: usize, h: usize, stride: usize) -> Vec<u8> {
        let mut data = vec![0xEE; stride * h];
        for y in 0..h {
            for x in 0..w {
                data[y * stride + x * 4..][..4].copy_from_slice(&[x as u8, y as u8, (x >> 8) as u8, (y >> 8) as u8]);
            }
        }
        data
    }

    fn at(pixels: &[u8], w: usize, x: usize, y: usize) -> (usize, usize) {
        let p = &pixels[(y * w + x) * 4..][..4];
        (p[0] as usize | (p[2] as usize) << 8, p[1] as usize | (p[3] as usize) << 8)
    }

    #[test]
    fn rotations_turn_the_picture_upright() {
        // Scanned out 3×2 (a portrait display's picture lies on its side).
        let src = coords(3, 2, 16);
        let all = |rotation: Rotation| {
            let (w, h) = rotation.upright((3, 2));
            let mut dst = Vec::new();
            blit(&src, (3, 2), 16, rotation, Crop { x: 0, y: 0, w, h }, &mut dst);
            (w, dst)
        };
        let (w, none) = all(Rotation::None);
        assert_eq!((at(&none, w, 0, 0), at(&none, w, 2, 1)), ((0, 0), (2, 1)));
        // A quarter turn clockwise: the source's left column becomes the top row, read
        // bottom to top.
        let (w, cw90) = all(Rotation::Cw90);
        assert_eq!(w, 2);
        assert_eq!([at(&cw90, w, 0, 0), at(&cw90, w, 1, 0), at(&cw90, w, 0, 2)], [(0, 1), (0, 0), (2, 1)]);
        let (w, cw180) = all(Rotation::Cw180);
        assert_eq!([at(&cw180, w, 0, 0), at(&cw180, w, 2, 1)], [(2, 1), (0, 0)]);
        let (w, cw270) = all(Rotation::Cw270);
        assert_eq!([at(&cw270, w, 0, 0), at(&cw270, w, 1, 0), at(&cw270, w, 0, 2)], [(2, 0), (2, 1), (0, 0)]);
    }

    #[test]
    fn changed_rects_turn_upright_with_the_picture() {
        let scanned = (30, 20);
        for rotation in [Rotation::None, Rotation::Cw90, Rotation::Cw180, Rotation::Cw270] {
            let (l, t, r, b) = (3, 4, 11, 9);
            let (x0, y0, x1, y1) = rotation.upright_rect(scanned, [l, t, r, b]).unwrap();
            let (w, h) = rotation.upright(scanned);
            // Exactly the upright pixels that come from inside the rect.
            for y in 0..h {
                for x in 0..w {
                    let (sx, sy) = rotation.source((w, h), x, y);
                    let inside = (l as usize..r as usize).contains(&sx) && (t as usize..b as usize).contains(&sy);
                    let mapped = (x0 as usize..x1 as usize).contains(&x) && (y0 as usize..y1 as usize).contains(&y);
                    assert_eq!(inside, mapped, "{rotation:?} at {x}, {y}");
                }
            }
        }
        assert_eq!(Rotation::None.upright_rect(scanned, [-5, 0, 40, 3]), Some((0, 0, 30, 3)));
        assert_eq!(Rotation::None.upright_rect(scanned, [31, 0, 40, 3]), None);
    }

    #[test]
    fn rotating_four_quarter_turns_is_the_identity() {
        // Bigger than a tile, odd sizes, padded rows: exercises the tiled, banded path.
        let (w, h) = (75, 41);
        let src = coords(w, h, w * 4 + 8);
        let mut pic = src.clone();
        let (mut size, mut stride) = ((w, h), w * 4 + 8);
        for _ in 0..4 {
            let up = Rotation::Cw90.upright(size);
            let mut out = Vec::new();
            blit(&pic, size, stride, Rotation::Cw90, Crop { x: 0, y: 0, w: up.0, h: up.1 }, &mut out);
            (pic, size, stride) = (out, up, up.0 * 4);
        }
        let mut expect = Vec::new();
        blit(&src, (w, h), w * 4 + 8, Rotation::None, Crop { x: 0, y: 0, w, h }, &mut expect);
        assert_eq!(pic, expect);
    }

    #[test]
    fn crops_come_from_the_upright_picture() {
        let src = coords(50, 40, 200);
        let crop = Crop { x: 3, y: 5, w: 10, h: 7 };
        let mut dst = Vec::new();
        blit(&src, (50, 40), 200, Rotation::None, crop, &mut dst);
        assert_eq!((at(&dst, 10, 0, 0), at(&dst, 10, 9, 6)), ((3, 5), (12, 11)));
        // Upright 40×50 from a quarter turn: upright (x, y) is source (y, 39 - x).
        blit(&src, (50, 40), 200, Rotation::Cw90, crop, &mut dst);
        assert_eq!((at(&dst, 10, 0, 0), at(&dst, 10, 9, 6)), ((5, 36), (11, 27)));
    }

    #[test]
    fn window_crops_stay_on_their_display() {
        let display = [1920, 0, 1920, 1080];
        // Fully on the display: its own rect, relative to the display.
        assert_eq!(
            window_crop([2000, 100, 2801, 701], display, (801, 601)),
            Some(Crop { x: 80, y: 100, w: 800, h: 600 })
        );
        // Hanging off the right edge: moved in, size kept.
        assert_eq!(
            window_crop([3500, 100, 4300, 700], display, (800, 600)),
            Some(Crop { x: 1120, y: 100, w: 800, h: 600 })
        );
        // Bigger than the display: the whole display.
        assert_eq!(
            window_crop([1900, -10, 4000, 1200], display, (2100, 1210)),
            Some(Crop { x: 0, y: 0, w: 1920, h: 1080 })
        );
        assert_eq!(window_crop([0, 0, 800, 600], display, (800, 600)), None, "another display");
    }

    #[test]
    fn sizes_settle_before_changing() {
        let t = Instant::now();
        let ms = |n| t + Duration::from_millis(n);
        let mut s = SteadySize::default();
        assert_eq!(s.update((800, 600), t), (800, 600), "the first size is used at once");
        assert_eq!(s.update((810, 600), ms(10)), (800, 600));
        assert_eq!(s.update((820, 600), ms(20)), (800, 600), "still moving");
        assert_eq!(s.update((820, 600), ms(200)), (800, 600));
        assert_eq!(s.update((820, 600), ms(400)), (820, 600), "held still");
        assert_eq!(s.update((820, 600), ms(410)), (820, 600));
    }

    #[test]
    fn hardware_failures_get_longer_rests_and_are_forgiven() {
        let t = Instant::now();
        let mut p = HardwarePolicy::new();
        assert!(p.allowed(t));
        assert_eq!(p.failed(t, Duration::ZERO), Duration::from_secs(60));
        assert!(!p.allowed(t + Duration::from_secs(59)));
        assert!(p.allowed(t + Duration::from_secs(60)), "tried again");
        assert_eq!(p.failed(t, Duration::from_secs(5)), Duration::from_secs(120), "failed again soon");
        assert_eq!(p.failed(t, Duration::from_secs(5)), Duration::from_secs(240));
        for _ in 0..20 {
            p.failed(t, Duration::ZERO);
        }
        assert_eq!(p.failed(t, Duration::ZERO), Duration::from_secs(3600), "at most an hour");
        assert_eq!(p.failed(t, Duration::from_secs(600)), Duration::from_secs(60), "it had been fine");
    }

    #[test]
    fn hardware_nobody_wants_is_never_tried() {
        let t = Instant::now();
        let mut p = HardwarePolicy::new();
        p.never();
        assert!(p.is_never());
        assert!(!p.allowed(t + Duration::from_secs(1_000_000)));
    }

    #[test]
    fn an_encoder_only_waits_for_a_due_frame_on_a_shown_stream() {
        let t = Instant::now();
        let (idle, soon) = (Duration::from_millis(100), Duration::from_millis(5));
        assert_eq!(encode_wait(true, true, t + soon, t, idle), soon);
        assert_eq!(encode_wait(true, true, t, t + soon, idle), Duration::ZERO, "overdue");
        assert_eq!(encode_wait(true, false, t, t, idle), idle, "nothing waiting");
        // A display not shown keeps its newest picture unsent, already "due": no spinning.
        assert_eq!(encode_wait(false, true, t, t + soon, idle), idle);
    }

    #[test]
    fn hardware_encodes_4k_whole_and_halves_bigger() {
        assert_eq!(hardware_size((3840, 2160), 1.0), (3840, 2160));
        assert_eq!(hardware_size((5120, 2880), 1.0), (2560, 1440));
        assert_eq!(hardware_size((1921, 1081), 0.5), (960, 540));
        assert!(hardware_fits((1920, 1080), 1.0));
        assert!(!hardware_fits((60, 400), 1.0), "too narrow");
    }

    #[test]
    fn nv12_interleaves_the_i420_chroma() {
        let frame = Frame {
            width: 4,
            height: 2,
            stride: 16,
            format: PixelFormat::Bgrx,
            // Left half red, right half blue.
            data: [[0, 0, 255, 0], [0, 0, 255, 0], [255, 0, 0, 0], [255, 0, 0, 0]].concat().repeat(2),
        };
        let (mut y, mut u, mut v) = (vec![0; 8], vec![0; 2], vec![0; 2]);
        to_i420(&frame, 1, (4, 2), &mut y, &mut u, &mut v);
        let mut nv12 = vec![0; 12];
        to_nv12(&frame, 1, (4, 2), &mut nv12);
        assert_eq!(&nv12[..8], &y[..]);
        assert_eq!(&nv12[8..], &[u[0], v[0], u[1], v[1]]);
        assert!(v[0] > 200 && u[1] > 200, "red has high V, blue high U");
    }

    #[test]
    fn only_alt_tab_windows_are_listed() {
        let normal = WindowFacts { visible: true, title: "Report.docx - Word", width: 1200, height: 800, ..Default::default() };
        assert!(listable(&normal));
        assert!(!listable(&WindowFacts { cloaked: true, ..normal.clone() }), "another virtual desktop");
        assert!(!listable(&WindowFacts { minimized: true, ..normal.clone() }));
        assert!(!listable(&WindowFacts { visible: false, ..normal.clone() }));
        assert!(!listable(&WindowFacts { tool: true, ..normal.clone() }), "a palette");
        assert!(!listable(&WindowFacts { owned: true, ..normal.clone() }), "a dialog");
        assert!(listable(&WindowFacts { owned: true, app_window: true, ..normal.clone() }), "asks to be listed");
        assert!(!listable(&WindowFacts { title: " ", ..normal.clone() }));
        assert!(!listable(&WindowFacts { width: 40, ..normal.clone() }));
        assert!(!listable(&WindowFacts { own_process: true, ..normal }));
    }

    #[test]
    fn app_names_come_from_executables() {
        assert_eq!(app_name(r"C:\Program Files\Microsoft VS Code\Code.exe"), "Code");
        assert_eq!(app_name(r"C:\Windows\explorer.EXE"), "explorer");
        assert_eq!(app_name("notepad"), "notepad");
    }
}
