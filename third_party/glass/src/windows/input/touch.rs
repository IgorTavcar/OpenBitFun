//! Translate a full snapshot into the single frame expected by Win32. No
//! OS calls here: only a successfully injected snapshot becomes the next base.
use super::{Rect, inside, pixel};

pub(super) const LIMIT: usize = 10;
type Position = (i32, i32);
type Layout = (Rect, Rect);

/// InjectSyntheticPointerInput measures both pen and touch from the top left
/// of the virtual screen, which can be above or left of the primary monitor.
pub(super) fn location(screen: Rect, point: Position) -> Option<Position> {
    if !inside(screen, point) {
        return None;
    }
    Some((point.0.checked_sub(screen.x as i32)?, point.1.checked_sub(screen.y as i32)?))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Down,
    Update,
    Up,
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Contact {
    pub id: u32,
    pub position: Position,
    pub phase: Phase,
}

#[derive(Default)]
pub(super) struct Contacts {
    layout: Option<Layout>,
    slots: [Option<Position>; LIMIT],
    interrupted: bool,
}

impl Contacts {
    pub(super) fn active(&self) -> bool {
        self.layout.is_some()
    }

    pub(super) fn can_start(&self) -> bool {
        !self.active() && !self.interrupted
    }

    fn snapshot(&self, layout: Option<Layout>, points: &[(u8, f32, f32)]) -> Option<Self> {
        if !self.active() && points.is_empty() {
            return Some(Self::default());
        }
        let (display, screen) = layout?;
        // A hotplug can change the virtual origin even if this display did
        // not move. Never continue the old gesture in the new coordinate space.
        if (self.active() && self.layout != layout)
            || points.len() > LIMIT
            || display.w < 1.0
            || display.h < 1.0
            || display.x < screen.x
            || display.y < screen.y
            || display.x + display.w > screen.x + screen.w
            || display.y + display.h > screen.y + screen.h
        {
            return None;
        }
        let mut next = Self::default();
        for &(id, x, y) in points {
            let slot = next.slots.get_mut(usize::from(id.checked_sub(1)?))?;
            if slot.is_some() || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
                return None;
            }
            let point = pixel(display, x, y);
            if !inside(display, point) {
                return None;
            }
            *slot = Some(location(screen, point)?);
            next.layout = layout;
        }
        Some(next)
    }

    fn emit(&self, next: &Self, cancel: bool, send: &mut impl FnMut(&[Contact]) -> bool) -> bool {
        let mut frame = [Contact { id: 0, position: (0, 0), phase: Phase::Up }; LIMIT];
        let mut count = 0;
        for (slot, (&previous, &current)) in self.slots.iter().zip(&next.slots).enumerate() {
            let (position, phase) = match (previous, current) {
                (None, None) => continue,
                (None, Some(at)) => (at, Phase::Down),
                (Some(_), Some(at)) => (at, Phase::Update),
                // Win32 requires UP at the last *accepted* coordinates.
                (Some(at), None) => (at, if cancel { Phase::Cancel } else { Phase::Up }),
            };
            frame[count] = Contact { id: (slot + 1) as u32, position, phase };
            count += 1;
        }
        count == 0 || send(&frame[..count])
    }

    /// Local cancellation (mouse, display change, timeout) is not proof
    /// that the viewer has lifted all fingers. Ignore repeats until it has.
    pub(super) fn interrupt(&mut self, mut send: impl FnMut(&[Contact]) -> bool) -> bool {
        if !self.active() {
            return true;
        }
        let previous = std::mem::take(self);
        self.interrupted = true;
        previous.emit(self, true, &mut send)
    }

    pub(super) fn apply(
        &mut self,
        layout: Option<Layout>,
        points: &[(u8, f32, f32)],
        cancelled: bool,
        mut send: impl FnMut(&[Contact]) -> bool,
    ) -> bool {
        if self.interrupted {
            self.interrupted = !points.is_empty();
            return !cancelled || points.is_empty();
        }
        if !cancelled
            && let Some(next) = self.snapshot(layout, points)
            && self.emit(&next, false, &mut send)
        {
            *self = next;
            return true;
        }
        // Reject an invalid frame as a whole. If injection itself failed,
        // cancel the previously accepted contacts and retire the device.
        let previous = std::mem::take(self);
        let released = previous.emit(self, true, &mut send);
        self.interrupted = !points.is_empty();
        released && cancelled && points.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::{Phase::*, *};

    const LEFT: Rect = Rect { x: -1080.0, y: -760.0, w: 1080.0, h: 1920.0 };
    const SCREEN: Rect = Rect { x: -1080.0, y: -760.0, w: 3000.0, h: 1920.0 };
    const LAYOUT: Option<Layout> = Some((LEFT, SCREEN));

    #[test]
    fn stable_ids_hold_move_and_lift_at_the_last_accepted_pixel() {
        let mut input = Contacts::default();
        let mut frames = Vec::new();
        let mut send = |f: &[Contact]| {
            frames.push(f.to_vec());
            true
        };
        let points = [(10, 1.0, 1.0), (2, 0.0, 0.0)];
        assert!(input.apply(LAYOUT, &points, false, &mut send));
        assert!(input.apply(LAYOUT, &points, false, &mut send));
        assert!(input.apply(LAYOUT, &[(3, 0.5, 0.5), (2, 0.25, 0.75)], false, &mut send));
        assert!(input.apply(LAYOUT, &[], false, &mut send));
        assert!(input.apply(LAYOUT, &[], false, &mut send));
        let at = |id, position, phase| Contact { id, position, phase };
        assert_eq!(
            frames,
            [
                vec![at(2, (0, 0), Down), at(10, (1079, 1919), Down)],
                vec![at(2, (0, 0), Update), at(10, (1079, 1919), Update)],
                vec![at(2, (270, 1440), Update), at(3, (540, 960), Down), at(10, (1079, 1919), Up)],
                vec![at(2, (270, 1440), Up), at(3, (540, 960), Up)],
            ]
        );
        assert_eq!(location(SCREEN, (0, 0)), Some((1080, 760)));
        assert_eq!(location(SCREEN, (-1081, -760)), None);
        assert_eq!(location(SCREEN, (1920, 0)), None);
    }

    #[test]
    fn all_ten_fingers_cancel_together_and_stale_repeats_are_ignored() {
        let mut input = Contacts::default();
        let all = (1..=10).map(|id| (id, 0.0, 0.0)).collect::<Vec<_>>();
        let mut frames = Vec::new();
        let mut send = |f: &[Contact]| {
            frames.push(f.to_vec());
            true
        };
        assert!(input.apply(LAYOUT, &all, false, &mut send));
        assert!(input.interrupt(&mut send));
        assert!(input.interrupt(&mut send));
        assert!(!input.can_start());
        assert!(input.apply(LAYOUT, &all, false, &mut send));
        assert!(input.apply(LAYOUT, &all[..2], false, &mut send));
        assert!(input.apply(None, &[], true, &mut send));
        assert!(input.can_start());
        assert!(input.apply(LAYOUT, &all, false, &mut send));
        assert!(input.apply(None, &[], true, &mut send));
        assert_eq!(frames.len(), 4);
        for (frame, phase) in frames.iter().zip([Down, Cancel, Down, Cancel]) {
            assert_eq!(frame.len(), LIMIT);
            for (n, contact) in frame.iter().enumerate() {
                assert_eq!((contact.id, contact.phase), (n as u32 + 1, phase));
            }
        }
    }

    #[test]
    fn failed_update_cancels_only_the_last_accepted_contacts() {
        let mut input = Contacts::default();
        assert!(input.apply(LAYOUT, &[(1, 1.0, 0.0)], false, |_| true));
        let mut attempts = 0;
        assert!(!input.apply(LAYOUT, &[(1, 0.0, 0.0), (2, 0.2, 0.2)], false, |f| {
            attempts += 1;
            if attempts == 1 {
                assert_eq!((f[0].phase, f[1].phase), (Update, Down));
                return false;
            }
            assert_eq!(f, [Contact { id: 1, position: (1079, 0), phase: Cancel }]);
            true
        }));
        assert_eq!(attempts, 2);
        assert!(!input.active());
        assert!(!input.can_start());
    }

    #[test]
    fn invalid_or_moved_frames_never_partially_apply() {
        let moved = Some((LEFT, Rect { x: -1152.0, w: 3072.0, ..SCREEN }));
        let clipped = Some((Rect { x: -1081.0, ..LEFT }, SCREEN));
        let point = (1, 0.0, 0.0);
        for (layout, contacts, cancelled) in [
            (LAYOUT, vec![point, point], false),
            (LAYOUT, vec![(0, 0.0, 0.0)], false),
            (LAYOUT, vec![(11, 0.0, 0.0)], false),
            (LAYOUT, vec![point; 11], false),
            (LAYOUT, vec![(1, 0.0, f32::NAN)], false),
            (LAYOUT, vec![(1, -0.01, 0.0)], false),
            (LAYOUT, vec![(1, 0.0, 1.01)], false),
            (LAYOUT, vec![point], true),
            (clipped, vec![(1, 0.8, 0.5)], false),
            (moved, vec![point], false),
            (None, vec![], false),
        ] {
            let mut input = Contacts::default();
            assert!(input.apply(LAYOUT, &[point], false, |_| true));
            let mut sent = Vec::new();
            assert!(!input.apply(layout, &contacts, cancelled, |f| {
                sent.extend_from_slice(f);
                true
            }));
            assert_eq!(sent, [Contact { id: 1, position: (0, 0), phase: Cancel }]);
            assert!(!input.active());
        }
    }
}
