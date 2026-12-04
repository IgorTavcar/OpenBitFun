use crate::service::remote_ssh::workspace_state::{
    get_remote_workspace_manager, RemoteWorkspaceEntry,
};
use crate::service::search::{
    ContentSearchRequest, ContentSearchResult, GlobSearchRequest, GlobSearchResult,
    IndexTaskHandle, WorkspaceIndexStatus,
};
use openbitfun_services_integrations::remote_ssh::workspace_search::RemoteWorkspaceSearchService as ServiceRemoteWorkspaceSearchService;

#[derive(Clone)]
pub struct RemoteWorkspaceSearchService {
    inner: ServiceRemoteWorkspaceSearchService,
    workspace: RemoteWorkspaceEntry,
    preferred_connection_id: Option<String>,
}

impl RemoteWorkspaceSearchService {
    pub fn with_preferred_connection_id(mut self, preferred_connection_id: Option<String>) -> Self {
        self.preferred_connection_id = preferred_connection_id;
        self
    }

    pub async fn get_index_status(&self, root_path: &str) -> Result<WorkspaceIndexStatus, String> {
        self.resolve_remote_workspace_entry(root_path).await?;
        self.inner.get_index_status(root_path).await
    }

    pub async fn build_index(&self, root_path: &str) -> Result<IndexTaskHandle, String> {
        self.resolve_remote_workspace_entry(root_path).await?;
        self.inner.build_index(root_path).await
    }

    pub async fn rebuild_index(&self, root_path: &str) -> Result<IndexTaskHandle, String> {
        self.resolve_remote_workspace_entry(root_path).await?;
        self.inner.rebuild_index(root_path).await
    }

    pub async fn search_content(
        &self,
        request: ContentSearchRequest,
    ) -> Result<ContentSearchResult, String> {
        self.resolve_remote_workspace_entry(&request.repo_root.to_string_lossy())
            .await?;
        self.inner.search_content(request).await
    }

    pub async fn glob(&self, request: GlobSearchRequest) -> Result<GlobSearchResult, String> {
        self.resolve_remote_workspace_entry(&request.repo_root.to_string_lossy())
            .await?;
        self.inner.glob(request).await
    }

    pub async fn resolve_remote_workspace_entry(
        &self,
        root_path: &str,
    ) -> Result<RemoteWorkspaceEntry, String> {
        validate_search_io_scope(
            &self.workspace,
            root_path,
            self.preferred_connection_id.as_deref(),
        )
    }
}

async fn resolve_search_workspace(workspace_id: &str) -> Result<RemoteWorkspaceEntry, String> {
    let service = crate::service::workspace::get_global_workspace_service()
        .ok_or("Workspace service is unavailable")?;
    let record = service
        .require_workspace(workspace_id)
        .await
        .map_err(|error| error.to_string())?;
    let connection_id = record
        .filesystem_connection_id()?
        .ok_or("Remote search requires a remote workspace")?
        .to_owned();
    let ssh_host = record
        .metadata
        .get("sshHost")
        .and_then(|value| value.as_str())
        .filter(|host| !host.is_empty())
        .ok_or("Remote workspace is missing SSH host metadata")?
        .to_owned();
    Ok(RemoteWorkspaceEntry {
        connection_id,
        ssh_host,
        connection_name: record.name,
        remote_root: crate::service::remote_ssh::normalize_remote_workspace_path(
            &record.root_path.to_string_lossy(),
        ),
    })
}

fn validate_search_io_scope(
    workspace: &RemoteWorkspaceEntry,
    root_path: &str,
    requested_connection: Option<&str>,
) -> Result<RemoteWorkspaceEntry, String> {
    if requested_connection.is_some_and(|connection| connection != workspace.connection_id)
        || crate::service::remote_ssh::normalize_remote_workspace_path(root_path)
            != workspace.remote_root
    {
        return Err("Remote search IO scope differs from the workspace selected by ID".into());
    }
    Ok(workspace.clone())
}

pub async fn remote_workspace_search_service_for_workspace(
    workspace_id: &str,
) -> Result<RemoteWorkspaceSearchService, String> {
    let workspace = resolve_search_workspace(workspace_id).await?;
    let manager =
        get_remote_workspace_manager().ok_or("Remote workspace manager is unavailable")?;
    let ssh = manager
        .get_ssh_manager()
        .await
        .ok_or("SSH manager unavailable")?;
    let files = manager
        .get_file_service()
        .await
        .ok_or("Remote file service unavailable")?;
    let services = openbitfun_services_integrations::remote_ssh::remote_workspace_services(
        workspace.connection_id.clone(),
        files,
        ssh,
        workspace.remote_root.clone(),
    );
    Ok(RemoteWorkspaceSearchService {
        inner: ServiceRemoteWorkspaceSearchService::new(services.shell),
        preferred_connection_id: Some(workspace.connection_id.clone()),
        workspace,
    })
}

#[cfg(test)]
mod identity_tests {
    #[tokio::test]
    async fn search_selects_id_without_a_path_registry_or_active_connection() {
        let root = format!("/search-id-test/{}", uuid::Uuid::new_v4());
        let first = crate::service::workspace::legacy_compat::register_remote_fixture(
            &root,
            "search-a",
            "search.example",
        )
        .await;
        let second = crate::service::workspace::legacy_compat::register_remote_fixture_with_id(
            &root,
            "search-b",
            "search.example",
            Some(&uuid::Uuid::new_v4().to_string()),
        )
        .await;
        let entry = super::resolve_search_workspace(&first.id).await.unwrap();
        let other = super::resolve_search_workspace(&second.id).await.unwrap();
        assert_eq!(entry.connection_id, "search-a");
        assert_eq!(other.connection_id, "search-b");
        assert!(super::resolve_search_workspace(&root).await.is_err());
        assert!(super::validate_search_io_scope(&entry, &root, Some("search-b")).is_err());
        assert!(super::validate_search_io_scope(&entry, "/different/project", None).is_err());
        assert_eq!(
            super::validate_search_io_scope(&entry, &root, None)
                .unwrap()
                .connection_id,
            "search-a"
        );
        let local = tempfile::tempdir().unwrap();
        let local =
            crate::service::workspace::legacy_compat::register_local_fixture(local.path(), None)
                .await;
        assert!(super::resolve_search_workspace(&local.id).await.is_err());
    }
}
