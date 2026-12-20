//! Session teardown covers the phone's OBP handles and loopback WebView
//! listener, even when no UI event observes Link changing state.
use super::*;
use std::sync::atomic::AtomicBool;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

struct Store(Arc<AtomicBool>);

impl SecretStore for Store {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(Some(serde_json::to_vec(&json!({
            "deviceId": crypto::new_device_id(),
            "account": {
                "userId": "phone-account", "deviceSecret": crypto::encode_secret(&[9; 32]),
                "directoryToken": "directory",
                "tokens": {"accessToken": "access", "accessExpiresAt": account::now_secs() + 600,
                           "refreshToken": "refresh", "refreshExpiresAt": account::now_secs() + 1200}
            }
        })).unwrap()))
    }

    fn save(&self, bytes: &[u8]) -> Result<(), String> {
        assert!(serde_json::from_slice::<Record>(bytes)
            .unwrap()
            .account
            .is_none());
        if self.0.load(Ordering::Relaxed) {
            return Err("sign-out storage unavailable".into());
        }
        Ok(())
    }

    fn kind(&self) -> &'static str {
        "memory"
    }
}

fn phone(fail: Arc<AtomicBool>) -> Arc<Controller> {
    let endpoint = "http://127.0.0.1:0".to_string();
    let config = Config {
        auth_url: endpoint.clone(),
        directory_url: endpoint,
        data_dir: std::env::temp_dir().join(format!("obf-session-{}", crypto::new_device_id())),
    };
    Controller::load(config, Box::new(Store(fail))).unwrap()
}

fn pending_connection(phone: &Controller) -> Arc<DeviceLink> {
    let link = Arc::new(DeviceLink::new(
        "desk".into(),
        LinkDialer::Custom(Arc::new(|_| Box::pin(std::future::pending()))),
        None,
    ));
    lock(&phone.connections).insert(1, link.clone());
    link
}

#[tokio::test]
async fn link_rejection_retires_the_viewer_and_obp_but_an_outage_does_not() {
    for status in [503, 401, 403] {
        timeout(Duration::from_secs(5), async {
            let issuer = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let phone = phone(Arc::default());
            let mut options = LinkOptions::from_environment(phone.config.data_dir.clone(), "test");
            options.issuer_url = format!("http://{}", issuer.local_addr().unwrap());
            options.preferred_listener_port = None;
            options.role = NodeRole::Controller;
            let link = Link::start(options, Arc::new(LinkSession::new(&phone)));
            *lock(&phone.link) = Some(Arc::clone(&link));
            let (mut request, _) = issuer.accept().await.unwrap();
            let mut bytes = [0; 2048];
            assert!(request.read(&mut bytes).await.unwrap() > 0);
            let transfer = phone.tunnels.account();
            let connection = pending_connection(&phone);
            let call = connection.invoke("remote_desktop_control".into(), "{}".into());
            tokio::pin!(call);
            assert!(futures::poll!(call.as_mut()).is_pending());
            let open =
                || phone.open_tcp_tunnel(crypto::new_device_id(), 48011, Some("rd-session".into()));
            let viewer = open().await.unwrap();
            let addr = (
                Ipv4Addr::LOCALHOST,
                viewer["localPort"].as_u64().unwrap() as u16,
            );
            let id = viewer["tunnelId"].as_u64().unwrap() as u32;
            assert!(TcpStream::connect(addr).await.is_ok());
            let files = || phone.tunnels.with_files(id, |_, _, _| Ok(()));
            files().unwrap();
            request
                .write_all(
                    format!(
                        "HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            while link.status().state != MeshState::Failed {
                tokio::task::yield_now().await;
            }
            if status == 503 {
                assert!(phone.device_link(1).is_ok());
                assert!(!transfer.has_changed().unwrap());
                assert!(TcpStream::connect(addr).await.is_ok());
                files().unwrap();
                phone.close_all();
            } else {
                assert!(phone.device_link(1).is_err());
                assert!(call.await.is_err());
                assert!(transfer.has_changed().unwrap());
                assert_eq!(files().unwrap_err(), "transfer_unknown");
                assert!(open().await.unwrap_err().starts_with("signed_out:"));
                while TcpStream::connect(addr).await.is_ok() {
                    tokio::task::yield_now().await;
                }
            }
            assert!(!phone.restore().await.is_null(), "identity record is kept");
            link.shutdown().await;
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn delayed_rejection_cannot_close_a_new_sign_in_on_the_same_device() {
    let phone = phone(Arc::default());
    let session = LinkSession::new(&phone);
    let account = session.identity().await.unwrap();
    session.access_token().await.unwrap();
    let old = session.credentials_rejected(&account);
    // A successful login replaces the discovery generation even if the
    // account and phone ids are unchanged.
    phone.close_all();
    let files = phone.tunnels.account();
    let _connection = pending_connection(&phone);
    session.credentials_rejected(&account).await;
    session.access_token().await.unwrap();
    old.await;
    for wrong in [
        AccountIdentity {
            user_id: "other".into(),
            ..account.clone()
        },
        AccountIdentity {
            device_id: "other".into(),
            ..account.clone()
        },
    ] {
        session.credentials_rejected(&wrong).await;
    }
    assert!(phone.device_link(1).is_ok());
    assert!(!files.has_changed().unwrap());
    session.credentials_rejected(&account).await;
    assert!(phone.device_link(1).is_err());
    assert!(files.has_changed().unwrap());
}

#[tokio::test]
async fn failed_sign_out_save_still_retires_every_handle_and_can_be_retried() {
    let fail = Arc::new(AtomicBool::new(true));
    let phone = phone(Arc::clone(&fail));
    let files = phone.tunnels.account();
    let connection = pending_connection(&phone);
    for _ in 0..2 {
        assert_eq!(
            phone.sign_out().await.unwrap_err(),
            "sign-out storage unavailable"
        );
        assert!(phone.restore().await.is_null());
        assert!(phone.device_link(1).is_err());
        assert!(connection.closed.load(Ordering::Acquire));
        assert!(files.has_changed().unwrap());
    }
    fail.store(false, Ordering::Relaxed);
    phone.sign_out().await.unwrap();
}
