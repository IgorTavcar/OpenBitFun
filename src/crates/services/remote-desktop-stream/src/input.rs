//! Ordered input, bounded both in flight and per message. A closed reader invalidates
//! pending work, even if it disappeared between a key-down and the matching key-up.
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

use glass_media::{input::Injector, media::InputSink, InputEvent, TextReader, INPUT_EVENT_LEN};
use tokio::sync::{oneshot, watch};

// Windows paces resolved text one scalar at a time (40 ms each). Check
// revocation between scalars there instead of typing a stale second of text.
// X11 may wait to reuse spare keycodes while clients consume the old map.
const TEXT_BATCH: usize = if cfg!(windows) {
    1
} else if cfg!(target_os = "linux") {
    8
} else {
    24
};

/// Every screen change invalidates queued input, including A → B → A or a
/// rotation of A without any change to its display id.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DisplayTarget {
    pub(crate) id: u32,
    revision: u64,
}

impl DisplayTarget {
    pub(crate) fn new(id: u32) -> Self {
        Self { id, revision: 0 }
    }

    pub(crate) fn resize(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    pub(crate) fn select(&mut self, id: u32) {
        self.id = id;
        self.resize();
    }
}

pub(crate) enum Command {
    Events(Vec<Record>),
    EnableTouch(oneshot::Sender<bool>, oneshot::Sender<()>),
    Touch(TouchFrame),
    Release,
    Target(DisplayTarget),
}

// The packet describes all active fingers at this instant. Missing IDs are
// lifted. Cancellation is a separate empty frame, never an implicit tap.
#[derive(Debug)]
pub(crate) struct TouchFrame {
    contacts: Vec<(u8, f32, f32)>,
    cancelled: bool,
}

impl TouchFrame {
    fn decode(packet: &[u8]) -> Option<Self> {
        let (&flags, bytes) = packet.split_first()?;
        let (points, remainder) = bytes.as_chunks::<5>();
        if points.len() > 10
            || !remainder.is_empty()
            || flags > 1
            || (flags == 1 && !bytes.is_empty())
        {
            return None;
        }
        let mut used = 0u16;
        let mut contacts = Vec::with_capacity(points.len());
        let unit = |a, b| f32::from(u16::from_le_bytes([a, b])) / 65535.0;
        for point in points {
            let id = point[0];
            if !(1..=10).contains(&id) || used & (1 << id) != 0 {
                return None;
            }
            used |= 1 << id;
            contacts.push((id, unit(point[1], point[2]), unit(point[3], point[4])));
        }
        Some(Self {
            contacts,
            cancelled: flags != 0,
        })
    }
}

type ShortcutKeys = [Option<u16>; 26];

// The key's original position identifies the press. The optional letter
// comes from the controller's last confirmed keymap and may already be on
// a different key on the host. Never reinterpret key-up after a switch.
pub(crate) struct Record {
    event: InputEvent,
    letter: Option<u8>,
}

impl From<InputEvent> for Record {
    fn from(event: InputEvent) -> Self {
        Self {
            event,
            letter: None,
        }
    }
}

#[derive(Clone, Copy, Default)]
enum Binding {
    #[default]
    Idle,
    Down(u16),
    Suppressed,
}

struct Presses([Binding; 128]);

impl Presses {
    fn resolve(
        &mut self,
        record: Record,
        fresh: impl FnOnce() -> ShortcutKeys,
    ) -> Result<Option<InputEvent>, ()> {
        use InputEvent::{KeyDown, KeyUp};
        let (slot, pressed) = match record.event {
            KeyDown { keycode } => (keycode, true),
            KeyUp { keycode } => (keycode, false),
            other => return Ok(Some(other)),
        };
        let index = usize::from(slot);
        let binding = self.0[index];
        if !pressed {
            self.0[index] = Binding::Idle;
            return Ok(match binding {
                Binding::Down(keycode) => Some(KeyUp { keycode }),
                Binding::Idle | Binding::Suppressed => None,
            });
        }
        match binding {
            Binding::Down(keycode) => return Ok(Some(KeyDown { keycode })),
            Binding::Suppressed => return Ok(None),
            Binding::Idle => {}
        }
        let key = if let Some(letter) = record.letter {
            fresh()[usize::from(letter)]
                .filter(|code| *code <= 0x32 && !matches!(*code, 0x24 | 0x30 | 0x31))
        } else {
            Some(slot)
        };
        // Another key may still be held through a layout change. Suppress
        // the collision so releasing either key cannot release the other.
        if let Some(keycode) = key {
            if !self
                .0
                .iter()
                .any(|b| matches!(b, Binding::Down(k) if *k == keycode))
            {
                self.0[index] = Binding::Down(keycode);
                return Ok(Some(KeyDown { keycode }));
            }
        }
        self.0[index] = Binding::Suppressed;
        Err(())
    }
}

// Carbon input-source lookup belongs to the main thread. One helper
// serves one desktop, and at most one authenticated input worker is live.
#[cfg(target_os = "macos")]
type Refresh = mpsc::SyncSender<()>;
#[cfg(target_os = "macos")]
static LAYOUT_REFRESH: std::sync::OnceLock<tokio::sync::mpsc::Sender<Refresh>> =
    std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
pub(crate) async fn refresh_shortcuts() {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    if LAYOUT_REFRESH.set(tx).is_err() {
        return;
    }
    while let Some(done) = rx.recv().await {
        glass_media::input::refresh_shortcut_keys();
        let _ = done.try_send(());
    }
}

#[cfg(target_os = "macos")]
fn refresh_before_press() -> bool {
    let Some(queue) = LAYOUT_REFRESH.get() else {
        return false;
    };
    let (tx, rx) = mpsc::sync_channel(1);
    queue.try_send(tx).is_ok() && rx.recv_timeout(Duration::from_millis(100)).is_ok()
}

trait DesktopInput: InputSink {
    fn current_shortcuts(&self) -> ShortcutKeys {
        self.shortcut_map()
    }
    fn shortcut_map(&self) -> ShortcutKeys {
        [None; 26]
    }
    fn start_touch(&mut self) -> bool {
        false
    }
    fn update_touch(&mut self, _points: &[(u8, f32, f32)], _cancelled: bool) -> bool {
        false
    }
}

impl DesktopInput for Injector {
    #[cfg(target_os = "macos")]
    fn current_shortcuts(&self) -> ShortcutKeys {
        if refresh_before_press() {
            self.shortcut_map()
        } else {
            [None; 26]
        }
    }
    fn shortcut_map(&self) -> ShortcutKeys {
        self.shortcut_keys()
    }
    #[cfg(windows)]
    fn start_touch(&mut self) -> bool {
        self.enable_touch()
    }
    #[cfg(windows)]
    fn update_touch(&mut self, points: &[(u8, f32, f32)], cancelled: bool) -> bool {
        self.touch_frame(points, cancelled)
    }
}

#[derive(Default)]
pub(crate) struct InputNotices {
    pub(crate) shortcut: tokio::sync::Notify,
    pub(crate) text: tokio::sync::Notify,
}

pub(crate) struct Input {
    sender: Option<mpsc::SyncSender<Command>>,
    active: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
    touch_failure: Option<oneshot::Receiver<()>>,
    pub(crate) shortcut_keys: watch::Receiver<Option<ShortcutKeys>>,
    pub(crate) notices: Arc<InputNotices>,
}

impl Input {
    pub(crate) fn new(
        requests: watch::Receiver<DisplayTarget>,
        view_only: bool,
    ) -> anyhow::Result<Self> {
        let active = Arc::new(AtomicBool::new(true));
        let (keyboard, shortcut_keys) = watch::channel(None);
        let notices = Arc::new(InputNotices::default());
        if view_only {
            return Ok(Self {
                shortcut_keys,
                notices,
                sender: None,
                active,
                worker: None,
                touch_failure: None,
            });
        }
        let (sender, receiver) = mpsc::sync_channel(128);
        let alive = active.clone();
        let unavailable = notices.clone();
        let worker = thread::Builder::new()
            .name("rd-input".into())
            .spawn(move || {
                let mut injector = Guard(Injector::new(requests.borrow().id));
                drive(
                    &mut injector.0,
                    receiver,
                    &alive,
                    &requests,
                    keyboard,
                    &unavailable,
                );
            })?;
        Ok(Self {
            sender: Some(sender),
            shortcut_keys,
            notices,
            active,
            worker: Some(worker),
            touch_failure: None,
        })
    }

    pub(crate) async fn enable_touch(&mut self) -> bool {
        if self.sender.is_none() || !cfg!(windows) {
            return false;
        }
        let (ready, receiver) = oneshot::channel();
        let (failed, failure) = oneshot::channel();
        if self.send(Command::EnableTouch(ready, failed)).is_err() {
            return false;
        }
        if matches!(
            tokio::time::timeout(std::time::Duration::from_millis(500), receiver).await,
            Ok(Ok(true))
        ) {
            self.touch_failure = Some(failure);
            return true;
        }
        false
    }

    pub(crate) async fn touch_failed(&mut self) {
        match &mut self.touch_failure {
            Some(receiver) => {
                let _ = receiver.await;
                self.touch_failure = None;
            }
            None => std::future::pending().await,
        }
    }

    pub(crate) fn touch(&self, packet: &[u8]) -> Result<(), &'static str> {
        if self.sender.is_none() {
            return Err("view_only");
        }
        // A few frames can still be in flight after a runtime failure.
        if self.touch_failure.is_none() {
            return Ok(());
        }
        self.send(Command::Touch(
            TouchFrame::decode(packet).ok_or("invalid_input")?,
        ))
    }

    pub(crate) fn send(&self, command: Command) -> Result<(), &'static str> {
        if let Some(sender) = &self.sender {
            // Dropping just the key-up on overflow would be worse than a clean disconnect.
            sender.try_send(command).map_err(|_| "input_overloaded")?;
        }
        Ok(())
    }

    pub(crate) fn events(&self, packet: &[u8]) -> Result<(), &'static str> {
        if self.sender.is_none() {
            return Err("view_only");
        }
        self.send(Command::Events(decode(packet).ok_or("invalid_input")?))
    }
}

impl Drop for Input {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        self.sender.take();
        if let Some(thread) = self.worker.take() {
            let _ = thread.join();
        }
    }
}

struct Guard(Injector);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.release_all();
    }
}

fn drive(
    sink: &mut dyn DesktopInput,
    receiver: mpsc::Receiver<Command>,
    alive: &AtomicBool,
    requests: &watch::Receiver<DisplayTarget>,
    keyboard: watch::Sender<Option<ShortcutKeys>>,
    unavailable: &InputNotices,
) {
    let mut presses = Presses([Binding::Idle; 128]);
    let mut text = TextReader::default();
    let mut target = None;
    let mut touch_failure = None;
    // Read the foreground keymap from the input worker, away from video
    // and the network loop. Never resend an unchanged mapping.
    let mut next_layout = Instant::now();
    while alive.load(Ordering::Acquire) {
        let now = Instant::now();
        if now >= next_layout {
            let map = Some(sink.shortcut_map());
            keyboard.send_if_modified(|last| {
                if *last == map {
                    return false;
                }
                *last = map;
                true
            });
            next_layout = Instant::now() + Duration::from_secs(1);
        }
        let command =
            match receiver.recv_timeout(next_layout.saturating_duration_since(Instant::now())) {
                Ok(c) => c,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            };
        if !alive.load(Ordering::Acquire) {
            break;
        }
        match command {
            Command::EnableTouch(ready, failed) => {
                let supported = sink.start_touch();
                if ready.send(supported).is_ok() && supported {
                    touch_failure = Some(failed);
                }
            }
            Command::Touch(frame) => {
                if touch_failure.is_some() && target == Some(*requests.borrow()) {
                    text = TextReader::default();
                    if !sink.update_touch(&frame.contacts, frame.cancelled) {
                        sink.release_all();
                        presses.0.fill(Binding::Idle);
                        if let Some(failed) = touch_failure.take() {
                            let _ = failed.send(());
                        }
                    }
                }
            }
            Command::Release | Command::Target(_) => {
                sink.release_all();
                presses.0.fill(Binding::Idle);
                text = TextReader::default();
                if let Command::Target(display) = command {
                    if display != *requests.borrow() {
                        target = None;
                        continue;
                    }
                    target = Some(display);
                    sink.set_displays(&[display.id]);
                    sink.displays_moved();
                }
            }
            Command::Events(events) => {
                let current =
                    || alive.load(Ordering::Acquire) && target == Some(*requests.borrow());
                for record in events {
                    if !current() {
                        break;
                    }
                    let event = match presses.resolve(record, || sink.current_shortcuts()) {
                        Ok(Some(event)) if current() => event,
                        Ok(Some(_)) => break,
                        Ok(None) => continue,
                        Err(()) => {
                            unavailable.shortcut.notify_one();
                            continue;
                        }
                    };
                    if let InputEvent::Text { .. } = event {
                        if let Some(s) = text.push(&event) {
                            // XTEST can pause between characters. Bound the time to revoke input.
                            let mut rest = s.as_str();
                            while !rest.is_empty() && current() {
                                let split = rest
                                    .char_indices()
                                    .nth(TEXT_BATCH)
                                    .map_or(rest.len(), |(i, _)| i);
                                if !sink.type_text(&rest[..split]) {
                                    // The platform may have typed a prefix. Retrying here
                                    // would duplicate it or hit a different foreground app.
                                    if current() {
                                        unavailable.text.notify_one();
                                    }
                                    break;
                                }
                                rest = &rest[split..];
                            }
                        }
                    } else {
                        text = TextReader::default();
                        sink.handle(event);
                    }
                }
            }
        }
    }
}

fn decode(packet: &[u8]) -> Option<Vec<Record>> {
    use InputEvent::*;
    let (events, remainder) = packet.as_chunks::<INPUT_EVENT_LEN>();
    if events.is_empty() || events.len() > 512 || !remainder.is_empty() {
        return None;
    }
    events
        .iter()
        .map(|bytes| {
            let ev = InputEvent::read(bytes)?;
            let valid = match ev {
                MouseMove { x, y, stream } => {
                    stream == 0 && (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)
                }
                Scroll { dx, dy } | MouseMoveBy { dx, dy } => {
                    dx.abs() <= 32768.0 && dy.abs() <= 32768.0
                }
                MouseDown { button } | MouseUp { button } => button <= 2,
                KeyDown { keycode } => {
                    keycode < 128
                        && (bytes[1] == 0
                            || (bytes[1] <= 26
                                && keycode <= 0x32
                                && !matches!(keycode, 0x24 | 0x30 | 0x31)))
                }
                KeyUp { keycode } => keycode < 128 && bytes[1] == 0,
                Pen {
                    pressure, twist, ..
                } => pressure.is_finite() && twist.is_finite(),
                Text { len, .. } => len > 0,
                Gamepad { .. } => false,
            };
            let letter = if matches!(ev, KeyDown { .. }) {
                bytes[1].checked_sub(1)
            } else {
                None
            };
            valid.then_some(Record { event: ev, letter })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_away_and_back_cancels_queued_buttons_and_in_progress_text() {
        struct Sink {
            requests: watch::Sender<DisplayTarget>,
            events: Vec<u16>,
            text: String,
            releases: usize,
        }
        impl DesktopInput for Sink {}
        impl InputSink for Sink {
            fn handle(&mut self, event: InputEvent) {
                match event {
                    InputEvent::KeyDown { keycode } => self.events.push(keycode),
                    _ => panic!("stale mouse input made it through"),
                }
            }
            fn release_all(&mut self) {
                self.releases += 1;
            }
            fn set_displays(&mut self, displays: &[u32]) {
                assert_eq!(displays, [7]);
            }
            fn type_text(&mut self, text: &str) -> bool {
                self.text.push_str(text);
                self.requests.send_modify(|d| d.select(2));
                self.requests.send_modify(|d| d.select(7));
                self.requests.send_modify(DisplayTarget::resize);
                true
            }
            fn paste(&mut self) {
                unreachable!()
            }
            fn move_on_display(&mut self, _: u32, _: f32, _: f32) {
                unreachable!()
            }
        }
        let first = DisplayTarget::new(7);
        let (requests, changes) = watch::channel(first);
        let mut sink = Sink {
            requests,
            events: Vec::new(),
            text: String::new(),
            releases: 0,
        };
        let mut last = first;
        last.select(2);
        last.select(7);
        last.resize();
        assert_ne!(first, last);
        let (tx, rx) = mpsc::channel();
        let key = |keycode| Command::Events(vec![InputEvent::KeyDown { keycode }.into()]);
        for command in [
            key(1), // before first rendered frame
            Command::Target(first),
            key(2),
            Command::Events(
                glass_media::text_events(&"键".repeat(72))
                    .into_iter()
                    .map(Record::from)
                    .collect(),
            ),
            Command::Events(vec![InputEvent::MouseDown { button: 0 }.into()]),
            Command::Release,
            Command::Target(first), // delayed confirmation for the original screen
            key(3),
            Command::Target(last),
            key(4),
        ] {
            tx.send(command).unwrap();
        }
        drop(tx);
        drive(
            &mut sink,
            rx,
            &AtomicBool::new(true),
            &changes,
            watch::channel(None).0,
            &InputNotices::default(),
        );
        assert_eq!(sink.events, [2, 4]);
        assert_eq!(sink.text, "键".repeat(TEXT_BATCH));
        assert_eq!(sink.releases, 4);
    }

    #[test]
    fn touch_requires_a_complete_bounded_snapshot_with_distinct_slots() {
        let frame = TouchFrame::decode(&[0, 1, 0, 0, 255, 255, 10, 255, 255, 0, 0]).unwrap();
        assert_eq!(frame.contacts, [(1, 0., 1.), (10, 1., 0.)]);
        assert!(!frame.cancelled);
        assert!(TouchFrame::decode(&[1]).unwrap().cancelled);
        assert!(TouchFrame::decode(&[0]).unwrap().contacts.is_empty());
        let mut full = vec![0];
        for id in 1..=10 {
            full.extend_from_slice(&[id, 0, 128, 255, 0]);
        }
        assert_eq!(TouchFrame::decode(&full).unwrap().contacts.len(), 10);
        full.extend_from_slice(&[1, 0, 0, 0, 0]);
        for bad in [
            &[][..],
            &[2],
            &[0, 1],
            &[0, 0, 0, 0, 0, 0],
            &[0, 11, 0, 0, 0, 0],
            &[1, 1, 0, 0, 0, 0],
            &[0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0],
            full.as_slice(),
        ] {
            assert!(TouchFrame::decode(bad).is_none(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn failed_touch_and_text_are_reported_and_leave_keyboard_available() {
        #[derive(Default)]
        struct Sink {
            updates: Vec<usize>,
            releases: usize,
            keys: usize,
            texts: usize,
        }
        impl InputSink for Sink {
            fn handle(&mut self, event: InputEvent) {
                assert!(matches!(event, InputEvent::KeyDown { keycode: 7 }));
                self.keys += 1;
            }
            fn release_all(&mut self) {
                self.releases += 1;
            }
            fn set_displays(&mut self, displays: &[u32]) {
                assert_eq!(displays, [7]);
            }
            fn type_text(&mut self, _: &str) -> bool {
                self.texts += 1;
                false
            }
            fn paste(&mut self) {
                unreachable!()
            }
            fn move_on_display(&mut self, _: u32, _: f32, _: f32) {
                unreachable!()
            }
        }
        impl DesktopInput for Sink {
            fn start_touch(&mut self) -> bool {
                true
            }
            fn update_touch(&mut self, points: &[(u8, f32, f32)], cancelled: bool) -> bool {
                self.updates.push(points.len());
                !cancelled
            }
        }
        let target = DisplayTarget::new(7);
        let (_, changes) = watch::channel(target);
        let (tx, rx) = mpsc::channel();
        let (ready, mut enabled) = oneshot::channel();
        let (failed, mut unavailable) = oneshot::channel();
        let down = || Command::Touch(TouchFrame::decode(&[0, 3, 0, 0, 1, 0]).unwrap());
        for command in [
            Command::EnableTouch(ready, failed),
            down(), // before a frame is presented
            Command::Target(target),
            down(),
            Command::Touch(TouchFrame::decode(&[1]).unwrap()),
            down(), // already in flight when the platform fails
            Command::Events(
                glass_media::text_events(&"界".repeat(TEXT_BATCH + 1))
                    .into_iter()
                    .map(Record::from)
                    .collect(),
            ),
            Command::Events(vec![InputEvent::KeyDown { keycode: 7 }.into()]),
        ] {
            tx.send(command).unwrap();
        }
        drop(tx);
        let mut sink = Sink::default();
        let notices = InputNotices::default();
        drive(
            &mut sink,
            rx,
            &AtomicBool::new(true),
            &changes,
            watch::channel(None).0,
            &notices,
        );
        tokio::time::timeout(Duration::from_millis(50), notices.text.notified())
            .await
            .unwrap();
        assert_eq!(sink.texts, 1);
        assert!(enabled.try_recv().unwrap());
        unavailable.try_recv().unwrap();
        assert_eq!(sink.updates, [1, 0]);
        assert_eq!(sink.releases, 2); // target installation and platform failure
        assert_eq!(sink.keys, 1);
    }

    #[test]
    fn logical_shortcuts_resolve_at_press_and_release_the_same_key_after_a_layout_change() {
        use InputEvent::{KeyDown, KeyUp};
        let mut routes = Presses([Binding::Idle; 128]);
        // Stale US A has moved to the physical Q key on an AZERTY target.
        let down = || {
            let mut packet = KeyDown { keycode: 0 }.write();
            packet[1] = 1;
            decode(&packet).unwrap().pop().unwrap()
        };
        let mut french = [None; 26];
        french[0] = Some(12);
        assert_eq!(
            routes.resolve(down(), || french),
            Ok(Some(KeyDown { keycode: 12 }))
        );
        assert_eq!(
            routes.resolve(down(), || unreachable!()),
            Ok(Some(KeyDown { keycode: 12 }))
        );
        let release = |keycode| Record::from(KeyUp { keycode });
        // A second physical press cannot steal the held slot.
        assert!(routes
            .resolve(KeyDown { keycode: 12 }.into(), || unreachable!())
            .is_err());
        assert_eq!(routes.resolve(release(12), || unreachable!()), Ok(None));
        assert_eq!(
            routes.resolve(release(0), || unreachable!()),
            Ok(Some(KeyUp { keycode: 12 }))
        );
        // Losing the mapping must not submit an unintended Ctrl+Q.
        assert!(routes.resolve(down(), || [None; 26]).is_err());
        assert_eq!(routes.resolve(release(0), || unreachable!()), Ok(None));
        assert_eq!(
            routes.resolve(KeyDown { keycode: 0 }.into(), || unreachable!()),
            Ok(Some(KeyDown { keycode: 0 }))
        );
    }

    #[test]
    fn shortcut_hints_are_bounded_and_never_modify_a_modifier_or_release() {
        use InputEvent::{KeyDown, KeyUp};
        for (event, tag) in [
            (KeyDown { keycode: 0 }, 27),
            (KeyDown { keycode: 0x37 }, 1),
            (KeyDown { keycode: 0x31 }, 5),
            (KeyUp { keycode: 12 }, 2),
        ] {
            let mut packet = event.write();
            packet[1] = tag;
            assert!(decode(&packet).is_none());
        }
    }

    #[test]
    fn validate_the_whole_batch_before_injecting_a_key_down() {
        let key = InputEvent::KeyDown { keycode: 36 }.write();
        let bad = InputEvent::MouseMove {
            x: f32::NAN,
            y: 0.5,
            stream: 0,
        }
        .write();
        assert!(decode(&[key, bad].concat()).is_none());
        assert!(decode(&key[..10]).is_none());
        assert!(decode(&key.repeat(513)).is_none());
        assert!(decode(&key).is_some());
    }

    #[test]
    fn a_viewer_without_control_has_no_injector() {
        let (_, requests) = watch::channel(DisplayTarget::new(0));
        let input = Input::new(requests, true).unwrap();
        assert!(input.shortcut_keys.borrow().is_none());
        assert_eq!(input.touch(&[0]), Err("view_only"));
        assert_eq!(
            input.events(&InputEvent::KeyDown { keycode: 0 }.write()),
            Err("view_only")
        );
    }
}
