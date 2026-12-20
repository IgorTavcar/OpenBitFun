//! One approved portal session owns its PipeWire streams and any granted input devices.
//! The media helper serves a single capture, with a fresh process per host session.
use std::{
    os::fd::OwnedFd,
    sync::{Arc, Mutex, OnceLock, Weak, mpsc},
    time::Duration,
};

use anyhow::{Context, Result};
use ashpd::desktop::{
    ResponseError, Session,
    remote_desktop::{
        DeviceType, KeyState, NotifyPointerAxisOptions, RemoteDesktop, SelectDevicesOptions,
    },
    screencast::{
        CursorMode, IsScreencastSession, Screencast, SelectSourcesOptions, SourceType, Stream,
    },
};

pub struct PortalStream {
    pub node_id: u32,
    /// Logical position and size in the compositor layout, when the portal reports them.
    pub position: Option<(i32, i32)>,
    pub size: Option<(i32, i32)>,
}

pub struct Cast {
    pub fd: OwnedFd,
    pub streams: Vec<PortalStream>,
    /// Dropping it ends the portal session.
    pub session: tokio::sync::oneshot::Sender<()>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum NotApproved {
    Share,
    Input,
}

impl std::fmt::Display for NotApproved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Share => "screen sharing was not approved",
            Self::Input => "keyboard and pointer access was not approved",
        })
    }
}
impl std::error::Error for NotApproved {}

fn approval(error: ashpd::Error) -> anyhow::Error {
    match error {
        ashpd::Error::Response(ResponseError::Cancelled) => NotApproved::Share.into(),
        error => error.into(),
    }
}

enum Request {
    Probe(mpsc::Sender<InputAccess>),
    Share {
        devices: bool,
        result: mpsc::Sender<Result<Cast>>,
    },
}

// A capability query, never a request for permission. The probe and host each
// live in their own short-lived process. Keep the input path fixed per process.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum InputAccess {
    Portal,
    Uinput,
    Unavailable,
}

pub(super) fn input_access() -> InputAccess {
    static SUPPORT: OnceLock<InputAccess> = OnceLock::new();
    *SUPPORT.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        if portal_thread().send(Request::Probe(tx)).is_err() {
            return InputAccess::Unavailable;
        }
        rx.recv_timeout(Duration::from_secs(2))
            .unwrap_or(InputAccess::Unavailable)
    })
}

fn access_from(result: ashpd::Result<ashpd::enumflags2::BitFlags<DeviceType>>) -> InputAccess {
    match result {
        Ok(devices) if devices.contains(DeviceType::Keyboard | DeviceType::Pointer) => {
            InputAccess::Portal
        }
        // E.g. wlroots only exposes ScreenCast. Never change input paths
        // on a timeout, a partial grant, an unavailable bus, or a denial.
        Err(ashpd::Error::PortalNotFound(_)) => InputAccess::Uinput,
        _ => InputAccess::Unavailable,
    }
}

async fn probe() -> InputAccess {
    access_from(async { RemoteDesktop::new().await?.available_device_types().await }.await)
}

static CANCEL: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// A closing helper must dismiss a pending chooser before exiting.
pub fn cancel_pending() {
    CANCEL.notify_one();
}

async fn until_closed(open: impl Future<Output = Result<()>>) -> Result<()> {
    tokio::select! {
        biased;
        _ = CANCEL.notified() => anyhow::bail!("viewer closed during consent"),
        result = open => result,
    }
}

pub(super) fn start(input: bool) -> Result<Cast> {
    let (tx, rx) = mpsc::channel();
    portal_thread()
        .send(Request::Share {
            devices: input && input_access() == InputAccess::Portal,
            result: tx,
        })
        .map_err(|_| anyhow::anyhow!("the portal thread stopped"))?;
    rx.recv().context("portal thread exited")?
}

// ashpd shares a D-Bus connection driven by the runtime that opened it. Keep
// that runtime alive for the probe, the chooser and the entire input session.
fn portal_thread() -> &'static tokio::sync::mpsc::UnboundedSender<Request> {
    static THREAD: OnceLock<tokio::sync::mpsc::UnboundedSender<Request>> = OnceLock::new();
    THREAD.get_or_init(|| {
        let (requests, mut incoming) = tokio::sync::mpsc::unbounded_channel();
        let spawned = std::thread::Builder::new()
            .name("glass-portal".into())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(r) => r,
                    Err(e) => return tracing::warn!("portal runtime: {e}"),
                };
                runtime.block_on(async move {
                    while let Some(request) = incoming.recv().await {
                        tokio::spawn(async move {
                            match request {
                                Request::Probe(reply) => {
                                    let _ = reply.send(probe().await);
                                }
                                Request::Share { devices, result } => {
                                    if let Err(err) = session(devices, &result).await {
                                        let _ = result.send(Err(err));
                                    }
                                }
                            }
                        });
                    }
                });
            });
        if let Err(e) = spawned {
            tracing::warn!("portal thread: {e}");
        }
        requests
    })
}

async fn answered<T>(call: impl Future<Output = ashpd::Result<T>>) -> Result<T> {
    tokio::time::timeout(Duration::from_secs(15), call)
        .await
        .context("screen-cast portal timed out")?
        .map_err(approval)
}

// GNOME 46 can restart its portal after a pending chooser closes. During
// activation the bus name exists before the backend exports RemoteDesktop.
// Retry only CreateSession, before device selection or any consent dialog.
async fn create<T, F: Future<Output = ashpd::Result<T>>>(mut call: impl FnMut() -> F) -> Result<T> {
    answered(async {
        match call().await {
            Err(ashpd::Error::Response(ResponseError::Other)) => {
                tokio::time::sleep(Duration::from_millis(200)).await;
                call().await
            }
            result => result,
        }
    })
    .await
}

async fn select(proxy: &Screencast, session: &Session<impl IsScreencastSession>) -> Result<()> {
    proxy
        .select_sources(
            session,
            SelectSourcesOptions::default()
                .set_cursor_mode(CursorMode::Embedded)
                .set_sources(ashpd::enumflags2::BitFlags::from_flag(SourceType::Monitor))
                .set_multiple(true),
        )
        .await?
        .response()
        .map_err(approval)?;
    Ok(())
}

type Reply = mpsc::Sender<Result<Cast>>;

async fn session(devices: bool, reply: &Reply) -> Result<()> {
    let proxy = answered(Screencast::new()).await?;
    if devices {
        let remote = answered(RemoteDesktop::new()).await?;
        let session = Arc::new(create(|| remote.create_session(Default::default())).await?);
        // SelectDevices and SelectSources must refer to the same session.
        // Never substitute uinput if the user declines either device.
        let result = until_closed(async {
            let wanted = DeviceType::Keyboard | DeviceType::Pointer;
            remote
                .select_devices(
                    &session,
                    SelectDevicesOptions::default().set_devices(wanted),
                )
                .await?
                .response()
                .map_err(approval)?;
            select(&proxy, &session).await?;
            let grant = remote
                .start(&session, None, Default::default())
                .await?
                .response()
                .map_err(approval)?;
            if !grant.devices().contains(wanted) {
                return Err(NotApproved::Input.into());
            }
            let controller = Arc::new(Controller {
                runtime: tokio::runtime::Handle::current(),
                remote,
                session: session.clone(),
                streams: grant
                    .streams()
                    .iter()
                    .map(Stream::pipe_wire_node_id)
                    .collect(),
            });
            *CONTROL.lock().unwrap() = Arc::downgrade(&controller);
            share(&proxy, &session, grant.streams(), reply).await
        })
        .await;
        let _ = answered(session.close()).await;
        result
    } else {
        let session = create(|| proxy.create_session(Default::default())).await?;
        let result = until_closed(async {
            select(&proxy, &session).await?;
            let grant = proxy
                .start(&session, None, Default::default())
                .await?
                .response()
                .map_err(approval)?;
            share(&proxy, &session, grant.streams(), reply).await
        })
        .await;
        let _ = answered(session.close()).await;
        result
    }
}

async fn share(
    proxy: &Screencast,
    session: &Session<impl IsScreencastSession>,
    selected: &[Stream],
    reply: &Reply,
) -> Result<()> {
    anyhow::ensure!(!selected.is_empty(), "no screens were shared");
    let streams = selected
        .iter()
        .map(|s| PortalStream {
            node_id: s.pipe_wire_node_id(),
            position: s.position(),
            size: s.size().filter(|&(w, h)| w > 0 && h > 0),
        })
        .collect();
    let fd = answered(proxy.open_pipe_wire_remote(session, Default::default())).await?;
    let (hold, ended) = tokio::sync::oneshot::channel();
    if reply
        .send(Ok(Cast {
            fd,
            streams,
            session: hold,
        }))
        .is_ok()
    {
        let _ = ended.await;
    }
    Ok(())
}

static CONTROL: Mutex<Weak<Controller>> = Mutex::new(Weak::new());

pub(super) struct Controller {
    runtime: tokio::runtime::Handle,
    remote: RemoteDesktop,
    session: Arc<Session<RemoteDesktop>>,
    streams: Vec<u32>,
}

impl Controller {
    pub(super) fn current() -> Option<Arc<Self>> {
        CONTROL.lock().unwrap().upgrade()
    }

    // The dedicated input thread processes events in order. Bound each call
    // so a stuck portal can't trap a key-up behind unbounded queued motion.
    fn send(&self, call: impl Future<Output = ashpd::Result<()>>) {
        if !super::permissions::has_screen_recording() || !super::permissions::input_active() {
            return;
        }
        let result = self
            .runtime
            .block_on(async { tokio::time::timeout(Duration::from_millis(300), call).await });
        if !matches!(result, Ok(Ok(()))) {
            tracing::warn!("remote desktop portal input failed: {result:?}");
            super::permissions::input_ended();
        }
    }

    pub(super) fn absolute(&self, display: u32, x: f64, y: f64) {
        if let Some(&node) = self.streams.get(display as usize) {
            self.send(self.remote.notify_pointer_motion_absolute(
                &self.session,
                node,
                x,
                y,
                Default::default(),
            ));
        }
    }

    pub(super) fn relative(&self, dx: f32, dy: f32) {
        self.send(self.remote.notify_pointer_motion(
            &self.session,
            dx.into(),
            dy.into(),
            Default::default(),
        ));
    }

    pub(super) fn button(&self, code: u16, down: bool) {
        self.send(self.remote.notify_pointer_button(
            &self.session,
            code.into(),
            state(down),
            Default::default(),
        ));
    }

    pub(super) fn scroll(&self, x: f64, y: f64) {
        // The viewer batches both axes per frame. No separate gesture-end
        // event follows, so each batch needs to complete its own sequence.
        self.send(self.remote.notify_pointer_axis(
            &self.session,
            x,
            y,
            NotifyPointerAxisOptions::default().set_finish(true),
        ));
    }

    pub(super) fn key(&self, code: u16, down: bool) {
        self.send(self.remote.notify_keyboard_keycode(
            &self.session,
            code.into(),
            state(down),
            Default::default(),
        ));
    }
}

fn state(down: bool) -> KeyState {
    if down {
        KeyState::Pressed
    } else {
        KeyState::Released
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ashpd::enumflags2::BitFlags;

    #[test]
    fn only_an_absent_remote_desktop_portal_can_use_existing_device_access() {
        assert_eq!(
            access_from(Ok(DeviceType::Keyboard | DeviceType::Pointer)),
            InputAccess::Portal
        );
        for device in [DeviceType::Keyboard, DeviceType::Pointer] {
            assert_eq!(
                access_from(Ok(BitFlags::from_flag(device))),
                InputAccess::Unavailable
            );
        }
        for err in [ashpd::Error::NoResponse, ResponseError::Cancelled.into()] {
            assert_eq!(access_from(Err(err)), InputAccess::Unavailable);
        }
        let name = "org.freedesktop.portal.RemoteDesktop".try_into().unwrap();
        assert_eq!(
            access_from(Err(ashpd::Error::PortalNotFound(name))),
            InputAccess::Uinput
        );
    }

    #[test]
    fn a_portal_failure_is_not_a_user_cancellation() {
        assert!(approval(ResponseError::Cancelled.into()).is::<NotApproved>());
        assert!(!approval(ResponseError::Other.into()).is::<NotApproved>());
        assert!(!approval(ashpd::Error::NoResponse).is::<NotApproved>());
    }

    #[tokio::test(start_paused = true)]
    async fn backend_activation_can_retry_once_but_cancellation_is_final() {
        for (failure, expected) in [(ResponseError::Cancelled, 1), (ResponseError::Other, 2)] {
            let mut calls = 0;
            let result = create(|| {
                calls += 1;
                std::future::ready(Err::<(), _>(failure.into()))
            })
            .await;
            assert_eq!(calls, expected);
            assert_eq!(result.unwrap_err().is::<NotApproved>(), expected == 1);
        }
    }
}
