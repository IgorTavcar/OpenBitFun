//! Verifies `LinkUdpSocket` (`DataPlaneUdpSocket`) virtual UDP datagrams between
//! two in-process Link nodes without userspace-TCP head-of-line blocking.

use std::sync::Arc;
use std::time::Duration;

use openbitfun_link::{
    DeviceNodeConfig, LinkNode, MeshCredentials, NodeOptions, NodeProfile, NodeRole,
    RelayNodeConfig, LINK_UDP_SAFE_PAYLOAD_BYTES, MESH_SUNSHINE_PORT_FIRST,
    MESH_SUNSHINE_PORT_LAST,
};

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    for slot in &mut raw {
        *slot = rand::random();
    }
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

async fn start_node(
    network: &str,
    secret: &str,
    relay_url: &str,
    device: &str,
    listener_port: u16,
) -> Arc<LinkNode> {
    let credentials = MeshCredentials {
        version: 1,
        network_name: network.to_string(),
        network_secret: secret.to_string(),
        peers: vec![relay_url.to_string()],
        easytier_version: None,
        issued_at: None,
        join_token: None,
        join_token_expires_at: None,
    };
    let config = DeviceNodeConfig {
        instance_name: format!("udp-test-{device}"),
        hostname: device.to_string(),
        credentials,
        listener_port: Some(listener_port),
        inbound_tcp_ports: (
            openbitfun_link::MESH_OBP_PORT_FIRST,
            openbitfun_link::MESH_OBP_PORT_LAST,
        ),
        disable_p2p: false,
    };
    LinkNode::start_with(
        NodeOptions {
            config_toml: config.render_as(NodeRole::Device).unwrap(),
            network_name: network.to_string(),
            hostname: device.to_string(),
            join_token: None,
            status_interval: Duration::from_millis(500),
        },
        NodeProfile {
            role: NodeRole::Device,
            display_name: None,
        },
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn link_udp_socket_exchanges_datagrams_between_in_process_peers() {
    let relay_port = free_port();
    let relay_url = format!("ws://127.0.0.1:{relay_port}/");
    let relay = openbitfun_link::relay::start_relay(&RelayNodeConfig {
        hostname: "udp-test-relay".into(),
        listeners: vec![relay_url.clone()],
        network_name: format!("relay-{}", random_hex(8)),
        network_secret: random_hex(32),
        foreign_relay_bps_limit: 64 << 20,
    })
    .await
    .unwrap();

    let network = format!("obf-udp-{}", random_hex(12));
    let secret = random_hex(24);

    let host = start_node(&network, &secret, &relay_url, "rd-host", free_port()).await;
    let viewer = start_node(&network, &secret, &relay_url, "rd-viewer", free_port()).await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let mut host_ip = None;
    while tokio::time::Instant::now() < deadline {
        let _ = viewer.refresh_status().await;
        if let Some(ip) = viewer.peer_virtual_ip("rd-host").await {
            if viewer.virtual_ip().await.is_some() && host.virtual_ip().await.is_some() {
                host_ip = Some(ip);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let host_ip = host_ip.expect("viewer should discover rd-host virtual IP");
    assert!(viewer.peer_route("rd-host").is_some());

    let host_udp = Arc::new(
        host.bind_udp_in_range(
            MESH_SUNSHINE_PORT_FIRST,
            MESH_SUNSHINE_PORT_LAST,
            Duration::from_secs(10),
        )
        .await
        .unwrap(),
    );
    let viewer_udp = viewer
        .bind_udp_in_range(
            MESH_SUNSHINE_PORT_FIRST,
            MESH_SUNSHINE_PORT_LAST,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
    let target = std::net::SocketAddr::from((host_ip, host_udp.local_addr().port()));

    let payload = vec![0xA5u8; LINK_UDP_SAFE_PAYLOAD_BYTES];
    let host_recv_handle = {
        let host_udp = Arc::clone(&host_udp);
        let expected = payload.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 2048];
            let (n, from) = host_udp.recv_from(&mut buf).await.unwrap();
            assert_eq!(&buf[..n], expected.as_slice());
            host_udp.send_to(b"rd-udp-ack", from).await.unwrap();
        })
    };

    let mut ack_buf = vec![0u8; 256];
    let mut got_ack = false;
    for _ in 0..15 {
        viewer_udp.send_to(&payload, target).await.unwrap();
        if let Ok(Ok((n, _))) = tokio::time::timeout(
            Duration::from_millis(800),
            viewer_udp.recv_from(&mut ack_buf),
        )
        .await
        {
            assert_eq!(&ack_buf[..n], b"rd-udp-ack");
            got_ack = true;
            break;
        }
    }
    assert!(got_ack, "expected UDP ack over Link DataPlaneUdpSocket");
    let _ = tokio::time::timeout(Duration::from_secs(5), host_recv_handle).await;

    for node in [host, viewer, relay] {
        node.stop().await;
    }
}
