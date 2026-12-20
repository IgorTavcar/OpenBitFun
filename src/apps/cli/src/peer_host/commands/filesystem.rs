//! Filesystem HostInvoke handlers.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use openbitfun_core::agentic::tools::workspace_paths::{
    is_openbitfun_current_session_uri, is_openbitfun_runtime_uri, parse_openbitfun_runtime_uri,
};
use openbitfun_core::infrastructure::get_path_manager_arc;
use openbitfun_core::service::filesystem::path_operations;
use openbitfun_core::service::remote_ssh::normalize_remote_workspace_path;
use openbitfun_core::service::remote_ssh::workspace_state::{
    remote_workspace_runtime_root, ssh_workspace_identity_host,
};
use openbitfun_core::service::workspace::{WorkspaceInfo, WorkspaceKind};
use openbitfun_core::service::{filesystem::FileSystemService, workspace::WorkspaceService};
use openbitfun_product_domains::file_open_policy::{
    decide_file_open, FileOpenBehaviorPreference, FileOpenClientLocality, FileOpenDecisionInput,
};
use serde_json::{json, Value};
use std::path::PathBuf;

use crate::peer_host::args::{get_string, optional_bool, optional_string, request_value};
use crate::peer_host::state::PeerHostState;

pub(crate) async fn html_preview_read_resource(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid HTML preview request: {error}"))?;
    let reply =
        openbitfun_core::service::filesystem::html_preview::html_preview_read_resource(request)
            .await;
    serde_json::to_value(reply).map_err(|error| error.to_string())
}

fn runtime_root_for_workspace_info(workspace: &WorkspaceInfo) -> Result<PathBuf, String> {
    if workspace.workspace_kind == WorkspaceKind::Remote {
        let ssh_host = workspace
            .metadata
            .get("sshHost")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                format!(
                    "Remote workspace '{}' is missing sshHost metadata",
                    workspace.id
                )
            })?;
        let remote_root = normalize_remote_workspace_path(&workspace.root_path.to_string_lossy());
        let identity_host = ssh_workspace_identity_host(
            ssh_host,
            workspace.remote_ssh_connection_id(),
            &remote_root,
        );
        return Ok(remote_workspace_runtime_root(&identity_host, &remote_root));
    }

    Ok(get_path_manager_arc().project_runtime_root(&workspace.root_path))
}

async fn resolve_peer_runtime_uri(
    workspaces: &WorkspaceService,
    request: &Value,
    raw_path: &str,
) -> Result<Option<String>, String> {
    if !is_openbitfun_runtime_uri(raw_path) {
        if raw_path.starts_with("openbitfun://") {
            return Err(if is_openbitfun_current_session_uri(raw_path) {
                format!(
                    "Session-scoped URI '{}' requires a session context (use openbitfun://runtime/<workspaceId>/sessions/<sessionId>/...)",
                    raw_path
                )
            } else {
                format!("Unsupported OpenBitFun URI '{}'", raw_path)
            });
        }
        return Ok(None);
    }

    let parsed = parse_openbitfun_runtime_uri(raw_path).map_err(|error| error.to_string())?;
    let requested_workspace_id = optional_string(request, "workspaceId")
        .or_else(|| optional_string(request, "workspace_id"));
    let workspace_id = if parsed.workspace_scope == "current" {
        match requested_workspace_id {
            Some(id) => id,
            None => {
                workspaces
                    .get_current_workspace()
                    .await
                    .ok_or("Runtime URI has no selected workspace")?
                    .id
            }
        }
    } else {
        if requested_workspace_id
            .as_deref()
            .is_some_and(|id| id != parsed.workspace_scope)
        {
            return Err("Runtime URI belongs to a different workspace ID".into());
        }
        parsed.workspace_scope.to_owned()
    };
    let workspace = workspaces
        .require_workspace(&workspace_id)
        .await
        .map_err(|error| error.to_string())?;
    let mut resolved = runtime_root_for_workspace_info(&workspace)?;
    for segment in parsed.relative_path.split('/') {
        resolved.push(segment);
    }
    Ok(Some(resolved.to_string_lossy().into_owned()))
}

pub(super) async fn archive(
    command: &str,
    args: &Value,
    state: &PeerHostState,
) -> Result<Value, String> {
    use openbitfun_core::service::remote_ssh::workspace_state::ensure_saved_connection_services;
    use openbitfun_services_integrations::remote_ssh::archives;
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let (src, connection) =
        resolve_peer_file_target(&state.workspace_service, request, &path).await?;
    let remote = if let Some(id) = connection {
        let ssh = ensure_saved_connection_services()
            .await?
            .get_ssh_manager()
            .await
            .ok_or("SSH manager is unavailable")?;
        Some((ssh, id))
    } else {
        None
    };
    if command == "compress_path" {
        archives::compress_path(src, remote)
            .await
            .map(Value::String)
    } else {
        archives::decompress_path(src, remote)
            .await
            .map(Value::String)
    }
}

async fn resolve_peer_file_target(
    workspaces: &WorkspaceService,
    request: &Value,
    raw_path: &str,
) -> Result<(String, Option<String>), String> {
    if let Some(resolved) = resolve_peer_runtime_uri(workspaces, request, raw_path).await? {
        return Ok((resolved, None));
    }
    let hint = directory_connection(workspaces, request, raw_path).await?;
    Ok((raw_path.to_owned(), hint))
}

async fn file_connection(
    state: &PeerHostState,
    request: &Value,
    path: &str,
) -> Result<Option<String>, String> {
    directory_connection(&state.workspace_service, request, path).await
}

fn optional_explicit_connection_id(request: &Value) -> Option<&str> {
    request
        .get("remoteConnectionId")
        .or_else(|| request.get("remote_connection_id"))
        .and_then(Value::as_str)
        .map(str::trim)
}

async fn directory_connection(
    workspaces: &WorkspaceService,
    request: &Value,
    path: &str,
) -> Result<Option<String>, String> {
    if let Some(id) =
        optional_string(request, "workspaceId").or_else(|| optional_string(request, "workspace_id"))
    {
        let record = workspaces
            .require_workspace(&id)
            .await
            .map_err(|e| e.to_string())?;
        return record
            .filesystem_connection_id()
            .map(|id| id.map(str::to_owned));
    }
    workspaces
        .upgrade_legacy_file_connection(
            path,
            optional_string(request, "workspacePath").as_deref(),
            optional_explicit_connection_id(request),
        )
        .await
        .map_err(|e| e.to_string())
}

fn directory_nodes_to_json(
    nodes: Vec<openbitfun_core::infrastructure::FileTreeNode>,
) -> Vec<Value> {
    nodes
        .into_iter()
        .map(|node| {
            json!({
                "path": node.path,
                "name": node.name,
                "isDirectory": node.is_directory,
                "size": node.size,
                "extension": node.extension,
                "lastModified": node.last_modified
            })
        })
        .collect()
}

pub(crate) async fn get_directory_children(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let preferred = directory_connection(workspaces, request, &path).await?;
    let nodes = files
        .get_directory_contents_on_connection(&path, preferred.as_deref())
        .await
        .map_err(|e| format!("Failed to get directory children: {e}"))?;
    Ok(json!(directory_nodes_to_json(nodes)))
}

pub(crate) async fn get_directory_children_paginated(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let preferred = directory_connection(workspaces, request, &path).await?;
    let offset = request.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let limit = request.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as usize;

    let mut nodes = files
        .get_directory_contents_on_connection(&path, preferred.as_deref())
        .await
        .map_err(|e| format!("Failed to get paginated directory children: {e}"))?;
    openbitfun_services_core::filesystem::sort_directory_nodes(
        &mut nodes,
        request.get("sortBy").and_then(Value::as_str),
        request.get("sortOrder").and_then(Value::as_str),
    )?;
    let total = nodes.len();
    let has_more = total > offset.saturating_add(limit);
    let page_nodes: Vec<_> = nodes.into_iter().skip(offset).take(limit).collect();

    Ok(json!({
        "children": directory_nodes_to_json(page_nodes),
        "total": total,
        "hasMore": has_more,
        "offset": offset,
        "limit": limit
    }))
}

pub(crate) async fn get_file_tree(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let preferred = directory_connection(workspaces, request, &path).await?;
    let nodes = files
        .build_file_tree_on_connection(&path, preferred.as_deref())
        .await
        .map_err(|error| format!("Failed to build file tree: {error}"))?;
    fn node_value(mut node: openbitfun_core::infrastructure::FileTreeNode) -> Value {
        let children = node.children.take();
        let mut value = directory_nodes_to_json(vec![node]).pop().unwrap();
        if let Some(children) = children {
            value["children"] = json!(children.into_iter().map(node_value).collect::<Vec<_>>());
        }
        value
    }
    let name = if preferred.as_deref().is_some_and(|id| !id.is_empty()) {
        path.trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|name| !name.is_empty())
            .unwrap_or(&path)
    } else {
        std::path::Path::new(&path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&path)
    };
    Ok(json!([{
        "path": path, "name": name, "isDirectory": true,
        "size": null, "extension": null, "lastModified": null,
        "children": nodes.into_iter().map(node_value).collect::<Vec<_>>()
    }]))
}

pub(crate) async fn get_file_metadata(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let (resolved, hint) =
        resolve_peer_file_target(&state.workspace_service, request, &path).await?;
    let metadata =
        path_operations::metadata(&state.filesystem_service, &resolved, hint.as_deref()).await?;
    serde_json::to_value(metadata).map_err(|e| format!("Failed to serialize file metadata: {e}"))
}

pub(crate) async fn get_file_editor_sync_hash(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let (resolved, hint) =
        resolve_peer_file_target(&state.workspace_service, request, &path).await?;
    let (hash, is_remote) =
        path_operations::editor_sync_hash(&state.filesystem_service, &resolved, hint.as_deref())
            .await?;
    Ok(if is_remote {
        json!({ "path": path, "hash": hash, "is_remote": true })
    } else {
        json!({ "path": path, "hash": hash })
    })
}

pub(crate) async fn create_file(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let hint = file_connection(state, request, &path).await?;
    path_operations::create_empty_file(&state.filesystem_service, &path, hint.as_deref()).await?;
    Ok(Value::Null)
}

/// Resolve a watch request to a host-local path, mirroring the Desktop Host:
/// a workspace ID is the current ingress, and remote workspaces are refused
/// because the watcher only observes this host's filesystem.
async fn watch_target(
    state: &PeerHostState,
    request: &Value,
) -> Result<(String, Option<bool>), String> {
    if let Some(workspace_id) = optional_string(request, "workspaceId") {
        let record = state
            .workspace_service
            .require_workspace(&workspace_id)
            .await
            .map_err(|e| e.to_string())?;
        if record.workspace_kind == WorkspaceKind::Remote {
            return Err("Filesystem watching is not available for remote workspaces".into());
        }
        return Ok((
            get_string(request, "path")?,
            optional_bool(request, "recursive"),
        ));
    }
    // Temporary 1.0.0 wire ingress; current callers must send the ID request.
    let path = get_string(request, "path")?;
    if state
        .workspace_service
        .upgrade_legacy_file_connection(&path, None, None)
        .await
        .map_err(|e| e.to_string())?
        .is_some()
    {
        return Err("Filesystem watching is not available for remote workspaces".into());
    }
    Ok((path, optional_bool(request, "recursive")))
}

pub(crate) async fn start_file_watch(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let (path, recursive) = watch_target(state, request_value(args)).await?;
    openbitfun_core::service::start_file_watch(path, recursive).await?;
    Ok(Value::Null)
}

pub(crate) async fn stop_file_watch(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let (path, _) = watch_target(state, request_value(args)).await?;
    openbitfun_core::service::stop_file_watch(path).await?;
    Ok(Value::Null)
}

pub(crate) async fn get_watched_paths() -> Result<Value, String> {
    let paths = openbitfun_core::service::get_watched_paths().await?;
    Ok(json!(paths))
}

pub(crate) async fn retry_file_watch() -> Result<Value, String> {
    openbitfun_core::service::retry_file_watch().await?;
    Ok(Value::Null)
}

pub(crate) async fn check_path_exists(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let (resolved, hint) =
        resolve_peer_file_target(&state.workspace_service, request, &path).await?;
    openbitfun_core::service::filesystem::path_operations::exists(
        &state.filesystem_service,
        &resolved,
        hint.as_deref(),
    )
    .await
    .map(|exists| json!(exists))
}

pub(crate) async fn create_directory(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let hint = file_connection(state, request, &path).await?;
    openbitfun_core::service::filesystem::path_operations::create_directory(
        &state.filesystem_service,
        &path,
        hint.as_deref(),
    )
    .await?;
    Ok(Value::Null)
}

pub(crate) async fn read_file_content(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    read_file_content_with(&state.filesystem_service, &state.workspace_service, args).await
}

pub(crate) async fn read_file_chunk(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    read_file_chunk_with(&state.filesystem_service, &state.workspace_service, args).await
}

async fn read_file_chunk_with(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = optional_string(request, "filePath")
        .or_else(|| optional_string(request, "path"))
        .ok_or_else(|| "Missing required field: filePath".to_string())?;
    let offset = request.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let limit = request
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(path_operations::MAX_READ_FILE_CHUNK_BYTES);
    let expected_revision = optional_string(request, "expectedRevision")
        .or_else(|| optional_string(request, "expected_revision"));
    let (resolved, hint) = resolve_peer_file_target(workspaces, request, &path).await?;
    let chunk = path_operations::read_chunk(
        files,
        &resolved,
        offset,
        limit,
        expected_revision.as_deref(),
        hint.as_deref(),
    )
    .await?;
    serde_json::to_value(chunk).map_err(|error| format!("Failed to serialize file chunk: {error}"))
}

async fn read_file_content_with(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "filePath")?;
    let (resolved, hint) = resolve_peer_file_target(workspaces, request, &path).await?;
    if let Some(codec) = request.get("textEncoding").filter(|value| !value.is_null()) {
        let codec: openbitfun_services_core::file_text_encoding::TextFileEncoding =
            serde_json::from_value(codec.clone()).map_err(|error| error.to_string())?;
        let bytes = openbitfun_core::service::filesystem::path_operations::read_bytes(
            files,
            &resolved,
            hint.as_deref(),
        )
        .await?;
        return serde_json::to_value(codec.decode(&bytes)?).map_err(|error| error.to_string());
    }
    if let Some(encoding) = optional_string(request, "encoding") {
        if encoding.eq_ignore_ascii_case("base64") {
            let bytes = path_operations::read_bytes(files, &resolved, hint.as_deref()).await?;
            return Ok(Value::String(BASE64.encode(bytes)));
        }
        if !encoding.eq_ignore_ascii_case("utf-8") && !encoding.eq_ignore_ascii_case("utf8") {
            return Err(format!("Unsupported text encoding: {encoding}"));
        }
    }
    path_operations::read_text(files, &resolved, hint.as_deref())
        .await
        .map(Value::String)
}

/// A readable Markdown preview of an Office (or other) document in a workspace.
pub(crate) async fn preview_document(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    preview_document_with(&state.filesystem_service, &state.workspace_service, args).await
}

async fn preview_document_with(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let (resolved, hint) = resolve_peer_file_target(workspaces, request, &path).await?;
    let meta = path_operations::metadata(files, &resolved, hint.as_deref()).await?;
    if meta.is_dir {
        return Err(format!("Cannot preview directory '{path}'"));
    }
    if meta.is_remote && !meta.is_file && !meta.is_symlink {
        return Err(format!("File does not exist: {path}"));
    }
    openbitfun_core::service::filesystem::document_preview::check_document_preview_input_size(
        &path, meta.size,
    )?;
    let bytes = path_operations::read_bytes(files, &resolved, hint.as_deref()).await?;
    let preview = openbitfun_core::service::filesystem::document_preview::render_document_preview(
        bytes, &path,
    )
    .await?;
    serde_json::to_value(preview).map_err(|error| error.to_string())
}

/// Evaluates whether `path` should preview inline or return an explicit
/// unsupported state on this CLI peer host (which has no local desktop shell).
pub(crate) async fn resolve_file_open_action(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    resolve_file_open_action_with(&state.filesystem_service, &state.workspace_service, args).await
}

async fn resolve_file_open_action_with(
    files: &FileSystemService,
    workspaces: &WorkspaceService,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let client_locality = request
        .get("clientLocality")
        .or_else(|| request.get("client_locality"))
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value::<FileOpenClientLocality>(value.clone()))
        .transpose()
        .map_err(|error| format!("Invalid clientLocality: {error}"))?
        .unwrap_or(FileOpenClientLocality::NoLocalShell);
    let client_supports_pdf_preview = request
        .get("clientSupportsPdfPreview")
        .or_else(|| request.get("client_supports_pdf_preview"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let preference = match request
        .get("preference")
        .filter(|value| !value.is_null())
        .map(|value| serde_json::from_value::<FileOpenBehaviorPreference>(value.clone()))
        .transpose()
        .map_err(|error| format!("Invalid preference: {error}"))?
    {
        Some(pref) => pref,
        None => match openbitfun_core::service::config::get_global_config_service().await {
            Ok(config_service) => config_service
                .get_config::<FileOpenBehaviorPreference>(Some(
                    "app.flow_chat.file_link_open_behavior",
                ))
                .await
                .unwrap_or_default(),
            Err(_) => FileOpenBehaviorPreference::Auto,
        },
    };

    let (resolved, hint) = resolve_peer_file_target(workspaces, request, &path).await?;
    let meta = path_operations::metadata(files, &resolved, hint.as_deref()).await?;
    if meta.is_remote && !meta.is_file && !meta.is_dir && !meta.is_symlink {
        return Err(format!("File does not exist: {path}"));
    }
    let decision = decide_file_open(&FileOpenDecisionInput {
        path: &path,
        size_bytes: meta.is_file.then_some(meta.size),
        is_dir: meta.is_dir,
        is_remote_workspace: meta.is_remote,
        client_locality,
        host_supports_local_open: false,
        client_supports_pdf_preview,
        preference,
    });
    serde_json::to_value(decision).map_err(|error| error.to_string())
}

pub(crate) async fn write_file_content(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "filePath")?;
    let content = get_string(request, "content")?;
    let (resolved, hint) =
        resolve_peer_file_target(&state.workspace_service, request, &path).await?;
    openbitfun_core::service::filesystem::path_operations::write_text_checked(
        &state.filesystem_service,
        &resolved,
        &content,
        hint.as_deref(),
        request
            .get("expectedHash")
            .or_else(|| request.get("expected_hash"))
            .and_then(Value::as_str),
    )
    .await?;
    Ok(Value::Null)
}

pub(crate) async fn rename_file(state: &PeerHostState, args: &Value) -> Result<Value, String> {
    let request = request_value(args);
    let from = get_string(request, "oldPath")?;
    let to = get_string(request, "newPath")?;
    let hint = file_connection(state, request, &from).await?;
    openbitfun_core::service::filesystem::path_operations::rename(
        &state.filesystem_service,
        &from,
        &to,
        hint.as_deref(),
    )
    .await?;
    Ok(Value::Null)
}

pub(crate) async fn delete_path(
    state: &PeerHostState,
    args: &Value,
    directory: bool,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let hint = file_connection(state, request, &path).await?;
    let recursive = request
        .get("recursive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    openbitfun_core::service::filesystem::path_operations::remove(
        &state.filesystem_service,
        &path,
        directory,
        recursive,
        hint.as_deref(),
    )
    .await?;
    Ok(Value::Null)
}

pub(crate) async fn list_directory_files(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let request = request_value(args);
    let path = get_string(request, "path")?;
    let hint = file_connection(state, request, &path).await?;
    let extensions = request.get("extensions").and_then(Value::as_array);
    let nodes = state
        .filesystem_service
        .get_directory_contents_on_connection(&path, hint.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    let mut files: Vec<_> = nodes
        .into_iter()
        .filter(|node| !node.is_directory)
        .filter(|node| {
            extensions.is_none_or(|values| {
                node.extension.as_ref().is_some_and(|ext| {
                    values.iter().any(|value| {
                        value
                            .as_str()
                            .is_some_and(|value| value.eq_ignore_ascii_case(ext))
                    })
                })
            })
        })
        .map(|node| node.name)
        .collect();
    files.sort();
    Ok(json!(files))
}

pub(crate) async fn workspace_paste_target(args: &Value) -> Result<Value, String> {
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|e| format!("Invalid paste target: {e}"))?;
    openbitfun_core::service::filesystem::upload::workspace_paste_target(request)
        .await
        .map(Value::String)
}

pub(crate) async fn workspace_file_upload(
    state: &PeerHostState,
    args: &Value,
) -> Result<Value, String> {
    let account = state
        .account_runtime
        .snapshot()
        .await
        .info
        .ok_or("Sign in to use workspace transfers")?;
    let request = serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid workspace upload request: {error}"))?;
    let result = openbitfun_core::service::filesystem::upload::workspace_file_upload(
        account.user_id,
        request,
    )
    .await?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn explorer_lists_registered_workspace_children_pages_and_tree() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("workspace");
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::write(root.join("alpha.txt"), "alpha").unwrap();
        std::fs::write(root.join("zeta.html"), "page").unwrap();
        std::fs::write(root.join("nested/child.js"), "script").unwrap();
        let workspaces =
            WorkspaceService::new_isolated_for_tests(temporary.path().join("user")).await;
        let workspace = workspaces
            .register_local_workspace_record(root.clone())
            .await
            .unwrap();
        let files = FileSystemService::default();
        let args = json!({"request": {"workspaceId": workspace.id, "path": root}});
        let children = get_directory_children(&files, &workspaces, &args)
            .await
            .unwrap();
        let children = children.as_array().unwrap();
        assert_eq!(children.len(), 3);
        assert!(children
            .iter()
            .any(|node| node["name"] == "nested" && node["isDirectory"] == true));
        assert!(children
            .iter()
            .any(|node| node["name"] == "zeta.html" && node["isDirectory"] == false));
        let mut paginated = args.clone();
        paginated["request"]["offset"] = json!(1);
        paginated["request"]["limit"] = json!(1);
        paginated["request"]["sortBy"] = json!("name");
        paginated["request"]["sortOrder"] = json!("asc");
        let page = get_directory_children_paginated(&files, &workspaces, &paginated)
            .await
            .unwrap();
        assert_eq!(page["total"], 3);
        assert_eq!(page["hasMore"], true);
        assert_eq!(page["children"][0]["name"], "alpha.txt");
        let tree = get_file_tree(&files, &workspaces, &args).await.unwrap();
        assert_eq!(tree[0]["name"], "workspace");
        assert_eq!(tree[0]["isDirectory"], true);
        let nested = tree[0]["children"]
            .as_array()
            .unwrap()
            .iter()
            .find(|node| node["name"] == "nested")
            .unwrap();
        assert_eq!(nested["children"][0]["name"], "child.js");
        // Legacy file operations name their path differently from directory reads.
        // Their selected host-local provider must not require a second `path` field.
        for field in ["filePath", "oldPath"] {
            let legacy = json!({field: root.join("alpha.txt"), "remoteConnectionId": ""});
            let selected =
                directory_connection(&workspaces, &legacy, legacy[field].as_str().unwrap())
                    .await
                    .unwrap();
            assert!(selected.is_none());
        }
        // Explicit empty remoteConnectionId must stay local (preserved as Some("") rather
        // than collapsed to None) so device directory browsers never collide with SSH roots.
        assert_eq!(
            optional_explicit_connection_id(&json!({"remoteConnectionId": ""})),
            Some("")
        );
        assert_eq!(
            optional_explicit_connection_id(&json!({"remote_connection_id": "  "})),
            Some("")
        );
        assert_eq!(
            optional_explicit_connection_id(&json!({"remoteConnectionId": "ssh-1"})),
            Some("ssh-1")
        );
        assert_eq!(optional_explicit_connection_id(&json!({})), None);
        let explicit_local = json!({"request": {"path": root, "remoteConnectionId": ""}});
        let local_children = get_directory_children(&files, &workspaces, &explicit_local)
            .await
            .unwrap();
        assert_eq!(local_children.as_array().unwrap().len(), 3);
        let mut invalid = args;
        invalid["request"]["workspaceId"] = json!("missing-workspace");
        assert!(get_directory_children(&files, &workspaces, &invalid)
            .await
            .is_err());
        assert!(get_file_tree(&files, &workspaces, &invalid).await.is_err());
    }

    #[tokio::test]
    async fn read_file_content_supports_base64_and_utf8_encodings() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF];
        let image_path = root.join("pixel.png");
        let text_path = root.join("readme.md");
        std::fs::write(&image_path, png_bytes).unwrap();
        std::fs::write(&text_path, "# Hello\n").unwrap();

        let workspaces =
            WorkspaceService::new_isolated_for_tests(temporary.path().join("user")).await;
        let workspace = workspaces
            .register_local_workspace_record(root)
            .await
            .unwrap();
        let files = FileSystemService::default();

        let encoded = read_file_content_with(
            &files,
            &workspaces,
            &json!({"request": {"workspaceId": workspace.id, "filePath": image_path, "encoding": "base64"}}),
        )
        .await
        .unwrap();
        assert_eq!(encoded.as_str().unwrap(), BASE64.encode(png_bytes));

        let text = read_file_content_with(
            &files,
            &workspaces,
            &json!({"request": {"workspaceId": workspace.id, "filePath": text_path, "encoding": "utf-8"}}),
        )
        .await
        .unwrap();
        assert_eq!(text.as_str().unwrap(), "# Hello\n");

        let bad = read_file_content_with(
            &files,
            &workspaces,
            &json!({"request": {"workspaceId": workspace.id, "filePath": text_path, "encoding": "latin1"}}),
        )
        .await;
        assert!(bad.is_err());
    }

    #[tokio::test]
    async fn read_file_content_resolves_runtime_uris_and_rejects_unresolved_session_uris() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("workspace");
        std::fs::create_dir_all(&root).unwrap();

        let workspaces =
            WorkspaceService::new_isolated_for_tests(temporary.path().join("user")).await;
        let workspace = workspaces
            .register_local_workspace_record(root.clone())
            .await
            .unwrap();
        let files = FileSystemService::default();

        let runtime_root = get_path_manager_arc().project_runtime_root(&workspace.root_path);
        let artifact =
            runtime_root.join("sessions/session-1/artifacts/visualizations/v2/demo.html");
        std::fs::create_dir_all(artifact.parent().unwrap()).unwrap();
        std::fs::write(&artifact, "<h1>Pelican</h1>").unwrap();

        let runtime_uri = format!(
            "openbitfun://runtime/{}/sessions/session-1/artifacts/visualizations/v2/demo.html",
            workspace.id
        );
        let html = read_file_content_with(
            &files,
            &workspaces,
            &json!({"request": {"workspaceId": workspace.id, "filePath": runtime_uri}}),
        )
        .await
        .unwrap();
        assert_eq!(html.as_str().unwrap(), "<h1>Pelican</h1>");

        let unresolved = read_file_content_with(
            &files,
            &workspaces,
            &json!({"request": {
                "workspaceId": workspace.id,
                "filePath": "openbitfun://current-session/artifacts/visualizations/v2/demo.html"
            }}),
        )
        .await
        .expect_err("current-session URI without session resolution should fail loudly");
        assert!(unresolved.contains("requires a session context"));
    }

    #[tokio::test]
    async fn resolve_file_open_action_on_cli_peer_allows_small_text_and_reports_unsupported_for_office_or_large_files(
    ) {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().join("workspace");
        std::fs::create_dir_all(&root).unwrap();

        let workspaces =
            WorkspaceService::new_isolated_for_tests(temporary.path().join("user")).await;
        let workspace = workspaces
            .register_local_workspace_record(root.clone())
            .await
            .unwrap();
        let files = FileSystemService::default();

        let small_rs = root.join("main.rs");
        std::fs::write(&small_rs, "fn main() {}\n").unwrap();
        let small_pdf = root.join("spec.pdf");
        std::fs::write(&small_pdf, b"%PDF-1.7\n").unwrap();
        let small_xlsx = root.join("budget.xlsx");
        std::fs::write(&small_xlsx, b"not-even-parsed").unwrap();
        let huge_xlsx = root.join("huge.xlsx");
        std::fs::write(&huge_xlsx, vec![0u8; 3 * 1024 * 1024]).unwrap();

        let code_decision = resolve_file_open_action_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": small_rs.to_string_lossy(),
                    "clientLocality": "local_desktop"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(code_decision["action"], "inline_preview");
        assert_eq!(code_decision["category"], "text_or_code");

        // Small PDF opens inline when client supports PDF preview, and returns
        // explicit unsupported on CLI peer when client lacks PDF preview.
        let pdf_inline = resolve_file_open_action_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": small_pdf.to_string_lossy(),
                    "clientLocality": "no_local_shell",
                    "clientSupportsPdfPreview": true
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(pdf_inline["action"], "inline_preview");

        let pdf_no_viewer = resolve_file_open_action_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": small_pdf.to_string_lossy(),
                    "clientLocality": "no_local_shell",
                    "clientSupportsPdfPreview": false
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(pdf_no_viewer["action"], "unsupported");
        assert_eq!(pdf_no_viewer["reason"], "host_no_desktop_shell");

        // External-app preference on CLI peer refuses loudly instead of pretending success.
        let code_external_pref = resolve_file_open_action_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": small_rs.to_string_lossy(),
                    "clientLocality": "no_local_shell",
                    "preference": "external_app"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(code_external_pref["action"], "unsupported");
        assert_eq!(code_external_pref["reason"], "host_no_desktop_shell");

        let office_decision = resolve_file_open_action_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": small_xlsx.to_string_lossy(),
                    "clientLocality": "local_desktop"
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(office_decision["action"], "unsupported");
        assert_eq!(office_decision["reason"], "host_no_desktop_shell");

        let oversized_err = preview_document_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "workspaceId": workspace.id,
                    "path": huge_xlsx.to_string_lossy()
                }
            }),
        )
        .await
        .expect_err("oversized spreadsheet must be rejected before conversion");
        assert!(
            oversized_err.contains("external application"),
            "{oversized_err}"
        );
    }

    #[tokio::test]
    async fn read_file_chunk_streams_binary_ranges_and_verifies_revision() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("chunked.bin");
        let payload: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&file, &payload).unwrap();

        let files = FileSystemService::default();
        let workspaces = WorkspaceService::new_isolated_for_tests(root.path().join("user")).await;
        let first = read_file_chunk_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "filePath": file.to_string_lossy(),
                    "offset": 0,
                    "limit": 1500
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(first["offset"], 0);
        assert_eq!(first["chunkSize"], 1500);
        assert_eq!(first["totalSize"], 4096);
        assert_eq!(first["eof"], false);
        let revision = first["revision"].as_str().unwrap().to_string();
        let mut out = BASE64
            .decode(first["contentBase64"].as_str().unwrap())
            .unwrap();

        let second = read_file_chunk_with(
            &files,
            &workspaces,
            &json!({
                "request": {
                    "filePath": file.to_string_lossy(),
                    "offset": 1500,
                    "limit": 3000,
                    "expectedRevision": revision
                }
            }),
        )
        .await
        .unwrap();
        assert_eq!(second["offset"], 1500);
        assert_eq!(second["chunkSize"], 2596);
        assert_eq!(second["eof"], true);
        out.extend_from_slice(
            &BASE64
                .decode(second["contentBase64"].as_str().unwrap())
                .unwrap(),
        );
        assert_eq!(out, payload);
    }
}
