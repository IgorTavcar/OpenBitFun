//! The phone's real TLS/WebSocket client and file worker against a scripted
//! desktop. Lose replies after accepting a block, committing and reading.
//! A redial must keep the authenticated target, session, transfer and cursor.

use super::*;
use crate::obp::tests::{dial_with, scripted_device_with_control, ScriptedSession};
use base64::{engine::general_purpose::STANDARD, Engine};
use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopControlAction as Control, RemoteDesktopFileAction as Action,
    RemoteDesktopTransferPhase as Phase,
};
use openbitfun_remote_desktop::sandbox_transfer::{PickerStaging, SandboxTransfer};
use sha2::{Digest, Sha256};
use std::fs;

const TARGET: &str = "desk-1";
const SESSION: &str = "rd-file-test";
const NAME: &str = "测试文件.bin";
const UPLOAD: &str = "eaa9b82f-d09b-493f-9eca-07d6ce180958";
const DOWNLOAD: &str = "821f0102-64ab-4784-a133-63eb3a47b1db";

struct Exports(PathBuf);

impl Drop for Exports {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Desktop {
    window: bool,
    id: Option<String>,
    bytes: Vec<u8>,
    lost: [bool; 3],
    duplicate_blocks: usize,
    commits: usize,
    releases: usize,
}

impl Desktop {
    fn control(&mut self, request: Value, size: usize) -> Option<Value> {
        assert!(serde_json::to_vec(&request).unwrap().len() < 32 * 1024);
        let command: RemoteDesktopControlRequest = serde_json::from_value(request).unwrap();
        assert_eq!(command.session_id, SESSION);
        let Control::FileTransfer {
            transfer_id,
            request,
        } = command.control
        else {
            panic!("unexpected control");
        };
        if let Some(id) = &self.id {
            assert_eq!(id, &transfer_id);
        } else {
            assert!(matches!(request, Action::Begin { .. } | Action::Offer));
            self.id = Some(transfer_id.clone());
        }
        let mut ack = RemoteDesktopFileReceipt {
            transfer_id,
            name: NAME.into(),
            total_bytes: size as u64,
            ..Default::default()
        };
        match request {
            Action::Begin { name, total_bytes } => {
                assert_eq!(name, NAME);
                assert_eq!(total_bytes, size as u64);
                ack.max_in_flight = self.window.then_some(3);
            }
            Action::Append {
                offset,
                content_base64,
            } => {
                let block = STANDARD.decode(content_base64).unwrap();
                let end = offset as usize + block.len();
                if offset as usize == self.bytes.len() {
                    self.bytes.extend_from_slice(&block);
                } else {
                    // A later block may already be committed when the first
                    // lost receipt is replayed over the new connection.
                    assert_eq!(&self.bytes[offset as usize..end], block);
                    self.duplicate_blocks += 1;
                }
                if self.bytes.len() > 65_536 && !std::mem::replace(&mut self.lost[0], true) {
                    return None;
                }
                ack.next_offset = end as u64;
            }
            Action::Publish { sha256 } => {
                assert_eq!(sha256, format!("{:x}", Sha256::digest(&self.bytes)));
                self.commits += 1;
                if !std::mem::replace(&mut self.lost[1], true) {
                    return None;
                }
                ack.complete = true;
                ack.next_offset = size as u64;
                ack.sha256 = Some(sha256);
            }
            Action::Offer => {
                assert_eq!(self.bytes.len(), size);
                ack.max_in_flight = self.window.then_some(3);
            }
            Action::Read { offset, max_bytes } => {
                let start = offset as usize;
                let end = (start + max_bytes as usize).min(size);
                ack.content_base64 = Some(STANDARD.encode(&self.bytes[start..end]));
                ack.next_offset = end as u64;
                if start > 131_072 && !std::mem::replace(&mut self.lost[2], true) {
                    return None;
                }
                if end == size {
                    ack.complete = true;
                    ack.sha256 = Some(format!("{:x}", Sha256::digest(&self.bytes)));
                }
            }
            Action::Release => {
                self.id = None;
                self.releases += 1;
            }
        }
        let reply = json!({"ok": true, "transfer": ack});
        assert!(serde_json::to_vec(&reply).unwrap().len() < 32 * 1024);
        Some(reply)
    }
}

async fn round_trip(size: usize, window: bool) {
    let key = [127u8; 32];
    let desktop = Arc::new(Mutex::new(Desktop {
        window,
        ..Default::default()
    }));
    let state = desktop.clone();
    let sessions = (0..5)
        .map(|_| ScriptedSession {
            instance_id: "file-host".into(),
            last_seq: 0,
            events: vec![],
            close_after_events: false,
        })
        .collect();
    let device = scripted_device_with_control(
        key,
        "phone-1",
        TARGET,
        sessions,
        Some(Arc::new(move |request| {
            state.lock().unwrap().control(request, size)
        })),
    )
    .await;
    let path = std::env::temp_dir().join(format!("obf-files-{}", crypto::new_device_id()));
    fs::create_dir(&path).unwrap();
    let exports = Exports(path);
    let source = (0..size)
        .map(|i| ((i * 13) ^ (i / 71)) as u8)
        .collect::<Vec<_>>();
    if size > 64 * 1024 * 1024 {
        let inbox = exports.0.join("test-Inbox");
        fs::create_dir(&inbox).unwrap();
        let copy = inbox.join(NAME);
        fs::write(&copy, &source).unwrap();
        let picked = PickerStaging::adopt_copy(&exports.0, UPLOAD, &copy).unwrap();
        assert_eq!(picked, NAME);
        assert!(!copy.exists());
    } else {
        let picker = PickerStaging::default();
        const SLICE: usize = 1024 * 1024;
        for (i, part) in source.chunks(SLICE).enumerate() {
            picker
                .write(
                    &exports.0,
                    UPLOAD.into(),
                    NAME.into(),
                    size as u32,
                    (i * SLICE) as u32,
                    Some(part.to_vec()),
                )
                .await
                .unwrap();
        }
    }
    let tunnels = TcpTunnelRegistry::default();
    let mut files = SandboxTransfer::new(TARGET.into(), SESSION.into()).unwrap();
    let dials = Arc::new(AtomicU32::new(0));
    for (action, selection) in [("send", UPLOAD), ("receive", DOWNLOAD)] {
        let attempts = dials.clone();
        let addr = device.addr;
        let dial = LinkDialer::Custom(Arc::new(move |resume| {
            attempts.fetch_add(1, Ordering::Relaxed);
            Box::pin(dial_with(addr, key, resume))
        }));
        let link = Arc::new(TransferLink(DeviceLink::new(TARGET.into(), dial, None)));
        let account = tunnels.account();
        let active = Arc::new(AtomicU32::new(0));
        let peak = Arc::new(AtomicU32::new(0));
        let measured = peak.clone();
        let rpc = move |target: String, command| {
            assert_eq!(target, TARGET);
            let call = link.clone().call(account.clone(), command);
            let active = active.clone();
            let measured = measured.clone();
            async move {
                measured.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                let result = call.await;
                if window {
                    tokio::time::sleep(Duration::from_millis(24)).await;
                }
                active.fetch_sub(1, Ordering::SeqCst);
                result
            }
        };
        let mut dispatch = |intent: &str| {
            let request = serde_json::from_value(json!({
                "action": intent, "selectionId": selection, "sessionId": SESSION, "name": NAME
            }))
            .unwrap();
            files
                .dispatch(&exports.0, TARGET.into(), request, rpc.clone())
                .unwrap()
        };
        let started = std::time::Instant::now();
        let mut status = dispatch(action);
        while matches!(status.phase, Phase::Preparing | Phase::Transferring) {
            assert!(started.elapsed() < Duration::from_secs(75), "{status:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
            let next = dispatch("status");
            assert!(next.transferred_bytes >= status.transferred_bytes);
            status = next;
        }
        assert_eq!(status.phase, Phase::Completed, "{status:?}");
        assert_eq!(status.transferred_bytes, size as u64);
        assert_eq!(peak.load(Ordering::SeqCst), if window { 3 } else { 1 });
        assert_eq!(
            fs::read(exports.0.join(selection).join(NAME)).unwrap(),
            source
        );
        eprintln!("{action} {size} bytes in {:?}", started.elapsed());
    }
    let desktop = desktop.lock().unwrap();
    assert_eq!(desktop.bytes, source);
    assert_eq!(desktop.duplicate_blocks, 1);
    assert_eq!(desktop.commits, 2); // one publish and its idempotent retry
    assert_eq!(desktop.releases, 2);
    assert_eq!(desktop.lost, [true; 3]);
    assert_eq!(dials.load(Ordering::Relaxed), 5);
}

#[tokio::test]
async fn tls_file_transfer_resumes_after_losing_three_replies() {
    round_trip(256 * 1024 + 1007, false).await;
}

#[tokio::test]
async fn windowed_tls_file_transfer_redials_while_receipts_are_in_flight() {
    round_trip(1024 * 1024 + 1007, true).await;
}

#[tokio::test]
#[ignore = "large loopback transfer with three deliberate TLS disconnects"]
async fn large_tls_file_transfer() {
    round_trip(65 * 1024 * 1024 + 1007, false).await;
}
