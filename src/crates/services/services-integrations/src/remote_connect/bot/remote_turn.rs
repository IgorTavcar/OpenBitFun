//! Account-routed bot IO. The immutable target follows the submitted turn,
//! independently of later menu selection on the bot host.
use super::RemoteBotTarget;
use crate::remote_connect::RemoteToolStatus;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};

/// Single-frame OBP `obp_remote_command` attachment limit (20 MiB raw -> ~26.7 MiB
/// base64 + JSON envelope, safely under OBP's 32 MiB `MAX_MESSAGE_BYTES`).
pub const MAX_OBP_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;

impl RemoteBotTarget {
    pub async fn require_session_attachments(&self) -> Result<(), String> {
        let info = self.rpc(json!({"cmd":"get_workspace_info"})).await?;
        if !info["capabilities"].as_array().is_some_and(|capabilities| {
            capabilities.iter().any(|value| {
                value.as_str()
                    == Some(crate::remote_connect::REMOTE_CAPABILITY_SESSION_ATTACHMENTS_V1)
            })
        }) {
            return Err("Execution host does not support session attachments; upgrade OpenBitFun on that device".into());
        }
        Ok(())
    }

    /// File bytes travel in one authenticated, E2E-encrypted OBP RPC frame
    /// (`MAX_MESSAGE_BYTES = 32 MiB`). Capped at 20 MiB raw (~26.7 MiB base64)
    /// so oversized attachments fail clearly instead of tearing down the OBP
    /// connection.
    pub async fn store_attachment(
        &self,
        file: &super::inbound_files::InboundFile,
    ) -> Result<String, String> {
        let limit =
            MAX_OBP_ATTACHMENT_BYTES.min(super::inbound_files::MAX_SESSION_ATTACHMENT_BYTES);
        if file.bytes.len() > limit {
            return Err(format!(
                "Session attachment exceeds the {} MiB remote transfer limit",
                limit / (1024 * 1024)
            ));
        }
        let attachment_id = uuid::Uuid::new_v4().to_string();
        let reply = self.rpc(json!({"cmd":"store_session_attachment", "session_id": self.session_id,
            "attachment": {"attachment_id":attachment_id,"name":file.name,"content_base64": STANDARD.encode(&file.bytes)}
        })).await?;
        if reply["resp"] != "session_attachment_stored"
            || reply["session_id"] != self.session_id
            || reply["attachment"]["attachment_id"] != attachment_id
            || reply["attachment"]["size"].as_u64() != Some(file.bytes.len() as u64)
        {
            return Err("Execution host did not acknowledge the complete attachment".into());
        }
        reply["attachment"]["path"]
            .as_str()
            .filter(|path| !path.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "Execution host omitted the attachment path".into())
    }

    /// One `RemoteCommand` on the execution host, over OBP on OpenBitFun
    /// Link (`obp_remote_command`). A host that is not on Link gets an explicit
    /// `device_not_on_link` refusal; 2.0 has no relay fallback.
    async fn rpc_response(&self, command: Value) -> Result<Value, String> {
        use crate::remote_connect::mesh_route::{
            call_mesh, mesh_route, CAPABILITY_REMOTE_COMMAND_V1, OBP_REMOTE_COMMAND,
        };
        call_mesh(
            mesh_route(),
            &self.device_id,
            CAPABILITY_REMOTE_COMMAND_V1,
            OBP_REMOTE_COMMAND,
            json!({ "command": command }),
        )
        .await
    }

    pub async fn start_question_interaction(&self, tool_id: &str) -> Result<(), String> {
        let info = self.rpc(json!({"cmd": "get_workspace_info"})).await?;
        if !info["capabilities"].as_array().is_some_and(|capabilities| {
            capabilities.iter().any(|value| {
                value.as_str()
                    == Some(crate::remote_connect::REMOTE_CAPABILITY_USER_QUESTION_INTERACTION_V1)
            })
        }) {
            return Err("Execution host does not support stopping the question timeout".into());
        }
        let reply = self.rpc(json!({"cmd": "start_question_interaction", "session_id": self.session_id, "tool_id": tool_id})).await?;
        if reply["resp"] != "interaction_accepted" {
            return Err("Execution host did not acknowledge question interaction".into());
        }
        Ok(())
    }

    pub async fn poll(&self, version: u64) -> Result<Value, String> {
        self.rpc_response(json!({"cmd":"poll_session","session_id":self.session_id,"since_version":version,"known_msg_count":0})).await
    }

    pub async fn rpc(&self, command: Value) -> Result<Value, String> {
        let reply = self.rpc_response(command).await?;
        if reply["resp"] == "error" {
            return Err(reply["message"]
                .as_str()
                .or(reply["error"].as_str())
                .unwrap_or("Remote command failed")
                .to_string());
        }
        Ok(reply)
    }

    pub async fn read_file(
        &self,
        path: &str,
        max_bytes: u64,
        is_current: &(dyn Fn() -> bool + Sync),
    ) -> Result<super::WorkspaceFileContent, String> {
        // Chunking keeps both base64 encodings below the encrypted relay body
        // limit. This command is also supported by older mobile-capable hosts.
        let mut transfer = FileTransfer::default();
        loop {
            if !is_current() {
                return Err("Bot identity changed during output delivery".into());
            }
            let chunk = self
                .rpc(json!({"cmd":"read_file_chunk","path":path,
                "session_id":self.session_id,"offset":transfer.bytes.len(),
                "limit":FILE_CHUNK_BYTES}))
                .await?;
            if !is_current() {
                return Err("Bot identity changed during output delivery".into());
            }
            if transfer.append(chunk, max_bytes)? {
                return Ok(super::WorkspaceFileContent {
                    mime_type: super::detect_mime_type(std::path::Path::new(&transfer.name)),
                    name: transfer.name,
                    size: transfer.bytes.len() as u64,
                    bytes: transfer.bytes,
                });
            }
        }
    }
}

const FILE_CHUNK_BYTES: u64 = 3 * 1024 * 1024;

#[derive(Default)]
struct FileTransfer {
    name: String,
    revision: String,
    total_size: Option<u64>,
    bytes: Vec<u8>,
}

impl FileTransfer {
    fn append(&mut self, chunk: Value, max_bytes: u64) -> Result<bool, String> {
        let size = chunk["total_size"]
            .as_u64()
            .ok_or("Invalid remote file size")?;
        let count = chunk["chunk_size"]
            .as_u64()
            .ok_or("Invalid remote chunk size")?;
        let name = chunk["name"].as_str().ok_or("Missing remote file name")?;
        let revision = chunk["revision"].as_str().unwrap_or_default();
        let offset = self.bytes.len() as u64;
        if chunk["resp"] != "file_chunk"
            || size > max_bytes
            || chunk["offset"].as_u64() != Some(offset)
            || count > FILE_CHUNK_BYTES
            || offset > size
            || count > size - offset
            || (count == 0 && offset < size)
        {
            return Err("Invalid, incomplete, or oversized remote file chunk".into());
        }
        if self.total_size.is_some_and(|total| total != size)
            || (self.total_size.is_some() && (self.name != name || self.revision != revision))
        {
            return Err(
                "Remote file changed during transfer; retry when generation finishes".into(),
            );
        }
        let encoded = chunk["chunk_base64"]
            .as_str()
            .ok_or("Missing remote file bytes")?;
        if encoded.len() as u64 > count.div_ceil(3) * 4 {
            return Err("Remote file payload exceeds limit".into());
        }
        let bytes = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
        if bytes.len() as u64 != count {
            return Err("Remote file byte count mismatch".into());
        }
        self.name = name.into();
        self.revision = revision.into();
        self.total_size = Some(size);
        self.bytes.extend(bytes);
        Ok(self.bytes.len() as u64 == size)
    }
}

#[derive(Default, Debug)]
pub struct ObservedTurn {
    pub text: String,
    /// Ordered non-empty plain-text segments from the turn's direct assistant output.
    pub text_segments: Vec<String>,
    /// Number of leading entries in [`Self::text_segments`] guaranteed complete
    /// (all of them once terminal, or every segment followed by a tool /
    /// steering item while still running).
    pub completed_segment_count: usize,
    pub status: String,
    pub error: Option<String>,
    pub tools: Vec<RemoteToolStatus>,
    pub background_delivery: Option<openbitfun_core_types::background_delivery::BackgroundDelivery>,
}

impl ObservedTurn {
    pub fn terminal(&self) -> bool {
        matches!(
            self.status.as_str(),
            "done" | "completed" | "failed" | "cancelled" | "error"
        )
    }
}

/// Replay-safe projection, accepting the historical assistant ID when an older
/// peer omits turn_id. Never infer ownership from whichever turn is active now.
pub fn observe_turn(poll: &Value, turn_id: &str) -> Option<ObservedTurn> {
    let active = &poll["active_turn"];
    let message = poll["message_snapshot"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(poll["new_messages"].as_array().into_iter().flatten())
        .find(|m| {
            m["role"] == "assistant"
                && (m["turn_id"] == turn_id
                    || (m["turn_id"].is_null() && m["id"] == format!("{turn_id}_assistant")))
        });
    let source = if active["turn_id"] == turn_id {
        active
    } else {
        message?
    };
    let status: String = source["status"].as_str().unwrap_or_default().into();
    let is_terminal = matches!(
        status.as_str(),
        "done" | "completed" | "failed" | "cancelled" | "error"
    );
    let mut text_segments = Vec::new();
    let mut completed_segment_count = 0usize;
    let text = if let Some(items) = source["items"].as_array().filter(|items| !items.is_empty()) {
        let mut raw_parts = Vec::new();
        for (idx, item) in items.iter().enumerate() {
            if item["type"] != "text" || item["is_subagent"] == true {
                continue;
            }
            let Some(content) = item["content"].as_str() else {
                continue;
            };
            raw_parts.push(content);
            let trimmed = content.trim();
            if trimmed.is_empty() {
                continue;
            }
            let followed_by_boundary = items[idx + 1..].iter().any(|next| {
                matches!(next["type"].as_str(), Some("tool" | "user-steering"))
                    && next["is_subagent"] != true
            });
            text_segments.push(trimmed.to_string());
            if is_terminal || followed_by_boundary {
                completed_segment_count = text_segments.len();
            }
        }
        raw_parts.join("\n\n")
    } else {
        let fallback = source["text"]
            .as_str()
            .or(source["content"].as_str())
            .unwrap_or_default()
            .to_string();
        let trimmed = fallback.trim();
        if !trimmed.is_empty() {
            text_segments.push(trimmed.to_string());
            if is_terminal {
                completed_segment_count = 1;
            }
        }
        fallback
    };
    Some(ObservedTurn {
        background_delivery:
            openbitfun_core_types::background_delivery::BackgroundDelivery::from_metadata(
                source.get("metadata"),
                turn_id,
            ),
        text,
        text_segments,
        completed_segment_count,
        status,
        error: source["error"].as_str().map(str::to_string),
        tools: serde_json::from_value(source["tools"].clone()).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replay_binds_to_our_turn_even_after_next_turn_started() {
        let poll = json!({"active_turn":{"turn_id":"next","text":"other","status":"running"},
            "message_snapshot":[{"id":"ours_assistant","role":"assistant","content":"[report](report.pdf)","status":"done"}]});
        let result = observe_turn(&poll, "ours").unwrap();
        assert!(result.terminal());
        assert_eq!(result.text, "[report](report.pdf)");
        assert!(observe_turn(&poll, "unrelated").is_none());
        let conflict = json!({"new_messages":[{"id":"ours_assistant","turn_id":"other","role":"assistant","status":"done"}]});
        assert!(observe_turn(&conflict, "ours").is_none());
    }
    #[test]
    fn structured_turn_items_preserve_output_without_thinking_or_subagents() {
        let poll = json!({"active_turn":{"turn_id":"ours","status":"completed","text":"",
            "items":[{"type":"thinking","content":"private reasoning"},
                {"type":"text","content":"![image](result.png)"},
                {"type":"text","content":"other","is_subagent":true},
                {"type":"text","content":"[report](report.pdf)"}]}});
        let observed = observe_turn(&poll, "ours").unwrap();
        assert!(observed.terminal());
        assert_eq!(
            observed.text,
            "![image](result.png)\n\n[report](report.pdf)"
        );
        assert_eq!(
            observed.text_segments,
            vec!["![image](result.png)", "[report](report.pdf)"]
        );
        assert_eq!(observed.completed_segment_count, 2);
    }

    #[test]
    fn running_turn_marks_only_segments_followed_by_tool_or_steering_complete() {
        let poll = json!({"active_turn":{"turn_id":"ours","status":"active","text":"",
        "items":[
            {"type":"text","content":"Checking files"},
            {"type":"tool","tool":{"id":"t1","name":"Read","status":"completed"}},
            {"type":"text","content":"Subagent note","is_subagent":true},
            {"type":"text","content":"Applying fix"},
            {"type":"tool","tool":{"id":"t2","name":"Edit","status":"running"}},
            {"type":"text","content":"Still streaming"}
        ]}});
        let observed = observe_turn(&poll, "ours").unwrap();
        assert!(!observed.terminal());
        assert_eq!(
            observed.text_segments,
            vec!["Checking files", "Applying fix", "Still streaming"]
        );
        assert_eq!(observed.completed_segment_count, 2);
    }
    #[test]
    fn chunks_preserve_binary_bytes_and_legacy_payloads() {
        let first = json!({"resp":"file_chunk","name":"图.png","total_size":4,
            "offset":0,"chunk_size":3,"chunk_base64":"AP8B"});
        let last = json!({"resp":"file_chunk","name":"图.png","total_size":4,
            "offset":3,"chunk_size":1,"chunk_base64":"Ag=="});
        let mut transfer = FileTransfer::default();
        assert!(!transfer.append(first.clone(), 4).unwrap());
        assert!(transfer.append(last.clone(), 4).unwrap());
        assert_eq!(transfer.bytes, vec![0, 255, 1, 2]);
        assert!(FileTransfer::default().append(first.clone(), 2).is_err());
        assert!(FileTransfer::default().append(last, 4).is_err());
        let mut invalid = first;
        invalid["chunk_size"] = json!(2);
        assert!(FileTransfer::default().append(invalid, 4).is_err());
    }

    #[test]
    fn chunks_reject_same_size_revision_changes_and_stalled_transfers() {
        let mut first = json!({"resp":"file_chunk","name":"a.png","total_size":2,
            "offset":0,"chunk_size":1,"chunk_base64":"AQ==","revision":"2:1"});
        let mut transfer = FileTransfer::default();
        assert!(!transfer.append(first.clone(), 2).unwrap());
        first["offset"] = json!(1);
        first["revision"] = json!("2:2");
        assert!(transfer.append(first.clone(), 2).is_err());
        first["revision"] = json!("2:1");
        first["chunk_size"] = json!(0);
        first["chunk_base64"] = json!("");
        assert!(transfer.append(first, 2).is_err());
    }

    #[tokio::test]
    async fn obp_attachment_cap_fits_within_32_mib_frame_and_rejects_oversized() {
        const OBP_MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;
        let encoded_len = MAX_OBP_ATTACHMENT_BYTES.div_ceil(3) * 4;
        assert!(
            encoded_len + 64 * 1024 < OBP_MAX_MESSAGE_BYTES,
            "base64-encoded attachment plus JSON/OBP envelope must fit within 32 MiB"
        );
        let target = RemoteBotTarget {
            relay_url: "https://example.invalid".into(),
            device_id: "dev-1".into(),
            device_name: "Dev 1".into(),
            session_id: "sess-1".into(),
            account: crate::remote_connect::account::AccountSession::new(
                "fixture".into(),
                "user".into(),
                [7; 32],
            )
            .into(),
        };
        let oversized = super::super::inbound_files::InboundFile {
            name: "too-big.bin".into(),
            bytes: vec![0u8; MAX_OBP_ATTACHMENT_BYTES + 1],
        };
        let err = target.store_attachment(&oversized).await.unwrap_err();
        assert!(err.contains("20 MiB"), "unexpected error: {err}");
    }
}
