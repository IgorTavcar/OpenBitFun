//! Excalidraw scene tools scoped to a conversation attachment and a durable, reviewed turn draft.
mod attachment;
mod read;
mod schema;
use crate::agentic::tools::framework::{
    Tool, ToolExposure, ToolRenderOptions, ToolResult, ToolUseContext,
};
use crate::agentic::tools::ToolPathOperation;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::types::ToolImageAttachment;
use async_trait::async_trait;
use attachment::BoardAttachment;
use base64::{engine::general_purpose::STANDARD, Engine};
use openbitfun_product_domains::product_control::validate_operation_arguments;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::LazyLock};

pub struct WhiteboardSceneTool(pub &'static str);

fn readonly(name: &str) -> bool {
    ["get_", "list_", "search_", "read_", "check_", "take_"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

// These are the same immutable, offline application resources shipped to the editor
// (resolved from the host's bundled `nsh-web` vendor assets). Never load executable
// JS from the session, user-installed MiniApps or the working tree.
static RUNTIME_SCRIPT: tokio::sync::OnceCell<Vec<u8>> = tokio::sync::OnceCell::const_new();

async fn load_runtime_script() -> OpenBitFunResult<Vec<u8>> {
    let bytes = RUNTIME_SCRIPT
        .get_or_try_init(|| async {
            tokio::task::spawn_blocking(crate::product_runtime::load_whiteboard_runtime_script)
                .await
                .map_err(|e| OpenBitFunError::tool(format!("Load whiteboard runtime failed: {e}")))?
                .map(String::into_bytes)
                .map_err(OpenBitFunError::tool)
        })
        .await?;
    Ok(bytes.clone())
}

async fn render_headless(request: Value) -> OpenBitFunResult<Value> {
    let script = load_runtime_script().await?;
    let encoded = openbitfun_services_core::offline_renderer::render(
        script,
        Vec::new(),
        STANDARD.encode(request.to_string()),
    )
    .await
    .map_err(|e| OpenBitFunError::tool(e.to_string()))?;
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|e| OpenBitFunError::tool(e.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|e| OpenBitFunError::tool(e.to_string()))
}

static TURN_LOCKS: LazyLock<[tokio::sync::Mutex<()>; 64]> =
    LazyLock::new(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())));

fn by_id(scene: &Value) -> OpenBitFunResult<HashMap<&str, &Value>> {
    scene["elements"]
        .as_array()
        .ok_or_else(|| OpenBitFunError::tool("Invalid scene elements"))?
        .iter()
        .map(|el| {
            el["id"]
                .as_str()
                .map(|id| (id, el))
                .ok_or_else(|| OpenBitFunError::tool("Invalid element ID"))
        })
        .collect()
}
fn patch(base: &Value, after: &Value) -> OpenBitFunResult<Value> {
    let before = by_id(base)?;
    let next = by_id(after)?;
    let mut upsert = Vec::new();
    let mut fields = json!({});
    for el in after["elements"].as_array().unwrap() {
        let id = el["id"].as_str().unwrap();
        if before.get(id).copied() == Some(el) {
            continue;
        }
        if let Some(old) = before.get(id) {
            fields[id] = json!(el
                .as_object()
                .ok_or_else(|| OpenBitFunError::tool("Invalid element"))?
                .keys()
                .filter(|key| old.get(key) != el.get(key))
                .collect::<Vec<_>>());
        }
        upsert.push(el);
    }
    let files: serde_json::Map<_, _> = after["files"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| base["files"].get(k) != Some(*v))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    Ok(
        json!({"upsert":upsert,"fields":fields,"delete":base["elements"].as_array().unwrap().iter().map(|el|el["id"].as_str().unwrap()).filter(|id|!next.contains_key(id)).collect::<Vec<_>>(),"order":after["elements"].as_array().unwrap().iter().map(|el|&el["id"]).collect::<Vec<_>>(),"files":files}),
    )
}
fn restore_draft(base: &Value, delta: &Value) -> OpenBitFunResult<Value> {
    let mut elements = by_id(base)?;
    for el in delta["upsert"]
        .as_array()
        .ok_or_else(|| OpenBitFunError::tool("Invalid review patch"))?
    {
        elements.insert(
            el["id"]
                .as_str()
                .ok_or_else(|| OpenBitFunError::tool("Invalid review ID"))?,
            el,
        );
    }
    let mut scene = base.clone();
    scene["elements"] = Value::Array(
        delta["order"]
            .as_array()
            .ok_or_else(|| OpenBitFunError::tool("Invalid review order"))?
            .iter()
            .map(|id| {
                elements
                    .get(id.as_str().unwrap_or(""))
                    .map(|el| (**el).clone())
                    .ok_or_else(|| OpenBitFunError::tool("Unknown review element"))
            })
            .collect::<Result<_, _>>()?,
    );
    if scene["files"].is_null() {
        scene["files"] = json!({});
    }
    for (id, file) in delta["files"].as_object().into_iter().flatten() {
        scene["files"][id] = file.clone();
    }
    scene["openbitfunDraftVersion"] = delta["sceneVersion"].clone();
    scene["openbitfunDeleted"] = delta["deletedElements"].clone();
    Ok(scene)
}

async fn previous(
    ctx: &ToolUseContext,
    board: &BoardAttachment,
    turn: &str,
) -> OpenBitFunResult<Value> {
    let path = ctx.resolve_tool_path(&board.review_artifact(turn))?;
    ctx.enforce_path_operation(ToolPathOperation::Read, &path)?;
    let fs = ctx.file_system_for_path(&path)?;
    let err =
        |e: anyhow::Error| OpenBitFunError::tool(format!("Cannot load the whiteboard draft: {e}"));
    if !fs.exists(&path.resolved_path).await.map_err(err)? {
        return Ok(Value::Null);
    }
    let bytes = fs.read_file(&path.resolved_path).await.map_err(err)?;
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|e| OpenBitFunError::tool(e.to_string()))?;
    if value["sessionId"] != board.session_id
        || value["turnId"] != turn
        || (board.is_session_board() && value["scope"] != "session")
        || (!board.is_session_board() && value["snapshotId"] != board.snapshot_id)
        || value["proposal"]["scenePatch"].is_null()
    {
        return Err(OpenBitFunError::tool("The review belongs to another snapshot or editor version. Attach the board in a new turn."));
    }
    Ok(value)
}
#[async_trait]
impl Tool for WhiteboardSceneTool {
    fn name(&self) -> &str {
        self.0
    }
    fn default_exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }
    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(schema::description(self.0).into())
    }
    fn short_description(&self) -> String {
        schema::short_description(self.0).into()
    }
    fn input_schema(&self) -> Value {
        schema::schema(self.0)
    }
    fn output_schema(&self) -> Value {
        schema::output_schema(self.0)
    }
    fn is_readonly(&self) -> bool {
        readonly(self.0)
    }
    async fn is_available_in_context(&self, ctx: Option<&ToolUseContext>) -> bool {
        ctx.and_then(BoardAttachment::current).is_some()
    }
    fn render_tool_use_message(&self, _: &Value, _: &ToolRenderOptions) -> String {
        self.0.into()
    }
    fn render_tool_result_message(&self, _: &Value) -> String {
        self.0.into()
    }
    async fn call_impl(
        &self,
        input: &Value,
        ctx: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        validate_operation_arguments(&self.input_schema(), Some(input))
            .map_err(OpenBitFunError::Tool)?;
        let mut board = BoardAttachment::current(ctx).ok_or_else(|| {
            OpenBitFunError::tool("The current turn has no conversation whiteboard")
        })?;
        if input["sceneId"]
            .as_str()
            .is_some_and(|id| id != board.session_id)
        {
            return Err(OpenBitFunError::tool(
                "Only the attached scene is available",
            ));
        }
        if !self.is_readonly()
            && !board
                .review_formats
                .iter()
                .any(|format| format == "scene_patch_v1")
        {
            return Err(OpenBitFunError::tool("This attachment was made by an editor without scene patch review. Open the updated whiteboard and reattach the scene to edit it."));
        }
        if self.0.starts_with("read_") {
            let data = schema::guide(self.0, input).map_err(OpenBitFunError::Tool)?;
            return Ok(vec![ToolResult::ok(data.clone(), Some(data.to_string()))]);
        }
        let turn = ctx
            .dialog_turn_id
            .as_deref()
            .ok_or_else(|| OpenBitFunError::tool("Missing whiteboard turn"))?;
        let _guard = TURN_LOCKS[Sha256::digest(turn.as_bytes())[0] as usize % TURN_LOCKS.len()]
            .lock()
            .await;
        let review = previous(ctx, &board, turn).await?;
        let base = board.scene(ctx, &review).await?;
        let old = &review["proposal"];
        let scene = if old.is_null() {
            base.clone()
        } else {
            restore_draft(&base, &old["scenePatch"])?
        };
        if let Some(data) = read::read(self.0, &board.session_id, &scene, input)? {
            return Ok(vec![ToolResult::ok(data.clone(), Some(data.to_string()))]);
        }
        let mut steps = old["steps"].as_array().cloned().unwrap_or_default();
        let key = ctx
            .tool_call_id
            .as_ref()
            .map(|id| hex::encode(Sha256::digest(format!("{id}/{}/{input}", self.0))));
        if let Some(item) = key
            .as_ref()
            .and_then(|id| steps.iter().find(|item| item["key"] == **id))
        {
            let mut data = item["result"].clone();
            data["reviewId"] = review["id"].clone();
            return Ok(vec![tool_result(data, item["image"].as_str())]);
        }
        let request = json!({"name":self.0,"input":input,"scene":scene,"sceneId":board.session_id});
        let result = match crate::agentic::tools::whiteboard_host::whiteboard_scene_renderer() {
            Some(renderer) => renderer
                .render_scene(request)
                .await
                .map_err(OpenBitFunError::tool)?,
            None => render_headless(request).await?,
        };
        if let Some(message) = result["error"].as_str() {
            return Err(OpenBitFunError::tool(message));
        }
        let mut data = result["data"].clone();
        if !self.is_readonly() {
            let mut delta = patch(&base, &result["scene"])?;
            delta["sceneVersion"] = data["sceneVersion"].clone();
            let after = by_id(&result["scene"])?;
            let mut deleted = scene["openbitfunDeleted"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for (id, old) in by_id(&scene)? {
                if !after.contains_key(id) && old["isDeleted"] != true {
                    let mut tombstone = old.clone();
                    tombstone["isDeleted"] = json!(true);
                    deleted.push(tombstone);
                }
            }
            delta["deletedElements"] = json!(deleted);
            data["status"] = json!("pending_review");
            let mut receipt = json!({"key":key,"name":self.0,"result":data});
            if let Some(png) = result["image"].as_str() {
                receipt["image"] = json!(png);
            }
            steps.push(receipt);
            let summary = steps
                .iter()
                .filter_map(|s| s["name"].as_str())
                .collect::<Vec<_>>()
                .join(" → ");
            let proposal = json!({"summary":summary,"scenePatch":delta,"steps":steps});
            let review = board.stage(ctx, &base, &proposal).await?;
            data["reviewId"] = review["id"].clone();
        }
        Ok(vec![tool_result(data, result["image"].as_str())])
    }
}

fn tool_result(data: Value, png: Option<&str>) -> ToolResult {
    let content = Some(data.to_string());
    match png {
        Some(png) => ToolResult::ok_with_images(
            data,
            content,
            vec![ToolImageAttachment {
                mime_type: "image/png".into(),
                data_base64: png.into(),
            }],
        ),
        None => ToolResult::ok(data, content),
    }
}
