//! A copy can replace the clipboard with the same paths, even from the same
//! window. XFIXES reports ownership changes without inspecting any payload.
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use x11rb::connection::Connection;
use x11rb::protocol::{
    xfixes::{ConnectionExt as _, SelectionEvent, SelectionEventMask, SelectionNotifyEvent},
    xproto::{Atom, ConnectionExt as _, Window},
    Event,
};
use x11rb::rust_connection::RustConnection;

struct Listener {
    connection: RustConnection,
    selection: Atom,
}

pub(super) fn local_display() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_none_or(|value| value.is_empty())
        && !std::env::var("XDG_SESSION_TYPE").is_ok_and(|ty| ty == "wayland")
        && std::env::var("DISPLAY")
            .is_ok_and(|d| d.strip_prefix("unix/").unwrap_or(&d).starts_with(':'))
}

impl Listener {
    fn open() -> Option<Self> {
        Self::for_selection(b"CLIPBOARD")
    }

    fn for_selection(name: &[u8]) -> Option<Self> {
        let (connection, screen) = x11rb::connect(None).ok()?;
        let root = connection.setup().roots.get(screen)?.root;
        connection.xfixes_query_version(1, 0).ok()?.reply().ok()?;
        let selection = connection.intern_atom(false, name).ok()?.reply().ok()?.atom;
        let events = SelectionEventMask::SET_SELECTION_OWNER
            | SelectionEventMask::SELECTION_WINDOW_DESTROY
            | SelectionEventMask::SELECTION_CLIENT_CLOSE;
        connection
            .xfixes_select_selection_input(root, selection, events)
            .ok()?
            .check()
            .ok()?;
        Some(Self {
            connection,
            selection,
        })
    }
}

#[derive(Default)]
struct State {
    active: Weak<Listener>,
    revision: i64,
    last_copy: Option<(u64, Window)>,
}

/// Ordered on this observation connection, even for two changes from the
/// same owner in a single millisecond. A reconnect cannot reuse the marker.
#[derive(Clone)]
pub(crate) struct FileBoundary {
    listener: Weak<Listener>,
    sequence: u64,
}

impl State {
    fn drain(&mut self, listener: &Listener) -> Option<()> {
        // Use x11rb's extended sequence numbers, not the 16-bit wire field.
        while let Some((event, sequence)) =
            listener.connection.poll_for_event_with_sequence().ok()?
        {
            if let Event::XfixesSelectionNotify(e) = event {
                if authentic(e, listener.selection) {
                    self.revision = self.revision.wrapping_add(1);
                    self.last_copy = (e.subtype == SelectionEvent::SET_SELECTION_OWNER
                        && e.owner != x11rb::NONE)
                        .then_some((sequence, e.owner));
                }
            }
        }
        Some(())
    }
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    opening: tokio::sync::Mutex<()>,
}

/// Clipboard sync and manual transfers share one subscription. The persistent
/// OS worker holds only the weak reference, so disconnect closes the socket.
#[derive(Clone, Default)]
pub(super) struct Clock {
    shared: Arc<Shared>,
    lease: Option<Arc<Listener>>,
}

impl Clock {
    pub(super) async fn observe(&mut self) {
        // Xwayland's bridge can lag the native selection. Keep the path or
        // content comparison there, and on displays without XFIXES.
        if local_display() {
            // Include contention with a concurrent clipboard peer in the
            // same deadline. An absent X server must not hold up startup.
            let _ = tokio::time::timeout(Duration::from_secs(1), self.subscribe()).await;
        }
    }

    async fn subscribe(&mut self) {
        let _opening = self.shared.opening.lock().await;
        self.lease = self
            .shared
            .state
            .lock()
            .ok()
            .and_then(|s| s.active.upgrade());
        if self.lease.is_some() {
            return;
        }
        let Ok(Some(listener)) = tokio::task::spawn_blocking(Listener::open).await else {
            return;
        };
        if let Ok(mut state) = self.shared.state.lock() {
            let lease = Arc::new(listener);
            state.active = Arc::downgrade(&lease);
            state.last_copy = None;
            state.revision = state.revision.wrapping_add(1);
            self.lease = Some(lease);
        }
    }

    pub(super) fn token(&self) -> Option<i64> {
        let mut state = self.shared.state.lock().ok()?;
        let listener = state.active.upgrade()?;
        // Drain available notices only. No timer, background task, window or
        // X11 round trip per poll. X timestamps can coincide within one ms.
        state.drain(&listener)?;
        Some(state.revision)
    }

    /// Establish the attachment boundary immediately, without waiting on
    /// either a clipboard application or a reply while the host session is locked.
    /// For another client's writes only the X server's processing order
    /// is observable. The time that client queued the request is unknown.
    #[cfg(feature = "host")]
    pub(super) fn file_boundary(&self) -> Option<FileBoundary> {
        let listener = self.shared.state.lock().ok()?.active.upgrade()?;
        let sequence = listener.connection.no_operation().ok()?.sequence_number();
        listener.connection.flush().ok()?;
        Some(FileBoundary {
            listener: Arc::downgrade(&listener),
            sequence,
        })
    }

    /// Only the native worker waits for the round trip. Reading the reply
    /// brings all preceding selection notifications into the event queue.
    pub(super) fn confirmed(&self, after: Option<&FileBoundary>) -> Result<Option<i64>, String> {
        let Some(listener) = self
            .shared
            .state
            .lock()
            .map_err(|_| "clipboard_unavailable")?
            .active
            .upgrade()
        else {
            return Ok(None);
        };
        // The copying application and the observer use different sockets.
        // An immediate Offer can reach X first. Give the owner one further
        // dispatch round only when the first result would reject the copy.
        for _ in 0..2 {
            let owner = listener
                .connection
                .get_selection_owner(listener.selection)
                .map_err(|_| "clipboard_unavailable")?
                .reply()
                .map_err(|_| "clipboard_unavailable")?
                .owner;
            let mut state = self
                .shared
                .state
                .lock()
                .map_err(|_| "clipboard_unavailable")?;
            state.drain(&listener).ok_or("clipboard_unavailable")?;
            if let Some(boundary) = after {
                if !boundary.listener.ptr_eq(&state.active) {
                    return Ok(None);
                }
                if !state.last_copy.is_some_and(|(sequence, window)| {
                    sequence >= boundary.sequence && window == owner
                }) {
                    continue;
                }
            }
            return Ok(Some(state.revision));
        }
        Ok(None)
    }
}

fn authentic(event: SelectionNotifyEvent, selection: Atom) -> bool {
    // XSendEvent sets the high bit. A synthetic message is not a fresh copy.
    event.response_type & 0x80 == 0 && event.selection == selection
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthetic_and_unrelated_selection_events_never_unlock_the_previous_clipboard() {
        let event = SelectionNotifyEvent {
            selection: 7,
            response_type: 92,
            ..Default::default()
        };
        assert!(authentic(event, 7));
        assert!(!authentic(event, 9));
        assert!(!authentic(
            SelectionNotifyEvent {
                response_type: 92 | 0x80,
                ..event
            },
            7
        ));
        assert!(Clock::default().token().is_none());
    }

    #[cfg(feature = "host")]
    #[test]
    #[ignore = "run under a private xvfb-run display with XFIXES"]
    fn attachment_sorts_late_same_owner_notices_across_wire_wrap_and_reconnect() {
        // Use a test-only selection. Neither the desktop clipboard nor
        // PRIMARY is touched, and no application needs to serve a payload.
        let name = format!("_OPENBITFUN_TEST_SELECTION_{}", std::process::id());
        let (writer, screen) = x11rb::connect(None).unwrap();
        let owner = writer.setup().roots[screen].root;
        let clock = Clock::default();
        let subscribe = || {
            let listener = Arc::new(Listener::for_selection(name.as_bytes()).unwrap());
            let mut state = clock.shared.state.lock().unwrap();
            state.active = Arc::downgrade(&listener);
            state.last_copy = None;
            listener
        };
        let first = subscribe();
        let selection = first.selection;
        let set = |window: Window| {
            writer
                .set_selection_owner(window, selection, x11rb::CURRENT_TIME)
                .unwrap()
                .check()
                .unwrap();
        };
        set(owner); // Deliberately leave the notification unread.
        let boundary = clock.file_boundary().unwrap();
        assert_eq!(clock.confirmed(Some(&boundary)).unwrap(), None);
        set(owner);
        let before = clock.confirmed(Some(&boundary)).unwrap().unwrap();
        set(owner);
        assert_ne!(clock.confirmed(Some(&boundary)).unwrap().unwrap(), before);

        for _ in 0..=u16::MAX {
            first.connection.no_operation().unwrap().ignore_error();
        }
        let wrapped = clock.file_boundary().unwrap();
        assert!(wrapped.sequence > u64::from(u16::MAX));
        assert_eq!(clock.confirmed(Some(&wrapped)).unwrap(), None);
        set(owner);
        assert!(clock.confirmed(Some(&wrapped)).unwrap().is_some());
        set(x11rb::NONE);
        assert_eq!(clock.confirmed(Some(&wrapped)).unwrap(), None);
        drop(first);
        let _next = subscribe();
        let fresh = clock.file_boundary().unwrap();
        assert_eq!(clock.confirmed(Some(&fresh)).unwrap(), None);
        set(owner);
        assert!(clock.confirmed(Some(&fresh)).unwrap().is_some());
        assert_eq!(clock.confirmed(Some(&boundary)).unwrap(), None);
    }

    #[tokio::test]
    #[ignore = "run under a private xvfb-run display with XFIXES"]
    async fn observations_share_one_connection_and_end_with_the_last_session() {
        use std::os::fd::AsRawFd;

        // Keep Xvfb from resetting itself between sessions when the last
        // client disconnects. Real desktops already have persistent clients.
        let _display = x11rb::connect(None).unwrap();
        let runtime = tokio::runtime::Handle::current().metrics();
        let tasks = runtime.num_alive_tasks();
        let worker = Clock::default();
        let mut previous = None;
        for _ in 0..16 {
            let mut files = worker.clone();
            let mut sync = worker.clone();
            tokio::join!(files.observe(), sync.observe());
            let lease = files.lease.as_ref().unwrap();
            assert!(Arc::ptr_eq(lease, sync.lease.as_ref().unwrap()));
            let fd = lease.connection.stream().as_raw_fd();
            let path = format!("/proc/self/fd/{fd}");
            let socket = std::fs::read_link(&path).unwrap();
            let revision = worker.token().unwrap();
            assert_ne!(previous, Some(revision));
            previous = Some(revision);
            drop(files);
            assert_eq!(worker.token(), previous);
            assert_eq!(std::fs::read_link(&path).unwrap(), socket);
            drop(sync);
            assert!(worker.token().is_none());
            assert_ne!(std::fs::read_link(path).ok(), Some(socket));
        }
        assert_eq!(runtime.num_alive_tasks(), tasks);
    }
}
