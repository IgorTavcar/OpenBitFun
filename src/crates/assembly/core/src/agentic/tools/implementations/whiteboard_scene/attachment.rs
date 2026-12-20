use crate::agentic::tools::{framework::ToolUseContext, ToolPathOperation};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BoardAttachment {
    pub(super) session_id: String,
    workspace_id: String,
    #[serde(default)]
    pub(super) snapshot_id: String,
    #[serde(default)]
    digest: String,
    scope: String,
    #[serde(default)]
    pub(super) review_formats: Vec<String>,
}

fn digest(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}

impl BoardAttachment {
    pub(super) fn current(ctx: &ToolUseContext) -> Option<Self> {
        let board: Self =
            serde_json::from_str(ctx.custom_data.get("whiteboardContext")?.as_str()?).ok()?;
        let ws = ctx.workspace.as_ref()?;
        let valid_hash = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
        (ctx.session_id.as_deref() == Some(&board.session_id)
            && (ws.workspace_id.as_ref() == Some(&board.workspace_id)
                || ws.project_workspace_id.as_ref() == Some(&board.workspace_id))
            && match board.scope.as_str() {
                "session" => board.snapshot_id.is_empty() && board.digest.is_empty(),
                "board" | "selection" => {
                    valid_hash(&board.snapshot_id) && valid_hash(&board.digest)
                }
                _ => false,
            })
        .then_some(board)
    }

    pub(super) fn is_session_board(&self) -> bool {
        self.scope == "session"
    }

    pub(super) fn artifact(&self, suffix: &str) -> String {
        format!(
            ".openbitfun/whiteboards/{}-{suffix}",
            digest(self.session_id.as_bytes())
        )
    }

    pub(super) fn review_artifact(&self, turn: &str) -> String {
        self.artifact(&format!("scene-review-{}.json", digest(turn.as_bytes())))
    }

    /// Read the current session document on demand. A drawing tool freezes its
    /// base once, so subsequent rounds and recovered turns see the same draft.
    pub(super) async fn scene(
        &mut self,
        ctx: &ToolUseContext,
        review: &Value,
    ) -> OpenBitFunResult<Value> {
        if self.is_session_board() {
            if review.is_null() {
                let filename = crate::agentic::workspace::whiteboard_filename(&self.session_id);
                let path = ctx.resolve_tool_path(&format!(".openbitfun/whiteboards/{filename}"))?;
                ctx.enforce_path_operation(ToolPathOperation::Read, &path)?;
                let fs = ctx.file_system_for_path(&path)?;
                let err = |e: anyhow::Error| {
                    OpenBitFunError::tool(format!("Cannot read the session whiteboard: {e}"))
                };
                let scene = if fs
                    .metadata(&path.resolved_path, false)
                    .await
                    .map_err(err)?
                    .is_some()
                {
                    let bytes = fs.read_file(&path.resolved_path).await.map_err(err)?;
                    let value: Value = serde_json::from_slice(&bytes)
                        .map_err(|e| OpenBitFunError::tool(e.to_string()))?;
                    if value["type"] != "excalidraw"
                        || value["version"] != 2
                        || !value["elements"].is_array()
                    {
                        return Err(OpenBitFunError::tool("Invalid session whiteboard document"));
                    }
                    value
                } else {
                    json!({"type":"excalidraw","version":2,"elements":[],"files":{}})
                };
                return Ok(scene);
            }
            let id = review["snapshotId"]
                .as_str()
                .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(|| OpenBitFunError::tool("Invalid whiteboard draft snapshot"))?;
            self.snapshot_id = id.into();
            self.digest = id.into();
        }
        let path = ctx.resolve_tool_path(
            &self.artifact(&format!("snapshot-{}.excalidraw", self.snapshot_id)),
        )?;
        ctx.enforce_path_operation(ToolPathOperation::Read, &path)?;
        let raw = ctx
            .file_system_for_path(&path)?
            .read_file(&path.resolved_path)
            .await
            .map_err(|e| OpenBitFunError::tool(format!("Cannot read attached whiteboard: {e}")))?;
        if digest(&raw) != self.digest {
            return Err(OpenBitFunError::tool(
                "Whiteboard snapshot changed; attach it again",
            ));
        }
        let scene: Value =
            serde_json::from_slice(&raw).map_err(|e| OpenBitFunError::tool(e.to_string()))?;
        Ok(scene)
    }

    pub(super) async fn stage(
        &mut self,
        ctx: &ToolUseContext,
        scene: &Value,
        proposal: &Value,
    ) -> OpenBitFunResult<Value> {
        let turn = ctx
            .dialog_turn_id
            .as_deref()
            .ok_or_else(|| OpenBitFunError::tool("Missing whiteboard turn"))?;
        if self.is_session_board() && self.snapshot_id.is_empty() {
            let bytes =
                serde_json::to_vec(scene).map_err(|e| OpenBitFunError::tool(e.to_string()))?;
            self.snapshot_id = digest(&bytes);
            self.publish(
                ctx,
                &self.artifact(&format!("snapshot-{}.excalidraw", self.snapshot_id)),
                &bytes,
            )
            .await?;
        }
        let revision: Vec<_> = scene["elements"]
            .as_array()
            .ok_or_else(|| OpenBitFunError::tool("Invalid whiteboard scene"))?
            .iter()
            .filter(|el| el["isDeleted"] != true)
            .map(|el| {
                let id = el["id"].as_str().unwrap_or("");
                match scene["openbitfunRevisions"].get(id) {
                    Some(pair) => json!([id, pair[0], pair[1]]),
                    None => json!([id, el["version"], el["versionNonce"]]),
                }
            })
            .collect();
        let mut review = json!({"sessionId":self.session_id,"turnId":turn,"snapshotId":self.snapshot_id,"scope":self.scope,"revisions":revision,"proposal":proposal});
        review["id"] = json!(digest(review.to_string().as_bytes()));
        self.publish(
            ctx,
            &self.review_artifact(turn),
            review.to_string().as_bytes(),
        )
        .await?;
        Ok(review)
    }

    async fn publish(
        &self,
        ctx: &ToolUseContext,
        relative: &str,
        bytes: &[u8],
    ) -> OpenBitFunResult<()> {
        let path = ctx.resolve_tool_path(relative)?;
        ctx.enforce_path_operation(ToolPathOperation::Write, &path)?;
        let fs = ctx.file_system_for_path(&path)?;
        let directory = ctx.resolve_tool_path(".openbitfun/whiteboards")?;
        ctx.enforce_path_operation(ToolPathOperation::Write, &directory)?;
        fs.create_dir_all(&directory.resolved_path)
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))?;
        let temp = format!("{}.{}.tmp", path.resolved_path, uuid::Uuid::new_v4());
        let mut writer = fs
            .open_write_new(&temp)
            .await
            .map_err(|e| OpenBitFunError::tool(e.to_string()))?;
        let published: anyhow::Result<()> = async {
            writer.write_all(bytes).await?;
            writer.shutdown().await?;
            drop(writer);
            fs.atomic_replace(&temp, &path.resolved_path).await
        }
        .await;
        if let Err(error) = published {
            let _ = fs.remove_file(&temp).await;
            return Err(OpenBitFunError::tool(format!(
                "Cannot stage whiteboard proposal: {error}"
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::workspace::{whiteboard_filename, WorkspaceBinding};

    #[tokio::test]
    async fn session_whiteboard_freezes_the_live_board_only_when_staging_a_draft() {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceBinding::new(Some("ws".into()), dir.path().to_owned());
        let mut ctx = ToolUseContext::for_tool_listing(Some(ws), None);
        ctx.session_id = Some("design/1".into());
        ctx.dialog_turn_id = Some("turn".into());
        let metadata = json!({"scope":"session","sessionId":"design/1","workspaceId":"ws"});
        ctx.custom_data
            .insert("whiteboardContext".into(), json!(metadata.to_string()));
        let mut board = BoardAttachment::current(&ctx).unwrap();
        let empty = board.scene(&ctx, &Value::Null).await.unwrap();
        assert_eq!(empty["elements"], json!([]));
        let folder = dir.path().join(".openbitfun/whiteboards");
        assert!(!folder.exists());
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join(whiteboard_filename("design/1"));
        let mut scene = empty.clone();
        scene["elements"] = json!([{"id":"user-note","type":"text","text":"existing","version":1,"versionNonce":9}]);
        std::fs::write(&path, scene.to_string()).unwrap();
        assert_eq!(board.scene(&ctx, &Value::Null).await.unwrap(), scene);
        let review = board
            .stage(&ctx, &scene, &json!({"scenePatch":{}}))
            .await
            .unwrap();
        assert_eq!(review["revisions"], json!([["user-note", 1, 9]]));
        std::fs::write(&path, empty.to_string()).unwrap();
        let recovered = super::super::previous(&ctx, &board, "turn").await.unwrap();
        assert_eq!(board.scene(&ctx, &recovered).await.unwrap(), scene);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), empty.to_string());
        ctx.session_id = Some("different".into());
        assert!(BoardAttachment::current(&ctx).is_none());
    }
}
