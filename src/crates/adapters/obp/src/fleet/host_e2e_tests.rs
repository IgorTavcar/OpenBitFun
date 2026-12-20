//! The fleet host glue end to end, over real mesh listeners, the device
//! handshake and the controller client on loopback TCP: two runtime hosts
//! (`A`, `B`), each with a [`FleetHost`], and a client (`C`) that connects to
//! one of them as another account device.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use super::*;
use crate::client::links::{ConnectFuture, PeerConnector, PeerLinks};
use crate::client::{
    LoopbackConnector, MeshConnectOptions, MeshDialer, MeshObpConnection, MeshObpEvent, MeshTarget,
};
use crate::events::{EventHub, EVENTS_DROPPED_EVENT};
use crate::server::{
    MeshAcceptFuture, MeshIncoming, ObpBackend, ObpDispatchFuture, ObpServer, ObpServerOptions,
    PairKeyFuture,
};

/// Every device of these tests derives the same pair key (the directory
/// would derive it from their X25519 keys; the handshake is the same).
struct SharedKey(String);

impl MeshAuthority for SharedKey {
    fn local_device_id(&self) -> Option<String> {
        Some(self.0.clone())
    }

    fn pair_key<'a>(&'a self, _device_id: &'a str) -> PairKeyFuture<'a> {
        Box::pin(async { Ok([9u8; 32]) })
    }
}

/// A runtime host: `list_miniapps` (a registry `Proxied` command) publishes
/// `count` text chunks tagged with `tag`; fleet verbs go to its fleet.
struct HostBackend {
    hub: Arc<EventHub>,
    fleet: OnceLock<Arc<FleetHost>>,
    instance: OnceLock<String>,
}

impl ObpBackend for HostBackend {
    fn dispatch(&self, command: String, args: Value) -> ObpDispatchFuture {
        let hub = Arc::clone(&self.hub);
        let fleet = self.fleet.get().cloned();
        let instance = self.instance.get().cloned().unwrap_or_default();
        Box::pin(async move {
            if is_fleet_host_command(&command) {
                let Some(fleet) = fleet else {
                    return Err(fleet_unavailable(&command));
                };
                return fleet
                    .dispatch(&command, args, &instance)
                    .await
                    .unwrap_or_else(|| Err("not a fleet verb".into()));
            }
            match command.as_str() {
                "list_miniapps" => {
                    let count = args["request"]["count"].as_u64().unwrap_or(1);
                    let tag = args["request"]["tag"].as_str().unwrap_or_default();
                    for index in 0..count {
                        hub.publish(
                            "agentic://text-chunk",
                            json!({ "tag": tag, "index": index }),
                        );
                    }
                    Ok(json!({ "published": count }))
                }
                "bot_channel_export_handoff" => {
                    let bot_type = args["request"]["botType"].as_str().unwrap_or_default();
                    Ok(json!({
                        "version": 1,
                        "botType": bot_type,
                        "enabled": true,
                        "connection": { "botType": bot_type },
                    }))
                }
                "bot_channel_import_handoff" => {
                    let bot_type = args["request"]["bundle"]["botType"]
                        .as_str()
                        .unwrap_or_default();
                    if bot_type == "feishu" {
                        return Err("simulated target import failure".to_string());
                    }
                    Ok(json!({
                        "botType": bot_type,
                        "state": "listening",
                    }))
                }
                "bot_channel_start" | "bot_channel_unbind" | "bot_channel_set_verbose" => {
                    Ok(json!({ "ok": true }))
                }
                "bot_channel_deliver" => {
                    hub.publish("test://bot-delivered", args["request"].clone());
                    Ok(json!({ "delivered": true }))
                }
                other => Err(format!("{}: {other}", crate::UNSUPPORTED_IN_NATIVE_HOST)),
            }
        })
    }

    fn dispatch_fleet_call(&self, args: Value) -> FleetFuture<'_, Result<Value, FleetCallError>> {
        Box::pin(async move {
            self.fleet
                .get()
                .ok_or_else(|| fleet_unavailable("fleet_call"))?
                .dispatch_fleet_call(args)
                .await
        })
    }

    fn events(&self) -> Arc<EventHub> {
        Arc::clone(&self.hub)
    }

    fn info(&self) -> Value {
        json!({ "version": "9.9.9-fleet-host", "platform": "test" })
    }

    fn is_account_device_host_verb(&self, command: &str) -> bool {
        is_fleet_owner_verb(command)
    }

    fn mesh_capabilities(&self) -> Vec<&'static str> {
        if self.fleet.get().is_some() {
            vec![FLEET_V1_CAPABILITY, FLEET_BOTS_V1_CAPABILITY]
        } else {
            Vec::new()
        }
    }

    fn fleet_mux(&self) -> Option<Arc<FleetMux>> {
        self.fleet.get().map(|fleet| fleet.mux())
    }
}

/// One workspace with one running session.
struct FakeOwner {
    device_id: String,
    instance: String,
    backend: Arc<HostBackend>,
}

impl FleetBackend for FakeOwner {
    fn local_device_id(&self) -> Option<String> {
        Some(self.device_id.clone())
    }

    fn local_facts(&self) -> FleetDeviceFacts {
        FleetDeviceFacts {
            device_id: self.device_id.clone(),
            name: format!("{} name", self.device_id),
            host_kind: FleetHostKind::Desktop,
            is_client_device: true,
            state: FleetDeviceState::Online,
            fleet_protocol: Some(FLEET_PROTOCOL_VERSION),
            host_capabilities: vec![
                FLEET_V1_CAPABILITY.to_string(),
                FLEET_BOTS_V1_CAPABILITY.to_string(),
            ],
            ..FleetDeviceFacts::default()
        }
    }

    fn local_digest(
        &self,
        _request: FleetDigestRequest,
    ) -> FleetFuture<'_, Result<FleetDigest, String>> {
        Box::pin(async move {
            Ok(FleetDigest {
                device_id: self.device_id.clone(),
                instance_id: self.instance.clone(),
                revision: 1,
                full: true,
                // The same workspace id on every device: still two rows.
                workspaces: vec![FleetWorkspace {
                    device_id: self.device_id.clone(),
                    workspace_id: "local_same".into(),
                    name: "repo".into(),
                    root_path: "/src/repo".into(),
                    kind: FleetWorkspaceKind::Local,
                    ..FleetWorkspace::default()
                }],
                sessions: vec![FleetSession {
                    device_id: self.device_id.clone(),
                    workspace_id: "local_same".into(),
                    session_id: format!("s-{}", self.device_id),
                    title: "turn".into(),
                    agent_type: "agentic".into(),
                    status: FleetSessionStatus::Running,
                    last_activity_ms: 5,
                    ..FleetSession::default()
                }],
                bots: if self.device_id == "bot-b" {
                    Some(vec![openbitfun_product_domains::fleet::FleetBotChannel {
                        bot_type: "weixin".into(),
                        state: openbitfun_product_domains::fleet::FleetBotState::Listening,
                        configured: true,
                        paired: true,
                        enabled: true,
                        listener_running: true,
                        bound_device_id: Some("bot-a".into()),
                        bound_session_id: Some("s-bot-a".into()),
                        ..openbitfun_product_domains::fleet::FleetBotChannel::default()
                    }])
                } else {
                    Some(Vec::new())
                },
                ..FleetDigest::default()
            })
        })
    }

    fn check_peer_update(&self) -> FleetFuture<'_, Result<FleetPeerUpdateCheckResponse, String>> {
        Box::pin(async move {
            self.backend
                .hub
                .publish("test://peer-update-checked", json!({}));
            Ok(FleetPeerUpdateCheckResponse {
                current_version: "2.0.0-beta.11".into(),
                latest_version: Some("2.0.0-beta.12".into()),
            })
        })
    }

    fn dispatch_local(
        &self,
        command: String,
        args: Value,
    ) -> FleetFuture<'_, Result<Value, FleetCallError>> {
        Box::pin(dispatch_as_account_device(
            self.backend.as_ref(),
            &self.device_id,
            command,
            args,
        ))
    }
}

/// The other host, always online on the device network.
struct FixedPresence(Vec<FleetPeerPresence>);

impl FleetPresenceSource for FixedPresence {
    fn presence(&self) -> FleetFuture<'_, Vec<FleetPeerPresence>> {
        let presence = self.0.clone();
        Box::pin(async move { presence })
    }
}

/// Loopback TCP on an ephemeral port as the device network.
struct EphemeralIncoming {
    listener: tokio::net::TcpListener,
    port: u16,
}

impl MeshIncoming for EphemeralIncoming {
    fn accept(&self) -> MeshAcceptFuture<'_> {
        Box::pin(async move {
            loop {
                if let Ok((stream, peer)) = self.listener.accept().await {
                    let _ = stream.set_nodelay(true);
                    return Some((Box::new(stream) as Box<dyn MeshIo>, peer));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
    }

    fn port(&self) -> Option<u16> {
        Some(self.port)
    }
}

/// Reaches devices at known ports.
struct PortConnector {
    dialer: MeshDialer,
    ports: Arc<std::sync::Mutex<HashMap<String, u16>>>,
}

impl PeerConnector for PortConnector {
    fn connect(&self, device_id: String, options: MeshConnectOptions) -> ConnectFuture {
        let dialer = self.dialer.clone();
        let port = self.ports.lock().unwrap().get(&device_id).copied();
        Box::pin(async move {
            let Some(port) = port else {
                return Err(format!("mesh_unreachable: device {device_id} is not known"));
            };
            let target = MeshTarget {
                device_id,
                virtual_ip: Ipv4Addr::new(10, 126, 126, 8),
                port: Some(port),
            };
            dialer.connect(&target, options).await
        })
    }

    fn route(&self, _device_id: &str) -> Option<(String, Option<f64>)> {
        Some(("p2p".to_string(), Some(0.5)))
    }
}

struct Host {
    id: String,
    server: Arc<ObpServer>,
    hub: Arc<EventHub>,
    fleet: Arc<FleetHost>,
    port: u16,
    _dir: tempfile::TempDir,
}

type Ports = Arc<std::sync::Mutex<HashMap<String, u16>>>;

async fn host(id: &str, peer: &str, ports: &Ports) -> Host {
    let presence = vec![FleetPeerPresence {
        device_id: peer.to_string(),
        name: format!("{peer} name"),
        host_kind: FleetHostKind::Desktop,
        online: true,
        mesh: true,
        route: None,
        version: Some("9.9.9".into()),
        as_of_ms: 1,
        unsupported: None,
    }];
    host_with(id, presence, None, ports).await
}

/// A host with the given presence whose links also dial the account's cloud
/// node through `cloud` (`None`: a host without a cloud dialer).
async fn host_with(
    id: &str,
    presence: Vec<FleetPeerPresence>,
    cloud: Option<Arc<crate::client::cloud::CloudNodeConnector>>,
    ports: &Ports,
) -> Host {
    let dir = tempfile::tempdir().unwrap();
    let hub = EventHub::new(1024);
    let backend = Arc::new(HostBackend {
        hub: Arc::clone(&hub),
        fleet: OnceLock::new(),
        instance: OnceLock::new(),
    });
    let mut options = ObpServerOptions::new(dir.path().join("obp"));
    options.loopback_port = 0;
    let server = ObpServer::new(Arc::clone(&backend) as Arc<dyn ObpBackend>, options).unwrap();
    let instance = server.instance_id().to_string();
    backend.instance.set(instance.clone()).unwrap();
    let authority: Arc<dyn MeshAuthority> = Arc::new(SharedKey(id.to_string()));
    let devices: Arc<dyn PeerConnector> = Arc::new(PortConnector {
        dialer: MeshDialer {
            connector: Arc::new(LoopbackConnector),
            authority: Arc::clone(&authority),
        },
        ports: Arc::clone(ports),
    });
    let links = PeerLinks::new(crate::client::cloud::WithCloudNode::new(devices, cloud));
    let presence = Arc::new(FixedPresence(presence));
    let fleet = FleetHost::start(
        id.to_string(),
        FleetHostParts {
            backend: Arc::new(FakeOwner {
                device_id: id.to_string(),
                instance,
                backend: Arc::clone(&backend),
            }),
            links,
            presence,
            authority: Arc::clone(&authority),
            hub: Arc::clone(&hub),
            cache_path: Some(super::super::index::index_cache_path(dir.path())),
            config: FleetSyncConfig {
                presence_poll: Duration::from_millis(200),
                retry_min: Duration::from_millis(100),
                retry_max: Duration::from_millis(500),
                ..FleetSyncConfig::default()
            },
            on_local_event: None,
        },
    );
    assert!(backend.fleet.set(Arc::clone(&fleet)).is_ok());
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let addr = std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    server
        .start_mesh_with(
            authority,
            Arc::new(EphemeralIncoming { listener, port }),
            addr,
        )
        .await
        .unwrap();
    ports.lock().unwrap().insert(id.to_string(), port);
    Host {
        id: id.to_string(),
        server,
        hub,
        fleet,
        port,
        _dir: dir,
    }
}

async fn connect(client: &str, to: &Host, fleet: Option<Value>) -> MeshObpConnection {
    MeshDialer {
        connector: Arc::new(LoopbackConnector),
        authority: Arc::new(SharedKey(client.to_string())),
    }
    .connect(
        &MeshTarget {
            device_id: to.id.clone(),
            virtual_ip: Ipv4Addr::new(10, 126, 126, 8),
            port: Some(to.port),
        },
        MeshConnectOptions {
            fleet,
            ..MeshConnectOptions::default()
        },
    )
    .await
    .unwrap()
}

/// Polls `fleet_navigator` until `done` holds (10 s at most).
async fn navigator_until(
    connection: &MeshObpConnection,
    done: impl Fn(&FleetNavigator) -> bool,
) -> FleetNavigator {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let value = connection
            .call("fleet_navigator", json!({ "request": {} }))
            .await
            .unwrap();
        let navigator: FleetNavigator = serde_json::from_value(value).unwrap();
        if done(&navigator) || tokio::time::Instant::now() >= deadline {
            return navigator;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fleet_check_update_probes_a_peer_after_it_comes_online_and_from_the_menu() {
    let ports: Ports = Arc::default();
    let a = host("check-a", "check-b", &ports).await;
    a.fleet.refresh_peer_updates();
    let b = host("check-b", "check-a", &ports).await;
    let mut checked = b.hub.subscribe(Some(0));
    let wait_for_check = |batch: crate::events::EventBatch| {
        batch
            .events
            .iter()
            .any(|event| event.event == "test://peer-update-checked")
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while !wait_for_check(checked.next_batch(256).await) {}
    })
    .await
    .expect("controller's check reached the peer that connected afterward");
    let client = connect(
        "check-client",
        &a,
        Some(json!({ "protocol": 1, "cursor": {} })),
    )
    .await;
    let response = client
        .call(
            FLEET_CHECK_PEER_UPDATE,
            json!({ "request": { "deviceId": "check-b" } }),
        )
        .await
        .unwrap();
    assert_eq!(response["latestVersion"], "2.0.0-beta.12");
    assert_eq!(response["currentVersion"], "2.0.0-beta.11");
    a.fleet.shutdown();
    a.server.shutdown();
    b.fleet.shutdown();
    b.server.shutdown();
}

async fn read_until(
    connection: &MeshObpConnection,
    done: impl Fn(&[MeshObpEvent]) -> bool,
) -> Vec<MeshObpEvent> {
    let mut seen = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !done(&seen) {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(left, connection.next_event()).await {
            Ok(Some(event)) => seen.push(event),
            _ => break,
        }
    }
    seen
}

fn chunks<'a>(events: &'a [MeshObpEvent], origin: &str, tag: &str) -> Vec<&'a MeshObpEvent> {
    events
        .iter()
        .filter(|event| event.origin.as_deref() == Some(origin))
        .filter(|event| event.event == "agentic://text-chunk" && event.payload["tag"] == tag)
        .collect()
}

async fn follow(connection: &MeshObpConnection, device_id: &str) {
    let answer = connection
        .call(
            "fleet_subscribe",
            json!({ "request": { "follow": { device_id: { "all": true } } } }),
        )
        .await
        .unwrap();
    assert_eq!(answer["applied"], true);
}

/// Losing a real authenticated session can leave the next handshake stuck
/// on the old route. A new route should start another dial without waiting for
/// the transport timeout, even when there were no fleet events.
#[tokio::test]
async fn new_route_recovers_a_stalled_authenticated_link() {
    use openbitfun_link::{MeshState, MeshStatus};
    use tokio::sync::watch;

    struct ChangingRoute {
        inner: PortConnector,
        status: watch::Sender<MeshStatus>,
        attempts: watch::Sender<u32>,
    }
    impl PeerConnector for ChangingRoute {
        fn connect(&self, device_id: String, options: MeshConnectOptions) -> ConnectFuture {
            self.attempts.send_modify(|n| *n += 1);
            if *self.attempts.borrow() == 2 {
                return Box::pin(std::future::pending());
            }
            self.inner.connect(device_id, options)
        }

        fn route_updates(&self, _: &str) -> Option<watch::Receiver<MeshStatus>> {
            Some(self.status.subscribe())
        }

        fn route(&self, id: &str) -> Option<(String, Option<f64>)> {
            self.inner.route(id)
        }
    }
    let ports: Ports = Arc::default();
    let old = host_with("route-peer", vec![], None, &ports).await;
    let mut status = MeshStatus::new(MeshState::Running, None);
    status.virtual_ip = Some("10.0.0.1".into());
    let (attempts, mut observed) = watch::channel(0);
    let connector = Arc::new(ChangingRoute {
        inner: PortConnector {
            dialer: MeshDialer {
                connector: Arc::new(LoopbackConnector),
                authority: Arc::new(SharedKey("route-client".into())),
            },
            ports: Arc::clone(&ports),
        },
        status: watch::channel(status).0,
        attempts,
    });
    let links = PeerLinks::new(connector.clone());
    links.connect("route-peer").await.unwrap();
    old.fleet.shutdown();
    old.server.shutdown();
    tokio::time::timeout(Duration::from_secs(3), observed.wait_for(|n| *n == 2))
        .await
        .unwrap()
        .unwrap();
    let new = host_with("route-peer", vec![], None, &ports).await;
    connector.status.send_modify(|status| {
        status.peers.push(serde_json::from_value(json!({
        "peerId":"r", "hostname":"route-peer", "virtualIp":"10.0.0.2", "path":"relayed", "hops":2
    })).unwrap())
    });
    tokio::time::timeout(Duration::from_millis(500), observed.wait_for(|n| *n >= 3))
        .await
        .unwrap()
        .unwrap();
    let mut arrivals = links.arrivals();
    tokio::time::timeout(Duration::from_secs(3), async {
        while links.state_of("route-peer").await.unwrap().0 != LinkState::Connected {
            arrivals.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(
        links
            .call(
                "route-peer",
                "list_miniapps",
                json!({"request":{"count":1}})
            )
            .await
            .unwrap(),
        json!({"published":1})
    );
    links.disconnect_all().await;
    new.fleet.shutdown();
    new.server.shutdown();
}

/// A client on `A` sees both hosts in one navigator (the same workspace id on
/// two devices stays two rows), a `fleet_call` aimed at `B` runs on `B` and
/// its events reach the client tagged with origin `B`, and owner errors and
/// fleet refusals come back as they are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fleet_navigator_and_forwarded_call_over_two_hosts() {
    let ports: Ports = Arc::default();
    let a = host("fh-a", "fh-b", &ports).await;
    let b = host("fh-b", "fh-a", &ports).await;
    let client = connect(
        "fh-client",
        &a,
        Some(json!({ "protocol": 1, "cursor": {} })),
    )
    .await;
    assert!(client.hello()["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!(FLEET_V1_CAPABILITY)));
    assert_eq!(client.hello()["fleet"]["deviceId"], "fh-a");

    let navigator = navigator_until(&client, |navigator| {
        navigator
            .devices
            .iter()
            .all(|device| !device.workspaces.is_empty())
            && navigator.devices.len() == 2
    })
    .await;
    let ids: Vec<&str> = navigator
        .devices
        .iter()
        .map(|d| d.device_id.as_str())
        .collect();
    assert_eq!(navigator.devices.len(), 2, "{ids:?}");
    for device in &navigator.devices {
        assert_eq!(device.workspaces.len(), 1, "{}", device.device_id);
        assert_eq!(device.workspaces[0].workspace_id, "local_same");
        assert_eq!(device.workspaces[0].device_id, device.device_id);
        assert_eq!(device.workspaces[0].sessions.len(), 1);
    }
    assert_eq!(navigator.totals.running, 2);

    follow(&client, "fh-b").await;
    // Give the entry's link to B time to widen to the whole stream.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let answer = client
        .call(
            "fleet_call",
            json!({ "request": { "target": "fh-b", "command": "list_miniapps",
                    "args": { "request": { "count": 2, "tag": "turn" } } } }),
        )
        .await
        .unwrap();
    assert_eq!(answer, json!({ "published": 2 }));
    let events = read_until(&client, |seen| chunks(seen, "fh-b", "turn").len() >= 2).await;
    let from_b = chunks(&events, "fh-b", "turn");
    assert_eq!(from_b.len(), 2, "{events:?}");
    assert_eq!(
        from_b[0].origin_instance.as_deref(),
        Some(b.server.instance_id())
    );

    // Run here when this host is the target; the allowlist is the same.
    let local = client
        .call(
            "fleet_call",
            json!({ "request": { "target": "fh-a", "command": "list_miniapps",
                    "args": { "request": { "count": 1, "tag": "here" } } } }),
        )
        .await
        .unwrap();
    assert_eq!(local["published"], 1);
    let refused = client
        .call(
            "fleet_call",
            json!({ "request": { "target": "fh-b", "command": "account_delete_device", "args": {} } }),
        )
        .await
        .unwrap_err();
    assert!(
        refused.message.starts_with("forbidden_for_scope:"),
        "{refused}"
    );
    assert!(refused.data.unwrap().get("reason").is_none());
    let unknown = "newer_device_command";
    let direct = client.call(unknown, json!({})).await.unwrap_err();
    assert_eq!(direct.code, -32003);
    assert_eq!(
        direct.data.unwrap(),
        json!({
            "kind": "forbidden", "command": unknown, "scope": "account-device", "reason": "unknown_command"
        })
    );
    for target in ["fh-a", "fh-b"] {
        let routed = client
            .call(
                "fleet_call",
                json!({
                    "request": { "target": target, "command": unknown, "args": {} }
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(routed.message, direct.message);
        assert_eq!(routed.code, -32000);
        assert_eq!(
            routed.data.unwrap(),
            json!({
                "kind": "command", "command": "fleet_call", "reason": "unknown_command", "unknownCommand": unknown
            })
        );
    }
    let nested = client
        .call(
            "fleet_call",
            json!({ "request": { "target": "fh-b", "command": "fleet_navigator", "args": {} } }),
        )
        .await
        .unwrap_err();
    assert!(nested.message.starts_with(FLEET_NESTED_CALL), "{nested}");
    let owner = client
        .call(
            "fleet_call",
            json!({ "request": { "command": "get_session_permission_mode",
                    "args": { "request": { "sessionId": "s-fh-b" } } } }),
        )
        .await
        .unwrap_err();
    // Resolved to B from the index, where the backend answers its own error.
    assert!(
        owner.message.contains("get_session_permission_mode"),
        "{owner}"
    );

    client.close().await;
    a.fleet.shutdown();
    b.fleet.shutdown();
    a.server.shutdown();
    b.server.shutdown();
}

/// The client loses its entry `A` and re-enters through `B` with its vector
/// cursor: every event `B` published, before and during the switch, arrives
/// exactly once; `A`'s origin, now unreachable, is resumed from what `B`
/// holds of it or reported dropped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failover_a_to_b_vector_cursor_no_loss_no_dup() {
    let ports: Ports = Arc::default();
    let a = host("fo-a", "fo-b", &ports).await;
    let b = host("fo-b", "fo-a", &ports).await;
    let first = connect(
        "fo-client",
        &a,
        Some(json!({ "protocol": 1, "cursor": {} })),
    )
    .await;
    follow(&first, "fo-b").await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let mut cursor = FleetCursor::default();
    b.hub
        .publish("agentic://text-chunk", json!({ "tag": "b", "index": 0 }));
    b.hub
        .publish("agentic://text-chunk", json!({ "tag": "b", "index": 1 }));
    a.hub
        .publish("agentic://text-chunk", json!({ "tag": "a", "index": 0 }));
    let seen = read_until(&first, |seen| {
        chunks(seen, "fo-b", "b").len() >= 2 && chunks(seen, "fo-a", "a").len() >= 1
    })
    .await;
    let mut delivered: Vec<(String, u64)> = Vec::new();
    for event in &seen {
        if let (Some(origin), Some(instance)) = (&event.origin, &event.origin_instance) {
            assert!(
                !cursor.has_seen(origin, instance, event.seq),
                "duplicate {event:?}"
            );
            cursor.advance(origin, instance, event.seq);
            if event.event == "agentic://text-chunk" {
                delivered.push((origin.clone(), event.payload["index"].as_u64().unwrap()));
            }
        }
    }
    assert_eq!(chunks(&seen, "fo-b", "b").len(), 2, "{seen:?}");

    // The entry goes away; B keeps working meanwhile.
    a.fleet.shutdown();
    a.server.shutdown();
    first.close().await;
    b.hub
        .publish("agentic://text-chunk", json!({ "tag": "b", "index": 2 }));
    b.hub
        .publish("agentic://text-chunk", json!({ "tag": "b", "index": 3 }));

    let cursor_json = serde_json::to_value(&cursor).unwrap();
    let second = connect(
        "fo-client",
        &b,
        Some(json!({ "protocol": 1, "cursor": cursor_json })),
    )
    .await;
    let states = second.hello()["fleet"]["cursorState"].clone();
    assert_eq!(states["fo-b"], "resumed", "{states}");
    // A's origin: whatever B's link to A still holds (A is gone, so
    // nothing newer exists), or dropped; never an error.
    assert!(
        matches!(states["fo-a"].as_str(), Some("resumed" | "dropped")),
        "{states}"
    );
    b.hub
        .publish("agentic://text-chunk", json!({ "tag": "b", "index": 4 }));
    let resumed = read_until(&second, |seen| chunks(seen, "fo-b", "b").len() >= 3).await;
    for event in &resumed {
        if event.event == EVENTS_DROPPED_EVENT {
            // Only A's origin may be dropped.
            assert_eq!(event.payload["origin"], "fo-a", "{event:?}");
            continue;
        }
        let (Some(origin), Some(instance)) = (&event.origin, &event.origin_instance) else {
            continue;
        };
        assert!(
            !cursor.has_seen(origin, instance, event.seq),
            "duplicate {event:?}"
        );
        cursor.advance(origin, instance, event.seq);
        if event.event == "agentic://text-chunk" {
            delivered.push((origin.clone(), event.payload["index"].as_u64().unwrap()));
        }
    }
    let from_b: Vec<u64> = delivered
        .iter()
        .filter(|(origin, _)| origin == "fo-b")
        .map(|(_, index)| *index)
        .collect();
    assert_eq!(from_b, [0, 1, 2, 3, 4], "no loss, no duplicate");
    second.close().await;
    b.fleet.shutdown();
    b.server.shutdown();
}

/// The account's cloud node (an in-process fake behind the cloud
/// connector) as a fleet peer: listed first, online once its link is up,
/// never polled for workspaces, and `superagent_*` aimed at it are forwarded
/// with its answers and errors unchanged.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cloud_node_leads_the_navigator_and_answers_forwarded_calls() {
    use crate::client::cloud::tests::{fake_cloud_node, TcpOpener, CLOUD_ID};
    use crate::client::cloud::CloudNodeConnector;

    let node = fake_cloud_node([9u8; 32], true).await;
    let ports: Ports = Arc::default();
    let cloud = FleetPeerPresence {
        device_id: CLOUD_ID.to_string(),
        name: "OpenBitFun".into(),
        host_kind: FleetHostKind::Cloud,
        online: true,
        mesh: true,
        as_of_ms: 1,
        ..FleetPeerPresence::default()
    };
    let a = host_with(
        "fc-a",
        vec![cloud],
        Some(CloudNodeConnector::new(
            Arc::new(TcpOpener(node.addr)),
            Arc::new(SharedKey("fc-a".into())),
            "openbitfun-test/1".into(),
        )),
        &ports,
    )
    .await;
    let client = connect(
        "fc-client",
        &a,
        Some(json!({ "protocol": 1, "cursor": {} })),
    )
    .await;
    // The entry's index link reaches the node.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while node.log.lock().unwrap().clients.is_empty() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(node.log.lock().unwrap().clients, ["fc-a"]);
    let navigator = navigator_until(&client, |navigator| navigator.devices.len() == 2).await;
    let ids: Vec<&str> = navigator
        .devices
        .iter()
        .map(|device| device.device_id.as_str())
        .collect();
    assert_eq!(
        ids,
        [CLOUD_ID, "fc-a"],
        "the cloud node leads the navigator"
    );
    let node_row = &navigator.devices[0];
    assert_eq!(node_row.host_kind, FleetHostKind::Cloud);
    assert_eq!(node_row.state, FleetDeviceState::Online, "{node_row:?}");
    assert!(node_row.workspaces.is_empty());

    let status = client
        .call(
            "fleet_call",
            json!({ "request": { "target": CLOUD_ID, "command": "superagent_status",
                    "args": { "request": {} } } }),
        )
        .await
        .unwrap();
    assert_eq!(status, json!({ "enabled": true, "deviceId": CLOUD_ID }));
    let refused = client
        .call(
            "fleet_call",
            json!({ "request": { "target": CLOUD_ID, "command": "get_config", "args": {} } }),
        )
        .await
        .unwrap_err();
    assert!(
        refused
            .message
            .starts_with(crate::UNSUPPORTED_IN_NATIVE_HOST),
        "the node's own error passes through: {refused}"
    );
    // Superagent commands aimed at a runtime host are answered unsupported.
    let wrong = client
        .call(
            "fleet_call",
            json!({ "request": { "target": "fc-a", "command": "superagent_status", "args": {} } }),
        )
        .await
        .unwrap_err();
    assert!(
        wrong.message.starts_with(crate::UNSUPPORTED_IN_NATIVE_HOST),
        "{wrong}"
    );
    let calls: Vec<String> = node
        .log
        .lock()
        .unwrap()
        .calls
        .iter()
        .map(|(command, _)| command.clone())
        .collect();
    assert_eq!(
        calls,
        ["superagent_status", "get_config"],
        "the node is never polled for workspaces or digests"
    );

    client.close().await;
    a.fleet.shutdown();
    a.server.shutdown();
}

/// An entry without a cloud dialer (built before the connector, or on a
/// host that cannot reach the account server) still lists the node from its
/// directory row, as `unknown` with a reason, and gates calls to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_without_the_cloud_connector_lists_the_node_unknown_and_gated() {
    use crate::client::cloud::tests::CLOUD_ID;

    let ports: Ports = Arc::default();
    let directory = vec![FleetDirectoryDevice {
        device_id: CLOUD_ID.into(),
        name: "OpenBitFun".into(),
        kind: Some("cloud_agent".into()),
        online: false,
        version: None,
        last_seen_ms: None,
    }];
    let presence = merge_presence("fc-old", &[], Some(&directory), 1);
    let old = host_with("fc-old", presence, None, &ports).await;
    let client = connect(
        "fc-client",
        &old,
        Some(json!({ "protocol": 1, "cursor": {} })),
    )
    .await;
    let navigator = navigator_until(&client, |navigator| navigator.devices.len() == 2).await;
    let node_row = &navigator.devices[0];
    assert_eq!(node_row.device_id, CLOUD_ID);
    assert_eq!(node_row.state, FleetDeviceState::Unknown);
    assert_eq!(
        node_row.state_reason.as_deref(),
        Some("cloud_connector_unavailable")
    );
    let gated = client
        .call(
            "fleet_call",
            json!({ "request": { "target": CLOUD_ID, "command": "superagent_status", "args": {} } }),
        )
        .await
        .unwrap_err();
    assert!(gated.message.starts_with(FLEET_DEVICE_OFFLINE), "{gated}");

    client.close().await;
    old.fleet.shutdown();
    old.server.shutdown();
}

/// Native desktop `fleet_events` (detached `FleetMux::poll`) must receive
/// events from a peer that connects *after* `fleet_subscribe`, even when
/// events arrive before the first poll or between zero-wait polls.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_fleet_events_receives_events_from_peer_connected_after_subscribe() {
    let ports: Ports = Arc::default();
    let a = host("de-a", "de-b", &ports).await;

    // Subscribe to `de-b` BEFORE `de-b` exists or has any link.
    let mut follow = std::collections::BTreeMap::new();
    follow.insert(
        "de-b".to_string(),
        FleetFollow {
            all: Some(true),
            sessions: None,
            terminals: None,
        },
    );
    a.fleet
        .subscribe(FleetSubscribeRequest { follow })
        .await
        .unwrap();

    // First detached poll while `de-b` is absent: empty.
    let initial = a
        .fleet
        .events(FleetEventsRequest {
            cursor: FleetCursor::default(),
            wait_ms: Some(0),
        })
        .await;
    assert!(initial.events.is_empty());

    // Now `de-b` comes online after subscribe.
    let b = host("de-b", "de-a", &ports).await;

    // Wait until `de-a` has linked to `de-b` (first detached poll discovers `de-b`
    // and persists its starting position in `ClientState.start`, returning empty).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let _ = a
            .fleet
            .events(FleetEventsRequest {
                cursor: FleetCursor::default(),
                wait_ms: Some(0),
            })
            .await;
        if a.fleet.index().device_state("de-b") == Some(FleetDeviceState::Online) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "de-b did not come online in time"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Publish an event *between* zero-wait detached polls while the caller's
    // cursor still does not mention `de-b`.
    b.hub.publish(
        "agentic://text-chunk",
        json!({ "tag": "late", "index": 42 }),
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut got_late = false;
    while tokio::time::Instant::now() < deadline {
        let response = a
            .fleet
            .events(FleetEventsRequest {
                cursor: FleetCursor::default(),
                wait_ms: Some(0),
            })
            .await;
        if response.events.iter().any(|frame| {
            frame.origin == "de-b"
                && frame.event == "agentic://text-chunk"
                && frame.payload["tag"] == "late"
                && frame.payload["index"] == 42
        }) {
            got_late = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        got_late,
        "detached fleet_events missed event published by peer connected after subscribe"
    );

    a.fleet.shutdown();
    b.fleet.shutdown();
    a.server.shutdown();
    b.server.shutdown();
}

/// A host's own commands never depend on its device network: with the
/// network off (`FleetHost::start_local`) a `fleet_call` aimed here runs
/// through the local dispatcher under the `account-device` allowlist, the
/// navigator lists this device alone, and a call aimed at another device is
/// refused as `fleet_device_offline: <id> (device_network_off)`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_local_only_fleet_runs_its_own_commands_and_refuses_other_devices() {
    let hub = EventHub::new(256);
    let backend = Arc::new(HostBackend {
        hub: Arc::clone(&hub),
        fleet: OnceLock::new(),
        instance: OnceLock::new(),
    });
    backend.instance.set("inst-local".into()).unwrap();
    let fleet = FleetHost::start_local(
        "desk-solo".into(),
        Arc::new(FakeOwner {
            device_id: "desk-solo".into(),
            instance: "inst-local".into(),
            backend: Arc::clone(&backend),
        }),
        Arc::clone(&hub),
        None,
    );
    assert!(fleet.is_local_only());
    assert!(backend.fleet.set(Arc::clone(&fleet)).is_ok());

    let call = |target: Option<&str>, command: &str| {
        let mut request = json!({ "command": command, "args": { "request": { "count": 0 } } });
        if let Some(target) = target {
            request["target"] = json!(target);
        }
        json!({ "request": request })
    };
    let here = fleet
        .dispatch(
            "fleet_call",
            call(Some("desk-solo"), "list_miniapps"),
            "inst-local",
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(here, json!({ "published": 0 }));

    let elsewhere = fleet
        .dispatch(
            "fleet_call",
            call(Some("laptop-2"), "list_miniapps"),
            "inst-local",
        )
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(
        elsewhere,
        "fleet_device_offline: laptop-2 (device_network_off)"
    );

    // The allowlist is the same as with the network on.
    let forbidden = fleet
        .dispatch(
            "fleet_call",
            call(Some("desk-solo"), "account_login"),
            "inst-local",
        )
        .await
        .unwrap()
        .unwrap_err();
    assert!(forbidden.contains("account_login"), "{forbidden}");

    let mut devices = Vec::new();
    for _ in 0..50 {
        let view = fleet.router().navigator(FleetNavigatorRequest::default());
        devices = view.devices;
        if devices.iter().any(|device| !device.workspaces.is_empty()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let ids: Vec<&str> = devices
        .iter()
        .map(|device| device.device_id.as_str())
        .collect();
    assert_eq!(ids, ["desk-solo"]);
    assert_eq!(devices[0].workspaces.len(), 1);
    // The Inbox answers too (nothing dialed).
    assert!(fleet
        .dispatch("fleet_attention", json!({ "request": {} }), "inst-local")
        .await
        .unwrap()
        .is_ok());
    fleet.shutdown();
}

/// A host with no fleet at all (the CLI between sign-out and Link stopping)
/// still runs a `fleet_call` aimed at itself, with the same verdict and
/// allowlist; another target is the readable `device_network_off` refusal.
#[tokio::test]
async fn fleet_call_without_a_fleet_runs_here_and_refuses_elsewhere() {
    let backend = HostBackend {
        hub: EventHub::new(16),
        fleet: OnceLock::new(),
        instance: OnceLock::new(),
    };
    let args = |target: Option<&str>, command: &str| {
        let mut request = json!({ "command": command, "args": { "request": { "count": 0 } } });
        if let Some(target) = target {
            request["target"] = json!(target);
        }
        json!({ "request": request })
    };
    let here = fleet_call_without_fleet(&backend, "cli-1", &args(Some("cli-1"), "list_miniapps"))
        .await
        .unwrap();
    assert_eq!(here, json!({ "published": 0 }));
    let other = fleet_call_without_fleet(&backend, "cli-1", &args(Some("desk-9"), "list_miniapps"))
        .await
        .unwrap_err()
        .into_message();
    assert_eq!(other, "fleet_device_offline: desk-9 (device_network_off)");
    let nested = fleet_call_without_fleet(&backend, "cli-1", &args(None, "fleet_navigator"))
        .await
        .unwrap_err()
        .into_message();
    assert!(nested.starts_with("fleet_nested_call:"), "{nested}");
    let forbidden =
        fleet_call_without_fleet(&backend, "cli-1", &args(Some("cli-1"), "account_login"))
            .await
            .unwrap_err();
    assert_eq!(forbidden.code, -32003);
}

#[tokio::test]
async fn fleet_bots_projection_migration_rollback_and_force_unbind() {
    use std::sync::Mutex;

    struct BotTestBackend {
        device_id: String,
        calls: Arc<Mutex<Vec<(String, String)>>>,
        fail_import_on: Arc<Mutex<Option<String>>>,
        bots: Arc<Mutex<Vec<FleetBotChannel>>>,
    }

    impl FleetBackend for BotTestBackend {
        fn local_device_id(&self) -> Option<String> {
            Some(self.device_id.clone())
        }

        fn local_facts(&self) -> FleetDeviceFacts {
            FleetDeviceFacts {
                device_id: self.device_id.clone(),
                name: self.device_id.clone(),
                host_kind: FleetHostKind::Desktop,
                state: FleetDeviceState::Online,
                fleet_protocol: Some(FLEET_PROTOCOL_VERSION),
                host_capabilities: vec![
                    FLEET_V1_CAPABILITY.to_string(),
                    FLEET_BOTS_V1_CAPABILITY.to_string(),
                ],
                is_client_device: true,
                ..FleetDeviceFacts::default()
            }
        }

        fn local_digest(
            &self,
            _request: FleetDigestRequest,
        ) -> FleetFuture<'_, Result<FleetDigest, String>> {
            let device_id = self.device_id.clone();
            let bots = self.bots.lock().unwrap().clone();
            Box::pin(async move {
                Ok(FleetDigest {
                    device_id,
                    instance_id: "inst-bot".into(),
                    revision: 1,
                    full: true,
                    bots: Some(bots),
                    ..FleetDigest::default()
                })
            })
        }

        fn dispatch_local(
            &self,
            command: String,
            args: Value,
        ) -> FleetFuture<'_, Result<Value, FleetCallError>> {
            let device_id = self.device_id.clone();
            let calls = Arc::clone(&self.calls);
            let fail_import_on = Arc::clone(&self.fail_import_on);
            Box::pin(async move {
                calls
                    .lock()
                    .unwrap()
                    .push((device_id.clone(), command.clone()));
                match command.as_str() {
                    "bot_channel_export_handoff" => Ok(json!({
                        "version": 1,
                        "botType": args["request"]["botType"],
                        "enabled": true,
                        "connection": { "botType": args["request"]["botType"] },
                    })),
                    "bot_channel_import_handoff" => {
                        if fail_import_on.lock().unwrap().as_deref() == Some(device_id.as_str()) {
                            return Err(FleetCallError::command("import boom"));
                        }
                        Ok(json!({
                            "botType": args["request"]["bundle"]["botType"],
                            "state": "listening",
                        }))
                    }
                    "bot_channel_start" | "bot_channel_unbind" | "bot_channel_set_verbose" => {
                        Ok(json!({ "ok": true }))
                    }
                    other => Err(FleetCallError::command(format!("unsupported: {other}"))),
                }
            })
        }
    }

    let calls = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let fail_import_on = Arc::new(Mutex::new(Some("ubuntu".to_string())));
    let bots = Arc::new(Mutex::new(vec![FleetBotChannel {
        bot_type: "weixin".into(),
        state: FleetBotState::Listening,
        configured: true,
        paired: true,
        enabled: true,
        listener_running: true,
        ..FleetBotChannel::default()
    }]));

    let hub = EventHub::new(32);
    let backend = Arc::new(BotTestBackend {
        device_id: "mac".into(),
        calls: Arc::clone(&calls),
        fail_import_on: Arc::clone(&fail_import_on),
        bots: Arc::clone(&bots),
    });

    let fleet = FleetHost::start_local("mac".into(), backend, hub, None);
    let replica = crate::fleet::replica::AccountReplica::open("mac", None);
    replica
        .put(
            "bots",
            "telegram",
            json!({
                "v": {
                    "botType": "telegram",
                    "ownerDeviceId": "offline-box",
                    "ownerDeviceName": "OfflineBox",
                    "enabled": true,
                    "paired": true
                }
            }),
        )
        .unwrap();
    let _sync = fleet.attach_replica(Arc::clone(&replica));

    // Seed local digest into the index so `fleet_bots` sees mac's WeChat channel.
    for _ in 0..40 {
        if fleet
            .bots()
            .channels
            .iter()
            .any(|c| c.bot_type == "weixin" && c.state == FleetBotState::Listening)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Check `fleet_bots`: WeChat is live on mac, Telegram is HostOffline from replica.
    let view = fleet.bots();
    let wx = view
        .channels
        .iter()
        .find(|c| c.bot_type == "weixin")
        .unwrap();
    assert_eq!(wx.state, FleetBotState::Listening);
    assert_eq!(wx.owner_device_id.as_deref(), Some("mac"));
    let tg = view
        .channels
        .iter()
        .find(|c| c.bot_type == "telegram")
        .unwrap();
    assert_eq!(tg.state, FleetBotState::HostOffline);
    assert_eq!(tg.owner_device_id.as_deref(), Some("offline-box"));
    assert!(tg.can_force_unbind);

    // Offline force-unbind tombstones `bots/telegram` so it disappears immediately.
    let forced = fleet
        .bot_force_unbind(FleetBotForceUnbindRequest {
            bot_type: "telegram".into(),
        })
        .await
        .unwrap();
    assert!(!forced.unbound_live);
    assert!(forced.replica_revoked);
    assert!(replica.get("bots", "telegram").unwrap().is_tombstone());
    let after_force = fleet.bots();
    let tg_after = after_force
        .channels
        .iter()
        .find(|c| c.bot_type == "telegram")
        .unwrap();
    assert_eq!(tg_after.state, FleetBotState::Unconnected);

    // Two-host real OBP mesh test: live migration (success + rollback on target
    // error) and account-wide verbose fanout over real TCP device handshakes.
    let ports: Ports = Arc::new(std::sync::Mutex::new(HashMap::new()));
    let a = host("bot-a", "bot-b", &ports).await;
    let b = host("bot-b", "bot-a", &ports).await;
    for _ in 0..60 {
        let ready = a
            .fleet
            .bots()
            .host_candidates
            .iter()
            .filter(|c| c.state == FleetDeviceState::Online && c.supports_bots_v1)
            .count();
        if ready >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let migrated = a
        .fleet
        .bot_migrate(FleetBotMigrateRequest {
            bot_type: "weixin".into(),
            from_device_id: "bot-a".into(),
            to_device_id: "bot-b".into(),
        })
        .await
        .unwrap();
    assert_eq!(migrated.bot_type, "weixin");
    assert_eq!(migrated.from_device_id, "bot-a");
    assert_eq!(migrated.to_device_id, "bot-b");
    assert_eq!(migrated.state, FleetBotState::Listening);

    // Simulated import failure on target triggers rollback and returns error.
    let err = a
        .fleet
        .bot_migrate(FleetBotMigrateRequest {
            bot_type: "feishu".into(),
            from_device_id: "bot-a".into(),
            to_device_id: "bot-b".into(),
        })
        .await
        .unwrap_err();
    assert!(err.contains("simulated target import failure"), "{err}");

    // Account-wide verbose fanout hits both online hosts.
    let verbose = a
        .fleet
        .bot_set_verbose(FleetBotSetVerboseRequest { verbose: true })
        .await
        .unwrap();
    assert!(verbose.verbose);
    assert_eq!(verbose.updated_device_ids.len(), 2);

    // Direct cross-device push (`fleet_bot_deliver`) from `bot-a` resolves live
    // channel owner `bot-b` from Fleet digests and delivers over 1-hop E2E Link.
    for _ in 0..40 {
        if a.fleet.bots().channels.iter().any(|ch| {
            ch.bot_type == "weixin"
                && ch.owner_device_id.as_deref() == Some("bot-b")
                && ch.bound_device_id.as_deref() == Some("bot-a")
                && ch.bound_session_id.as_deref() == Some("s-bot-a")
        }) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let delivered = a
        .fleet
        .bot_deliver(
            openbitfun_product_domains::fleet::BotChannelDeliverRequest {
                bot_type: "weixin".into(),
                chat_id: Some("wx-peer-1".into()),
                payload:
                    openbitfun_product_domains::fleet::BotChannelDeliveryPayload::ProcessSegment {
                        turn_id: "turn-e2e-1".into(),
                        text: "Live paragraph pushed from bot-a".into(),
                    },
            },
        )
        .await
        .unwrap();
    assert!(delivered.delivered);
    assert_eq!(delivered.owner_device_id.as_deref(), Some("bot-b"));

    // Pushing to an unconnected channel degrades loudly with `bot_channel_offline`.
    let offline_err = a
        .fleet
        .bot_deliver(
            openbitfun_product_domains::fleet::BotChannelDeliverRequest {
                bot_type: "telegram".into(),
                chat_id: None,
                payload:
                    openbitfun_product_domains::fleet::BotChannelDeliveryPayload::ProcessSegment {
                        turn_id: "turn-e2e-2".into(),
                        text: "unreachable".into(),
                    },
            },
        )
        .await
        .unwrap_err();
    assert!(offline_err.contains("bot_channel_offline"), "{offline_err}");

    a.fleet.shutdown();
    b.fleet.shutdown();
    fleet.shutdown();
}

/// Real end-to-end `PeerLinks` drop + reconnect between two `FleetHost` instances:
/// stopping and restarting B's mesh listener drops the WebSocket; `PeerLinks`
/// reconnects automatically, `LinksPeerTransport::pump_index_events` emits
/// `Disconnected` then `Reconnected`, and A's `FleetIndex` returns B to `Online`
/// in ~1s instead of stalling on the 5-minute `anti_entropy` timer.
#[tokio::test]
async fn real_peer_links_reconnect_restores_online_without_waiting_for_anti_entropy() {
    let ports: Ports = Arc::default();
    let a = host("rec-a", "rec-b", &ports).await;
    let b = host("rec-b", "rec-a", &ports).await;

    // Wait for initial sync so rec-b is Online on rec-a.
    let mut online = false;
    for _ in 0..100 {
        if a.fleet
            .index()
            .device_facts("rec-b")
            .is_some_and(|f| f.state == FleetDeviceState::Online)
        {
            online = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(online, "rec-b should reach Online initially");

    // Tear down B's mesh listener (simulating a dropped OBP connection).
    b.server.stop_mesh();
    let mut stale = false;
    for _ in 0..100 {
        if a.fleet
            .index()
            .device_facts("rec-b")
            .is_some_and(|f| f.state == FleetDeviceState::Stale)
        {
            stale = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert!(
        stale,
        "rec-b should transition to Stale when the OBP link drops"
    );
    assert_eq!(
        a.fleet
            .index()
            .device_facts("rec-b")
            .unwrap()
            .version
            .as_deref(),
        Some("9.9.9-fleet-host"),
        "cached live hello version must survive transient disconnect"
    );

    // Bring B's mesh listener back up on a new ephemeral port and update the connector.
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let new_port = listener.local_addr().unwrap().port();
    let addr = std::net::SocketAddr::from((Ipv4Addr::LOCALHOST, new_port));
    b.server
        .start_mesh_with(
            Arc::new(SharedKey("rec-b".into())),
            Arc::new(EphemeralIncoming {
                listener,
                port: new_port,
            }),
            addr,
        )
        .await
        .unwrap();
    ports.lock().unwrap().insert("rec-b".into(), new_port);

    // PeerLinks reconnects and emits Reconnected -> FleetSync immediately heals rec-b to Online.
    let mut recovered = false;
    for _ in 0..150 {
        if a.fleet
            .index()
            .device_facts("rec-b")
            .is_some_and(|f| f.state == FleetDeviceState::Online)
        {
            recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        recovered,
        "rec-b must recover from Stale to Online promptly after PeerLinks reconnects"
    );

    // Forwarded call works immediately after recovery.
    let res = a
        .fleet
        .router()
        .fleet_call(FleetCallRequest {
            target: Some("rec-b".into()),
            command: "list_miniapps".into(),
            args: json!({ "request": { "count": 0 } }),
        })
        .await
        .unwrap();
    assert_eq!(res["published"], 0);

    a.fleet.shutdown();
    b.fleet.shutdown();
    a.server.stop_mesh();
    b.server.stop_mesh();
}
