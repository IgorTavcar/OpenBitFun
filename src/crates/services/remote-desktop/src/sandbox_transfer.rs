//! Transfer adapter for a native controller with a system picker and share sheet.
//! Only UUID-named folders under the shell's private exports directory are used.
//! The controller calls the peer through its existing authenticated OBP adapter.
use std::future::Future;
use std::path::Path;

use openbitfun_product_domains::remote_desktop::{
    RemoteDesktopControlRequest, RemoteDesktopFileReceipt,
    RemoteDesktopLocalTransferAction as Action, RemoteDesktopTransferStatus as Status,
};
use serde::Deserialize;

use crate::transfer_files::validate_component;
use crate::transfer_viewer::Transfer;

/// A single lowercase UUID component, as used by file pickers and exports.
pub fn validate_selection(id: &str) -> Result<(), String> {
    let selection = uuid::Uuid::parse_str(id).map_err(|_| "transfer_invalid_id")?;
    if selection.hyphenated().to_string() != id {
        return Err("transfer_invalid_id".into());
    }
    Ok(())
}

/// NSH's file picker returns a native Blob. Take bounded binary slices so
/// the JS thread never has to materialize the entire file to stage it.
/// None cancels only the matching selection after a picker read error.
#[derive(Default)]
pub struct PickerStaging {
    pending: tokio::sync::Mutex<Option<crate::transfer::Incoming>>,
}

impl PickerStaging {
    /// Consume an app-owned copy from a native mobile picker. The adapter
    /// must verify the private picker root. Never pass a user-owned original
    /// or accept the path from JS or a peer. Run on a blocking IO worker.
    pub fn adopt_copy(exports: &Path, selection_id: &str, copy: &Path) -> Result<String, String> {
        validate_selection(selection_id)?;
        crate::transfer_files::adopt_picker_copy(copy, &exports.join(selection_id))
    }

    pub async fn write(
        &self,
        exports: &Path,
        selection_id: String,
        name: String,
        total_bytes: u32,
        offset: u32,
        bytes: Option<Vec<u8>>,
    ) -> Result<(), String> {
        validate_selection(&selection_id)?;
        validate_component(&name)?;
        let mut pending = self.pending.lock().await;
        let matches = pending
            .as_ref()
            .is_some_and(|file| file.receipt.transfer_id == selection_id);
        let Some(bytes) = bytes else {
            if matches {
                *pending = None;
            }
            return Ok(());
        };
        if total_bytes > 64 * 1024 * 1024 || bytes.len() > 1024 * 1024 {
            return Err("transfer_picker_limit".into());
        }
        if offset == 0 && !matches {
            *pending = Some(
                crate::transfer::Incoming::start_selection(
                    exports.join(&selection_id),
                    selection_id,
                    name.clone(),
                    u64::from(total_bytes),
                    None,
                )
                .await?,
            );
        } else if !matches {
            return Err("transfer_unknown".into());
        }
        let mut file = pending.take().ok_or("transfer_unknown")?;
        if file.receipt.name != name || file.receipt.total_bytes != u64::from(total_bytes) {
            return Err("transfer_invalid_size".into());
        }
        let receipt = file.append_bytes(u64::from(offset), &bytes).await?;
        if receipt.next_offset == receipt.total_bytes {
            file.finish_picker().await
        } else {
            *pending = Some(file);
            Ok(())
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    session_id: String,
    selection_id: String,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Operation {
    Send { name: String },
    Receive,
    Status,
    Pause,
    Resume,
    Cancel,
}

pub struct SandboxTransfer {
    target: String,
    session_id: String,
    current: Option<Transfer>,
    active_selection: Option<String>,
}

impl SandboxTransfer {
    /// Pin file rights to the negotiated interactive session for the entire
    /// lifetime of its tunnel, including before the first operation.
    pub fn new(target: String, session_id: String) -> Result<Self, String> {
        if target.trim().is_empty() || session_id.trim().is_empty() {
            return Err("transfer_invalid_id".into());
        }
        Ok(Self {
            target,
            session_id,
            current: None,
            active_selection: None,
        })
    }

    pub fn dispatch<F, Fut>(
        &mut self,
        exports: &Path,
        target: String,
        request: Request,
        call: F,
    ) -> Result<Status, String>
    where
        F: Fn(String, RemoteDesktopControlRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<RemoteDesktopFileReceipt, String>> + Send + 'static,
    {
        let Request {
            session_id,
            selection_id,
            operation,
        } = request;
        validate_selection(&selection_id)?;
        if target != self.target || session_id != self.session_id {
            return Err("transfer_unknown".into());
        }
        let directory = exports.join(&selection_id);
        let start = matches!(operation, Operation::Send { .. } | Operation::Receive);
        if !start && self.active_selection.as_ref() != Some(&selection_id) {
            return Err("transfer_unknown".into());
        }
        let action = match operation {
            Operation::Send { name } => {
                validate_component(&name)?;
                Action::Send { paths: vec![name] }
            }
            Operation::Receive => Action::Receive,
            Operation::Pause => Action::Pause,
            Operation::Resume => Action::Resume,
            Operation::Cancel => Action::Cancel,
            Operation::Status => Action::Status,
        };
        let result = Transfer::dispatch(
            &mut self.current,
            target,
            session_id,
            action,
            Some(directory),
            call,
        )?;
        if start {
            self.active_selection = Some(selection_id);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transfer::{Incoming, Outgoing};
    use openbitfun_product_domains::remote_desktop::{
        RemoteDesktopControlAction as Control, RemoteDesktopFileAction as FileAction,
        RemoteDesktopFileReceipt as Receipt, RemoteDesktopTransferPhase as Phase,
    };
    use std::{fs, sync::Arc, time::Duration};
    use tokio::sync::{Mutex, Notify};
    use uuid::Uuid;

    fn request(id: &str, action: &str) -> Request {
        serde_json::from_value(serde_json::json!({
            "sessionId":"session","selectionId":id,"action":action,"name":"文件.bin",
        }))
        .unwrap()
    }

    fn no_call(
        _: String,
        _: RemoteDesktopControlRequest,
    ) -> std::future::Ready<Result<Receipt, String>> {
        std::future::ready(Err("transfer_unexpected_call".into()))
    }

    async fn wait_for_phase(
        files: &mut SandboxTransfer,
        root: &Path,
        id: &str,
        wanted: Phase,
    ) -> Status {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let status = files
                    .dispatch(root, "device".into(), request(id, "status"), no_call)
                    .unwrap();
                if status.phase == wanted {
                    return status;
                }
                assert!(
                    !matches!(
                        status.phase,
                        Phase::Completed | Phase::Failed | Phase::Cancelled
                    ),
                    "{status:?}"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn picker_stages_large_and_empty_files_and_cancels_only_its_own_selection() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("exports");
        let picker = PickerStaging::default();
        let id = Uuid::new_v4().to_string();
        let name = "picker.dat";
        let total = 9 * 1024 * 1024;
        let stage = |id: &str, offset, bytes| {
            picker.write(&root, id.into(), name.into(), total, offset, bytes)
        };
        let other = Uuid::new_v4().to_string();
        stage(&other, 0, Some(vec![1])).await.unwrap();
        stage(&other, 0, None).await.unwrap();
        assert!(!root.join(&other).exists());
        for i in 0..9 {
            stage(&id, i * 1024 * 1024, Some(vec![i as u8; 1024 * 1024]))
                .await
                .unwrap();
            stage(&other, 0, None).await.unwrap();
        }
        let bytes = fs::read(root.join(&id).join(name)).unwrap();
        assert_eq!(bytes.len(), total as usize);
        for (i, part) in bytes.chunks(1024 * 1024).enumerate() {
            assert!(part.iter().all(|&value| value == i as u8));
        }
        assert!(stage(&id, 0, Some(vec![1])).await.is_err());
        assert!(stage("../escape", 0, Some(vec![1])).await.is_err());
        assert!(stage(&other, 0, Some(vec![0; 1024 * 1024 + 1]))
            .await
            .is_err());
        picker
            .write(&root, other.clone(), name.into(), 0, 0, Some(vec![]))
            .await
            .unwrap();
        assert_eq!(fs::metadata(root.join(other).join(name)).unwrap().len(), 0);
    }

    #[test]
    fn native_picker_consumes_the_private_copy_without_replacing_an_earlier_selection() {
        let temp = tempfile::tempdir().unwrap();
        let exports = temp.path().join("exports");
        let inbox = temp.path().join("picker");
        fs::create_dir(&inbox).unwrap();
        let name = "测试.bin";
        let copy = inbox.join(name);
        let id = Uuid::new_v4().to_string();
        // Sparse synthetic input also exercises byte lengths above u32::MAX.
        let size = if cfg!(unix) {
            u64::from(u32::MAX) + 89
        } else {
            4096
        };
        let file = fs::File::create(&copy).unwrap();
        file.set_len(size).unwrap();
        // A native picker closes its writer before returning the private copy.
        #[cfg(unix)]
        let original = file.metadata().unwrap();
        drop(file);
        let selected = PickerStaging::adopt_copy(&exports, &id, &copy).unwrap();
        assert_eq!(selected, name);
        assert!(!copy.exists());
        let saved = exports.join(&id).join(name);
        let meta = fs::metadata(&saved).unwrap();
        assert_eq!(meta.len(), size);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(original.ino(), meta.ino());
            assert_eq!(meta.mode() & 0o777, 0o600);
        }
        fs::write(&copy, b"replacement").unwrap();
        assert!(PickerStaging::adopt_copy(&exports, &id, &copy).is_err());
        assert!(!copy.exists());
        assert_eq!(fs::metadata(saved).unwrap().len(), size);
    }

    #[cfg(unix)]
    #[test]
    fn native_picker_exports_portable_names_without_changing_the_file() {
        let temp = tempfile::tempdir().unwrap();
        let exports = temp.path().join("exports");
        let picker = temp.path().join("picker");
        fs::create_dir(&picker).unwrap();
        for (source, expected) in [
            ("COM¹.txt", "_COM¹.txt"),
            ("A?B*.txt", "A_B_.txt"),
            ("报告. ", "报告"),
        ] {
            let copy = picker.join(source);
            fs::write(&copy, source.as_bytes()).unwrap();
            let id = Uuid::new_v4().to_string();
            let name = PickerStaging::adopt_copy(&exports, &id, &copy).unwrap();
            assert_eq!(name, expected);
            assert_eq!(
                fs::read(exports.join(id).join(name)).unwrap(),
                source.as_bytes()
            );
            assert!(!copy.exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn native_picker_rejects_symlinks_and_isolates_hard_linked_input() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let exports = temp.path().join("exports");
        let inbox = temp.path().join("picker");
        fs::create_dir(&inbox).unwrap();
        let protected = temp.path().join("original");
        fs::write(&protected, b"original").unwrap();
        let copy = inbox.join("copy");
        symlink(&protected, &copy).unwrap();
        let id = Uuid::new_v4().to_string();
        assert!(PickerStaging::adopt_copy(&exports, &id, &copy).is_err());
        assert!(!exports.join(&id).exists());
        fs::remove_file(&copy).unwrap();
        fs::hard_link(&protected, &copy).unwrap();
        assert!(PickerStaging::adopt_copy(&exports, "../bad", &copy).is_err());
        assert!(copy.exists());
        PickerStaging::adopt_copy(&exports, &id, &copy).unwrap();
        assert!(!copy.exists());
        fs::write(exports.join(&id).join("copy"), b"new").unwrap();
        assert_eq!(fs::read(protected).unwrap(), b"original");
    }

    #[tokio::test]
    async fn sandbox_round_trip_survives_lost_receipts_and_refuses_cross_device_controls() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("exports");
        let host = temp.path().join("host");
        let id = Uuid::new_v4().to_string();
        let name = "文件.bin";
        let bytes = vec![0x43; 100_001];
        fs::create_dir_all(root.join(&id)).unwrap();
        fs::write(root.join(&id).join(name), &bytes).unwrap();
        let mut files = SandboxTransfer::new("device".into(), "session".into()).unwrap();
        for op in ["send", "receive"] {
            let mut stale = request(&id, op);
            stale.session_id = "replacement".into();
            assert_eq!(
                files
                    .dispatch(&root, "device".into(), stale, no_call)
                    .unwrap_err(),
                "transfer_unknown"
            );
            assert_eq!(
                files
                    .dispatch(&root, "other".into(), request(&id, op), no_call)
                    .unwrap_err(),
                "transfer_unknown"
            );
        }
        assert!(files.current.is_none());
        let upload = Arc::new(Mutex::new((None::<Incoming>, true)));
        let rpc = {
            let host = host.clone();
            move |target: String, call: RemoteDesktopControlRequest| {
                let upload = upload.clone();
                let host = host.clone();
                async move {
                    assert_eq!(target, "device");
                    assert_eq!(call.session_id, "session");
                    let Control::FileTransfer {
                        transfer_id,
                        request,
                    } = call.control
                    else {
                        panic!("expected file call")
                    };
                    let mut state = upload.lock().await;
                    match request {
                        FileAction::Begin {
                            name: remote,
                            total_bytes,
                        } => {
                            assert_eq!(name, remote);
                            let file =
                                Incoming::start(&host, transfer_id, remote, total_bytes).await?;
                            let receipt = file.receipt.clone();
                            state.0 = Some(file);
                            Ok(receipt)
                        }
                        FileAction::Append {
                            offset,
                            content_base64,
                        } => {
                            let receipt = state
                                .0
                                .as_mut()
                                .unwrap()
                                .append(offset, &content_base64)
                                .await?;
                            if std::mem::take(&mut state.1) {
                                return Err("lost reply".into());
                            }
                            Ok(receipt)
                        }
                        FileAction::Publish { sha256 } => {
                            state.0.take().unwrap().publish(&sha256).await
                        }
                        FileAction::Release => Ok(Receipt {
                            transfer_id,
                            ..Default::default()
                        }),
                        _ => panic!("unexpected upload action"),
                    }
                }
            }
        };
        files
            .dispatch(&root, "device".into(), request(&id, "send"), rpc)
            .unwrap();
        let controls = |files: &mut SandboxTransfer, target: &str, req| {
            files.dispatch(&root, target.into(), req, no_call)
        };
        assert_eq!(
            controls(&mut files, "other", request(&id, "cancel")).unwrap_err(),
            "transfer_unknown"
        );
        let mut wrong = request(&id, "cancel");
        wrong.session_id = "replacement".into();
        assert_eq!(
            controls(&mut files, "device", wrong).unwrap_err(),
            "transfer_unknown"
        );
        controls(&mut files, "device", request(&id, "pause")).unwrap();
        wait_for_phase(&mut files, &root, &id, Phase::Paused).await;
        assert_eq!(
            controls(&mut files, "device", request(&id, "receive")).unwrap_err(),
            "transfer_busy"
        );
        controls(&mut files, "device", request(&id, "resume")).unwrap();
        let status = wait_for_phase(&mut files, &root, &id, Phase::Completed).await;
        assert!(status.destination_path.is_none());
        assert_eq!(fs::read(host.join(name)).unwrap(), bytes);

        let other = Uuid::new_v4().to_string();
        let download = Arc::new(Mutex::new((None::<Outgoing>, true)));
        let gate = Arc::new((Notify::new(), Notify::new()));
        let peer_gate = gate.clone();
        let rpc = move |_: String, call: RemoteDesktopControlRequest| {
            let download = download.clone();
            let host = host.clone();
            let gate = peer_gate.clone();
            async move {
                let Control::FileTransfer {
                    transfer_id,
                    request,
                } = call.control
                else {
                    panic!("expected file call")
                };
                let mut state = download.lock().await;
                match request {
                    FileAction::Offer => {
                        let file = Outgoing::prepare(transfer_id, vec![host.join(name)]).await?;
                        let receipt = file.receipt.clone();
                        state.0 = Some(file);
                        Ok(receipt)
                    }
                    FileAction::Read { offset, max_bytes } => {
                        let receipt = state
                            .0
                            .as_mut()
                            .unwrap()
                            .read(offset, max_bytes as usize)
                            .await?;
                        if offset == 0 {
                            gate.0.notify_one();
                            gate.1.notified().await;
                        }
                        if receipt.complete && std::mem::take(&mut state.1) {
                            return Err("lost final reply".into());
                        }
                        Ok(receipt)
                    }
                    FileAction::Release => Ok(Receipt {
                        transfer_id,
                        ..Default::default()
                    }),
                    _ => panic!("unexpected download action"),
                }
            }
        };
        files
            .dispatch(&root, "device".into(), request(&other, "receive"), rpc)
            .unwrap();
        assert_eq!(
            controls(&mut files, "device", request(&id, "status")).unwrap_err(),
            "transfer_unknown"
        );
        // Pause while the first read is in flight. Only its confirmed cursor
        // may appear as paused, never the stale offset from before the read.
        tokio::time::timeout(Duration::from_secs(5), gate.0.notified())
            .await
            .unwrap();
        let pending = controls(&mut files, "device", request(&other, "pause")).unwrap();
        assert_eq!(pending.phase, Phase::Transferring);
        assert_eq!(pending.transferred_bytes, 0);
        gate.1.notify_one();
        let paused = wait_for_phase(&mut files, &root, &other, Phase::Paused).await;
        assert!(paused.transferred_bytes > 0 && paused.transferred_bytes < paused.total_bytes);
        let still = controls(&mut files, "device", request(&other, "status")).unwrap();
        assert_eq!(still.phase, Phase::Paused);
        assert_eq!(still.transferred_bytes, paused.transferred_bytes);
        controls(&mut files, "device", request(&other, "resume")).unwrap();
        let status = wait_for_phase(&mut files, &root, &other, Phase::Completed).await;
        assert!(status.destination_path.is_none());
        assert_eq!(status.transferred_bytes, bytes.len() as u64);
        assert_eq!(fs::read(root.join(other).join(name)).unwrap(), bytes);
    }

    #[tokio::test]
    async fn a_completed_download_is_discarded_if_the_tunnel_closes_before_the_share_sheet() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("exports").join(Uuid::new_v4().to_string());
        for claim in [false, true] {
            let share = crate::transfer::PendingShare::default();
            let mut file = Incoming::start_selection(
                path.clone(),
                "id".into(),
                "file".into(),
                3,
                Some(share.clone()),
            )
            .await
            .unwrap();
            file.append(0, "YWJj").await.unwrap();
            file.publish("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
                .await
                .unwrap();
            if claim {
                share.claim();
            }
            drop(share);
            assert_eq!(path.exists(), claim);
        }
    }

    #[tokio::test]
    async fn cancelled_and_failed_exports_remove_the_private_directory_without_overwriting() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("exports").join(Uuid::new_v4().to_string());
        let start = || Incoming::start_selection(path.clone(), "id".into(), "file".into(), 3, None);
        let mut file = start().await.unwrap();
        file.append(0, "YWJj").await.unwrap();
        assert!(start().await.is_err());
        assert_eq!(
            file.publish("wrong").await.unwrap_err(),
            "transfer_checksum_mismatch"
        );
        assert!(!path.exists());
        drop(start().await.unwrap());
        assert!(!path.exists());
        fs::create_dir(&path).unwrap();
        fs::write(path.join("file"), b"keep").unwrap();
        assert!(start().await.is_err());
        assert_eq!(fs::read(path.join("file")).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sandbox_refuses_linked_export_roots_selections_files_and_directories() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("exports");
        let outside = temp.path().join("outside");
        let id = Uuid::new_v4().to_string();
        let path = root.join(&id);
        let outside_path = outside.join(&id);
        fs::create_dir_all(&outside_path).unwrap();
        fs::write(outside_path.join("file"), b"untouched").unwrap();
        let send = || Outgoing::prepare_selection("id".into(), path.clone(), "file".into());
        let receive =
            || Incoming::start_selection(path.clone(), "id".into(), "file".into(), 3, None);
        symlink(&outside, &root).unwrap();
        assert!(send().await.is_err());
        assert!(receive().await.is_err());
        fs::remove_file(&root).unwrap();
        fs::create_dir(&root).unwrap();
        symlink(&outside_path, &path).unwrap();
        assert!(send().await.is_err());
        assert!(receive().await.is_err());
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        symlink(outside_path.join("file"), path.join("file")).unwrap();
        assert!(send().await.is_err());
        fs::remove_file(path.join("file")).unwrap();
        fs::create_dir(path.join("file")).unwrap();
        assert!(send().await.is_err());
        assert_eq!(fs::read(outside_path.join("file")).unwrap(), b"untouched");
    }
}
