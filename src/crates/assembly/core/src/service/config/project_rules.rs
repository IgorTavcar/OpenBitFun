//! Project rule documents on the workspace owner, with optimistic revision checks.
use super::project_permission_store::{
    deserialize_project_permission_config, project_permission_file_path,
    project_permission_file_path_for_remote, ProjectPermissionConfig,
};
use crate::service::{
    remote_ssh::{workspace_state::ensure_saved_connection_services, RemoteFileService},
    workspace::{WorkspaceInfo, WorkspaceService},
};
use openbitfun_runtime_ports::PermissionRule;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPermissionRulesResponse {
    pub rules: Vec<PermissionRule>,
    pub revision: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProjectPermissionRulesRequest {
    #[serde(alias = "workspace_id")]
    pub workspace_id: String,
    pub rules: Vec<PermissionRule>,
    pub revision: String,
}

#[derive(Debug, Clone)]
pub struct ProjectPermissionConfigTarget {
    path: String,
    remote_connection_id: Option<String>,
}

impl ProjectPermissionConfigTarget {
    pub fn resolve(workspace: &WorkspaceInfo) -> Result<Self, String> {
        let connection = workspace.filesystem_connection_id()?;
        let path = match connection {
            Some(_) => {
                project_permission_file_path_for_remote(&workspace.root_path.to_string_lossy())
            }
            None => project_permission_file_path(&workspace.root_path)
                .to_string_lossy()
                .into_owned(),
        };
        Ok(Self {
            path,
            remote_connection_id: connection.map(str::to_owned),
        })
    }
}

async fn target(
    service: &WorkspaceService,
    id: &str,
) -> Result<ProjectPermissionConfigTarget, String> {
    let workspace = service
        .require_workspace(id)
        .await
        .map_err(|error| error.to_string())?;
    ProjectPermissionConfigTarget::resolve(&workspace)
}

async fn files() -> Result<RemoteFileService, String> {
    ensure_saved_connection_services()
        .await?
        .get_file_service()
        .await
        .ok_or_else(|| "Remote file service is unavailable".into())
}

async fn read_project_permission_config_content(
    target: &ProjectPermissionConfigTarget,
) -> Result<Option<String>, String> {
    let Some(connection_id) = target.remote_connection_id.as_deref() else {
        return match tokio::fs::read_to_string(&target.path).await {
            Ok(content) => Ok(Some(content)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!(
                "Failed to read project permission rules '{}': {error}",
                target.path
            )),
        };
    };

    let remote_fs = files().await?;
    let exists = remote_fs
        .exists(connection_id, &target.path)
        .await
        .map_err(|error| format!("Failed to check remote project permission rules: {error}"))?;
    if !exists {
        return Ok(None);
    }
    let bytes = remote_fs
        .read_file(connection_id, &target.path)
        .await
        .map_err(|error| format!("Failed to read remote project permission rules: {error}"))?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|error| format!("Project permission rules are not valid UTF-8: {error}"))
}

async fn write_project_permission_config_content(
    target: &ProjectPermissionConfigTarget,
    content: &str,
) -> Result<(), String> {
    let Some(connection_id) = target.remote_connection_id.as_deref() else {
        let parent = Path::new(&target.path).parent().ok_or_else(|| {
            format!(
                "Project permission rules path has no parent directory: {}",
                target.path
            )
        })?;
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            format!(
                "Failed to create project permission rules directory '{}': {error}",
                parent.display()
            )
        })?;
        return tokio::fs::write(&target.path, content)
            .await
            .map_err(|error| {
                format!(
                    "Failed to write project permission rules '{}': {error}",
                    target.path
                )
            });
    };

    let remote_fs = files().await?;
    let parent = target
        .path
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .ok_or_else(|| {
            format!(
                "Remote project permission rules path has no parent directory: {}",
                target.path
            )
        })?;
    remote_fs
        .create_dir_all(connection_id, parent)
        .await
        .map_err(|error| {
            format!("Failed to create remote project permission rules directory: {error}")
        })?;
    remote_fs
        .write_file(connection_id, &target.path, content.as_bytes())
        .await
        .map_err(|error| format!("Failed to write remote project permission rules: {error}"))
}

// Revisions are opaque. Passing the existing host algorithm also accepts documents
// that were already open in a controller before a host upgrade.
type Revision = fn(Option<&str>) -> String;

pub fn validate_project_permission_rules(rules: &[PermissionRule]) -> Result<(), String> {
    if rules
        .iter()
        .any(|rule| rule.action.trim().is_empty() || rule.resource.trim().is_empty())
    {
        return Err("Project permission rule action and resource must be non-empty".to_string());
    }
    Ok(())
}

pub async fn get_project_permission_rules(
    service: &WorkspaceService,
    revision: Revision,
    id: &str,
) -> Result<ProjectPermissionRulesResponse, String> {
    let target = target(service, id).await?;
    let content = read_project_permission_config_content(&target).await?;
    let rules = content
        .as_deref()
        .map(deserialize_project_permission_config)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or_default()
        .rules;
    Ok(ProjectPermissionRulesResponse {
        rules,
        revision: revision(content.as_deref()),
    })
}

pub async fn save_project_permission_rules(
    service: &WorkspaceService,
    revision: Revision,
    request: SaveProjectPermissionRulesRequest,
) -> Result<ProjectPermissionRulesResponse, String> {
    validate_project_permission_rules(&request.rules)?;

    let target = target(service, &request.workspace_id).await?;
    let current_content = read_project_permission_config_content(&target).await?;
    let current_revision = revision(current_content.as_deref());
    if request.revision != current_revision {
        return Err(
            "Project permission rules changed outside OpenBitFun. Reload before saving."
                .to_string(),
        );
    }

    let content = format!(
        "{}\n",
        serde_json::to_string_pretty(&ProjectPermissionConfig {
            rules: request.rules.clone(),
        })
        .map_err(|error| format!("Failed to serialize project permission rules: {error}"))?
    );
    write_project_permission_config_content(&target, &content).await?;
    Ok(ProjectPermissionRulesResponse {
        rules: request.rules,
        revision: revision(Some(&content)),
    })
}
