use std::sync::Arc;

use openbitfun_runtime_ports::{WorkspaceCommandOptions, WorkspaceShell};

use crate::workspace_search::{
    remote_protocol::{Request, Response},
    ContentSearchRequest, ContentSearchResult, GlobSearchRequest, GlobSearchResult,
    IndexTaskHandle, WorkspaceIndexStatus, WORKSPACE_SEARCH_STDIO_COMMAND,
};

// Search only executables installed on the target. The fallback location is
// the OpenBitFun CLI installer's default for non-interactive shells.
const FIND_CLI: &str = r#"obf_search_cli="$(command -v openbitfun 2>/dev/null)"; case "$obf_search_cli" in /*) ;; *) obf_search_cli="${HOME:-}/.local/bin/openbitfun";; esac; [ -x "$obf_search_cli" ] || exit 127;"#;

#[derive(Clone)]
pub struct RemoteWorkspaceSearchService {
    shell: Arc<dyn WorkspaceShell>,
}

impl RemoteWorkspaceSearchService {
    pub fn new(shell: Arc<dyn WorkspaceShell>) -> Self {
        Self { shell }
    }

    async fn request(&self, request: Request) -> Result<Response, String> {
        let timeout_ms = match request {
            Request::Build | Request::Rebuild => 600_000,
            _ => 120_000,
        };
        let payload = serde_json::to_vec(&request).map_err(|error| error.to_string())?;
        let command =
            format!(r#"({FIND_CLI} exec "$obf_search_cli" {WORKSPACE_SEARCH_STDIO_COMMAND})"#);
        let result = self
            .shell
            .exec_with_stdin(
                &command,
                &payload,
                &Default::default(),
                WorkspaceCommandOptions {
                    timeout_ms: Some(timeout_ms),
                    ..Default::default()
                },
            )
            .await
            .map_err(|error| format!("Remote workspace search transport failed: {error}"))?;
        if result.timed_out || result.interrupted {
            return Err("Remote workspace search timed out or was interrupted".into());
        }
        if result.exit_code == 127
            || (result.exit_code == 2 && result.stderr.contains(WORKSPACE_SEARCH_STDIO_COMMAND))
        {
            return Ok(Response::Unsupported("Install or update the OpenBitFun CLI in the workspace environment to use indexed search".into()));
        }
        if result.exit_code != 0 {
            return Err(format!(
                "Remote workspace search failed (exit {}): {}",
                result.exit_code,
                result.stderr.trim()
            ));
        }
        match serde_json::from_str(&result.stdout) {
            Ok(Response::Error(message)) => Err(message),
            Ok(response) => Ok(response),
            Err(error) => Err(format!("Invalid remote workspace search response: {error}")),
        }
    }

    pub async fn get_index_status(&self, _root_path: &str) -> Result<WorkspaceIndexStatus, String> {
        match self.request(Request::Status).await? {
            Response::Status(status) => Ok(*status),
            response => Err(unexpected(response)),
        }
    }

    pub async fn build_index(&self, _root_path: &str) -> Result<IndexTaskHandle, String> {
        self.index(Request::Build).await
    }

    pub async fn rebuild_index(&self, _root_path: &str) -> Result<IndexTaskHandle, String> {
        self.index(Request::Rebuild).await
    }

    async fn index(&self, request: Request) -> Result<IndexTaskHandle, String> {
        match self.request(request).await? {
            Response::Index(task) => Ok(*task),
            response => Err(unexpected(response)),
        }
    }

    pub async fn search_content(
        &self,
        request: ContentSearchRequest,
    ) -> Result<ContentSearchResult, String> {
        match self.request(Request::Content(request)).await? {
            Response::Content(result) => Ok(*result),
            response => Err(unexpected(response)),
        }
    }

    pub async fn try_search_content(
        &self,
        request: ContentSearchRequest,
    ) -> Result<Option<ContentSearchResult>, String> {
        match self.request(Request::Content(request)).await? {
            Response::Content(result) => Ok(Some(*result)),
            Response::Unsupported(message) => {
                log::debug!("Remote indexed search unavailable: {message}");
                Ok(None)
            }
            response => Err(unexpected(response)),
        }
    }

    pub async fn glob(&self, request: GlobSearchRequest) -> Result<GlobSearchResult, String> {
        match self.request(Request::Glob(request)).await? {
            Response::Glob(result) => Ok(*result),
            response => Err(unexpected(response)),
        }
    }
}

fn unexpected(response: Response) -> String {
    match response {
        Response::Unsupported(message) => message,
        _ => "Unexpected remote workspace search response".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, path::PathBuf};

    use openbitfun_runtime_ports::WorkspaceCommandResult;

    use crate::workspace_search::{
        remote_protocol::serve_workspace_search_in, ContentSearchOutputMode, WorkspaceSearchBackend,
    };

    struct Target {
        root: PathBuf,
        missing_cli: bool,
    }

    #[async_trait::async_trait]
    impl WorkspaceShell for Target {
        async fn exec_with_options(
            &self,
            _: &str,
            _: WorkspaceCommandOptions,
        ) -> anyhow::Result<WorkspaceCommandResult> {
            unreachable!("indexed search must pass the request on stdin")
        }

        async fn exec_with_stdin(
            &self,
            command: &str,
            stdin: &[u8],
            _: &BTreeMap<String, String>,
            _: WorkspaceCommandOptions,
        ) -> anyhow::Result<WorkspaceCommandResult> {
            assert!(command.contains(WORKSPACE_SEARCH_STDIO_COMMAND));
            assert!(
                command.starts_with('('),
                "the workspace cwd must guard the entire command"
            );
            let mut stdout = Vec::new();
            if !self.missing_cli {
                serve_workspace_search_in(&self.root, stdin, &mut stdout)
                    .await
                    .map_err(anyhow::Error::msg)?;
            }
            Ok(WorkspaceCommandResult {
                stdout: String::from_utf8(stdout)?,
                stderr: String::new(),
                exit_code: if self.missing_cli { 127 } else { 0 },
                interrupted: false,
                timed_out: false,
            })
        }
    }

    fn content(pattern: &str) -> ContentSearchRequest {
        ContentSearchRequest {
            // The target always binds requests to the selected workspace.
            repo_root: "/controller/unrelated".into(),
            search_path: None,
            pattern: pattern.into(),
            output_mode: ContentSearchOutputMode::Content,
            case_sensitive: true,
            use_regex: false,
            whole_word: false,
            multiline: false,
            max_results: Some(10),
            globs: Vec::new(),
            file_types: Vec::new(),
            exclude_file_types: Vec::new(),
        }
    }

    #[tokio::test]
    async fn remote_search_falls_back_when_target_cli_lacks_the_protocol() {
        let service = RemoteWorkspaceSearchService::new(Arc::new(Target {
            root: "/unavailable".into(),
            missing_cli: true,
        }));
        assert!(service
            .try_search_content(content("needle"))
            .await
            .unwrap()
            .is_none());
        assert!(service
            .build_index("/unavailable")
            .await
            .unwrap_err()
            .contains("OpenBitFun CLI"));
    }

    #[tokio::test]
    async fn remote_index_survives_worker_exit_and_searches_current_files() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let git = |args: &[&str]| {
            let output = openbitfun_services_core::process_manager::create_command("git")
                .args(args)
                .current_dir(&root)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init"]);
        std::fs::write(root.join("fixture.txt"), "original_needle\n").unwrap();
        git(&["add", "fixture.txt"]);
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "fixture",
        ]);
        let service = RemoteWorkspaceSearchService::new(Arc::new(Target {
            root: root.clone(),
            missing_cli: false,
        }));
        let root_path = root.to_str().unwrap();
        let built = service.build_index(root_path).await.unwrap();
        let reopened = service.get_index_status(root_path).await.unwrap();
        assert!(built.repo_status.snapshot_key.is_some());
        assert!(!root.join(".gitignore").exists());
        let index_file =
            std::path::Path::new(&reopened.repo_status.storage_root).join("worker.lock");
        git(&[
            "check-ignore",
            "-q",
            index_file.strip_prefix(&root).unwrap().to_str().unwrap(),
        ]);
        assert_eq!(
            built.repo_status.snapshot_key,
            reopened.repo_status.snapshot_key
        );

        let indexed = service
            .search_content(content("original_needle"))
            .await
            .unwrap();
        assert!(matches!(
            indexed.backend,
            WorkspaceSearchBackend::Indexed | WorkspaceSearchBackend::IndexedWorkspace
        ));
        assert_eq!(
            indexed.outcome.results[0].matched_content.as_deref(),
            Some("original_needle")
        );

        std::fs::write(root.join("fixture.txt"), "edited_needle\n").unwrap();
        let edited = service
            .search_content(content("edited_needle"))
            .await
            .unwrap();
        assert_eq!(
            edited.outcome.results[0].matched_content.as_deref(),
            Some("edited_needle")
        );

        let mut outside = content("edited_needle");
        outside.search_path = root.parent().map(PathBuf::from);
        assert!(service
            .search_content(outside)
            .await
            .unwrap_err()
            .contains("outside workspace root"));
    }
}
