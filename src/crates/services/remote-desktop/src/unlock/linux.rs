//! Read the current logind session over D-Bus, once per sampling interval.
//! Neither foreground transfers nor clipboard polls start operating system
//! processes. Only a verified, active, local graphical session can be unlocked.
mod pam;

use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;
use tokio::time::timeout;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};
use zbus::Connection;
use zeroize::Zeroizing;

use super::ScreenState;

const LOGIN: &str = "org.freedesktop.login1";
const MANAGER: &str = "/org/freedesktop/login1";
const AUTO: &str = "/org/freedesktop/login1/session/auto";
const NEED_LOGIN: &str =
    "unlock_linux_loginctl_required: an active local graphical logind session is required";

#[derive(Debug, Clone, PartialEq, Eq)]
struct Session {
    id: String,
    state: ScreenState,
    graphical: bool,
    locked_hint: bool,
    locker_owner: Option<String>,
}

impl Session {
    fn record_locker(&mut self, owner: String, active: bool) {
        self.locker_owner = Some(owner);
        // A desktop lock can only restrict logind's decision, never relax it.
        if active {
            self.state = ScreenState::Locked;
        }
    }

    fn same_desktop(&self, other: &Self) -> bool {
        self.graphical
            && other.graphical
            && self.id == other.id
            && self.locker_owner == other.locker_owner
    }

    fn can_lock(&self, session_id: Option<&str>) -> bool {
        self.graphical && session_id.is_none_or(|id| self.id == id)
    }
}

static BUS: Mutex<Option<Connection>> = Mutex::const_new(None);
static SESSION_BUS: Mutex<Option<Connection>> = Mutex::const_new(None);
static CURRENT: RwLock<Option<(Instant, Session)>> = RwLock::new(None);

pub(super) fn is_supported() -> bool {
    true
}

pub(super) fn current_username() -> String {
    super::username_for_uid(unsafe { libc::geteuid() }).unwrap_or_default()
}

fn current(max_age: Duration) -> Option<Session> {
    let guard = CURRENT.read().ok()?;
    let (time, session) = guard.as_ref()?;
    (time.elapsed() <= max_age).then(|| session.clone())
}

pub(super) fn screen_state() -> ScreenState {
    current(Duration::from_secs(1)).map_or(ScreenState::Unavailable, |s| s.state)
}

fn configured(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|value| !value.is_empty())
}

/// Display variables select the capture backend, never the authority to use it.
pub(super) fn headless() -> bool {
    !configured("DISPLAY") && !configured("WAYLAND_DISPLAY")
}

fn parse_session(
    mut values: HashMap<String, OwnedValue>,
    uid: u32,
    standalone_x11: bool,
) -> Option<Session> {
    let (owner, _): (u32, OwnedObjectPath) = values.remove("User")?.try_into().ok()?;
    let id = String::try_from(values.remove("Id")?).ok()?;
    let kind = String::try_from(values.remove("Type")?).ok()?;
    let active = bool::try_from(values.remove("Active")?).ok()?;
    let remote = bool::try_from(values.remove("Remote")?).ok()?;
    let locked = bool::try_from(values.remove("LockedHint")?).ok()?;
    let class = String::try_from(values.remove("Class")?).ok()?;
    if owner != uid || id.is_empty() || !active || !matches!(class.as_str(), "user" | "user-early")
    {
        return None;
    }
    let graphical = matches!(kind.as_str(), "x11" | "wayland") && !remote;
    // Xvfb started by a headless CLI has no logind graphical seat. It is
    // usable as a virtual display only, never as an OS unlock destination.
    if !graphical && !(standalone_x11 && !locked && matches!(kind.as_str(), "tty" | "unspecified"))
    {
        return None;
    }
    Some(Session {
        id,
        state: if locked {
            ScreenState::Locked
        } else {
            ScreenState::Available
        },
        graphical,
        locked_hint: locked,
        locker_owner: None,
    })
}

// Xfce 4.18 receives logind Lock/Unlock, but does not set LockedHint on a
// local lock. Query the active screensaver without auto-starting it. Its
// disappearance or replacement during an unlock is not an acknowledgement.
async fn check_desktop_locker(session: &mut Session) -> Option<()> {
    let mut slot = SESSION_BUS.lock().await;
    if slot.is_none() {
        *slot = Some(Connection::session().await.ok()?);
    }
    let bus = slot.as_ref()?;
    let dbus = zbus::fdo::DBusProxy::new(bus).await.ok()?;
    let name = "org.xfce.ScreenSaver";
    let owner = match dbus.get_name_owner(name.try_into().ok()?).await {
        Ok(owner) => owner,
        Err(zbus::fdo::Error::NameHasNoOwner(_)) => return Some(()),
        Err(_) => return None,
    };
    let message = bus
        .call_method(
            Some(owner.as_str()),
            "/org/xfce/ScreenSaver",
            Some(name),
            "GetActive",
            &(),
        )
        .await
        .ok()?;
    session.record_locker(owner.to_string(), message.body().deserialize().ok()?);
    Some(())
}

async fn query(bus: &Connection) -> Option<Session> {
    let message = bus
        .call_method(
            Some(LOGIN),
            AUTO,
            Some("org.freedesktop.DBus.Properties"),
            "GetAll",
            &"org.freedesktop.login1.Session",
        )
        .await
        .ok()?;
    let values: HashMap<String, OwnedValue> = message.body().deserialize().ok()?;
    let uid = unsafe { libc::geteuid() };
    // Match the media helper's X11 selection, including an empty Wayland variable.
    let has_x11 = configured("DISPLAY") && !configured("WAYLAND_DISPLAY");
    let mut session = parse_session(values, uid, has_x11)?;
    if session.graphical {
        check_desktop_locker(&mut session).await?;
    } else {
        // A remote shell on a workstation must not treat the workstation's
        // locked display as its own private, unprotected X server.
        type Entry = (String, u32, String, String, OwnedObjectPath);
        let list = bus
            .call_method(
                Some(LOGIN),
                MANAGER,
                Some("org.freedesktop.login1.Manager"),
                "ListSessions",
                &(),
            )
            .await
            .ok()?;
        let sessions: Vec<Entry> = list.body().deserialize().ok()?;
        if sessions
            .iter()
            .any(|(_, user, _, seat, _)| *user == uid && !seat.is_empty())
        {
            return None;
        }
    }
    Some(session)
}

async fn refresh_session(force: bool) -> Option<Session> {
    let mut slot = BUS.lock().await;
    if !force {
        if let Some(s) = current(Duration::from_millis(75)) {
            return Some(s);
        }
    }
    let result = timeout(Duration::from_millis(750), async {
        if slot.is_none() {
            *slot = Some(Connection::system().await.ok()?);
        }
        query(slot.as_ref()?).await
    })
    .await
    .ok()
    .flatten();
    if result.is_none() {
        *slot = None;
        *SESSION_BUS.lock().await = None;
    }
    *CURRENT.write().ok()? = result.clone().map(|s| (Instant::now(), s));
    result
}

pub(super) async fn refresh() {
    refresh_session(false).await;
}

fn lock_target(session: &Session) -> bool {
    !headless() && session.can_lock(std::env::var("XDG_SESSION_ID").ok().as_deref())
}

pub(super) fn supports_lock() -> bool {
    current(Duration::from_secs(1)).is_some_and(|s| lock_target(&s))
}

// Xfce 4.18 also reports GetActive while displaying an unlocked idle saver.
// Check that its explicit logind Lock handler is enabled before accepting
// GetActive from the original locker. The upstream default is true.
async fn xfce_lock_enabled() -> Option<bool> {
    let bus = SESSION_BUS.lock().await.clone()?;
    let message = bus
        .call_method(
            Some("org.xfce.Xfconf"),
            "/org/xfce/Xfconf",
            Some("org.xfce.Xfconf"),
            "GetAllProperties",
            &("xfce4-screensaver", "/"),
        )
        .await
        .ok()?;
    let mut props: HashMap<String, OwnedValue> = message.body().deserialize().ok()?;
    match props.remove("/lock/enabled") {
        Some(v) => bool::try_from(v).ok(),
        None => Some(true),
    }
}

pub(super) async fn lock_current(allowed: &(dyn Fn() -> bool + Send + Sync)) -> Result<(), String> {
    // Resolve the caller again. Never use LockSessions, a default seat, or
    // the ID of a graphical login supplied by the controller.
    let initial = refresh_session(true).await;
    super::require_lock_session(allowed)?;
    let initial = initial.filter(lock_target).ok_or("lock_unsupported")?;
    if initial.locked_hint {
        return Ok(());
    }
    let bus = BUS.lock().await.clone().ok_or("lock_unsupported")?;
    super::require_lock_session(allowed)?;
    bus.call_method(
        Some(LOGIN),
        MANAGER,
        Some("org.freedesktop.login1.Manager"),
        "LockSession",
        &initial.id,
    )
    .await
    .map_err(|_| "lock_failed")?;
    // logind only emits a signal. No listener, a user switch or a replaced
    // screensaver must never be reported as success.
    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let session = refresh_session(true).await.ok_or("lock_not_confirmed")?;
        if !initial.same_desktop(&session) {
            break;
        }
        if session.locked_hint {
            return Ok(());
        }
        if session.state == ScreenState::Locked && session.locker_owner.is_some() {
            return match xfce_lock_enabled().await {
                Some(true) => Ok(()),
                Some(false) => Err("lock_failed".into()),
                None => Err("lock_not_confirmed".into()),
            };
        }
    }
    Err("lock_not_confirmed".into())
}

pub(super) fn verify_local_password(username: &str, password: &str) -> Result<(), String> {
    super::check_account(username, &current_username())?;
    super::check_password(password)?;
    if !current(Duration::from_secs(1)).is_some_and(|s| s.graphical) {
        return Err(NEED_LOGIN.into());
    }
    pam::verify(username, password)
}

pub(super) async fn setup_reason() -> Option<String> {
    if !current(Duration::from_secs(1)).is_some_and(|s| s.graphical) {
        Some("unlock_linux_loginctl_required".into())
    } else if !pam::available() {
        Some("unlock_auth_failed".into())
    } else {
        None
    }
}

pub(super) async fn ensure_helper_ready(_username: &str) -> Result<(), String> {
    refresh().await;
    setup_reason().await.map_or(Ok(()), Err)
}

pub(super) async fn unlock_screen(
    username: &str,
    password: &str,
    allowed: &(dyn Fn() -> bool + Sync),
) -> Result<(), String> {
    let initial = refresh_session(true)
        .await
        .filter(|s| s.graphical)
        .ok_or(NEED_LOGIN)?;
    if !initial.state.needs_unlock()? {
        return Ok(());
    }
    let user = username.to_owned();
    let pass = Zeroizing::new(password.to_owned());
    if !allowed() {
        return Err("unlock_disabled".into());
    }
    timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || verify_local_password(&user, &pass)),
    )
    .await
    .map_err(|_| "unlock_auth_failed: PAM timeout")?
    .map_err(|_| "unlock_auth_failed: PAM worker failed")??;
    // PAM confirmed the password and current account policy. logind still
    // decides whether this unprivileged process may unlock its own session.
    if refresh_session(true).await.as_ref() != Some(&initial) {
        return Err("unlock_not_confirmed".into());
    }
    let bus = BUS.lock().await.clone().ok_or(NEED_LOGIN)?;
    if !allowed() {
        return Err("unlock_disabled".into());
    }
    timeout(
        Duration::from_secs(3),
        bus.call_method(
            Some(LOGIN),
            MANAGER,
            Some("org.freedesktop.login1.Manager"),
            "UnlockSession",
            &initial.id,
        ),
    )
    .await
    .map_err(|_| "unlock_not_confirmed: logind timeout")?
    .map_err(|_| "unlock_auth_failed: logind refused to unlock this session")?;
    for _ in 0..16 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if !allowed() {
            return Err("unlock_disabled".into());
        }
        let session = refresh_session(true).await.ok_or(NEED_LOGIN)?;
        if !initial.same_desktop(&session) {
            return Err("unlock_not_confirmed".into());
        }
        if session.state == ScreenState::Available {
            return Ok(());
        }
    }
    Err("unlock_still_locked: desktop did not acknowledge logind unlock".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn properties(kind: &str, remote: bool, locked: bool) -> HashMap<String, OwnedValue> {
        use zbus::zvariant::{Str, Value};
        let user = Value::from((501u32, OwnedObjectPath::try_from("/example/user").unwrap()));
        HashMap::from([
            ("User".into(), user.try_into().unwrap()),
            ("Id".into(), Str::from("fixture").into()),
            ("Type".into(), Str::from(kind.to_string()).into()),
            ("Class".into(), Str::from("user").into()),
            ("Active".into(), true.into()),
            ("Remote".into(), remote.into()),
            ("LockedHint".into(), locked.into()),
        ])
    }

    #[test]
    fn only_active_local_graphical_owner_can_be_unlocked() {
        for kind in ["x11", "wayland"] {
            let session = parse_session(properties(kind, false, true), 501, false).unwrap();
            assert!(session.graphical);
            assert_eq!(session.state, ScreenState::Locked);
            assert!(session.locked_hint);
            assert!(session.can_lock(Some("fixture")));
            assert!(!session.can_lock(Some("other")));
            assert!(parse_session(properties(kind, true, true), 501, true).is_none());
            assert!(parse_session(properties(kind, false, true), 502, true).is_none());
            let mut switched = properties(kind, false, false);
            switched.insert("Active".into(), false.into());
            assert!(parse_session(switched, 501, false).is_none());
            let mut unknown = properties(kind, false, false);
            unknown.remove("LockedHint");
            assert!(parse_session(unknown, 501, false).is_none());
        }
        assert!(parse_session(properties("tty", true, true), 501, true).is_none());
        let headless = parse_session(properties("tty", true, false), 501, true).unwrap();
        assert!(!headless.graphical);
        assert!(!headless.can_lock(None));
    }

    #[test]
    fn desktop_locker_only_restricts_and_must_acknowledge_its_own_unlock() {
        for login_locked in [false, true] {
            let original =
                parse_session(properties("x11", false, login_locked), 501, false).unwrap();
            let mut active = original.clone();
            active.record_locker(":1.3".into(), true);
            assert_eq!(active.state, ScreenState::Locked);
            assert_eq!(active.locked_hint, login_locked);
            assert!(!active.same_desktop(&original));
            let mut idle = original.clone();
            idle.record_locker(":1.3".into(), false);
            assert!(active.same_desktop(&idle));
            assert_eq!(idle.state, original.state);
            idle.record_locker(":1.4".into(), false);
            assert!(!active.same_desktop(&idle));
        }
    }

    #[test]
    fn rejects_invalid_values_before_pam() {
        assert!(verify_local_password("other-fixture", "fake")
            .unwrap_err()
            .starts_with("unlock_invalid_username"));
        assert!(verify_local_password(&current_username(), "")
            .unwrap_err()
            .starts_with("unlock_password_required"));
    }

    #[tokio::test]
    #[ignore = "requires an isolated headless X11 session under systemd-logind"]
    async fn headless_logind_snapshot_does_not_start_processes_or_target_a_login() {
        let session = refresh_session(true)
            .await
            .expect("headless logind session");
        assert_eq!(session.state, ScreenState::Available);
        assert!(!session.graphical);
        assert!(setup_reason().await.is_some());
        assert!(pam::available());
        let start = Instant::now();
        for _ in 0..10_000 {
            assert_eq!(screen_state(), ScreenState::Available);
        }
        eprintln!("10k cached lock reads took {:?}", start.elapsed());
    }
}
