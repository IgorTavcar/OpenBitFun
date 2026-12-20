//! Workspace-scoped Git operations for local and SSH repositories.

use crate::infrastructure::storage::StorageOptions;
use crate::service::git::compound::{
    self, GitCommandRunner, GitCommitAndCheckoutParams, GitPushPlan, LocalGitRunner,
};
use crate::service::git::status_watch::{
    get_global_git_status_monitor, GitStatusReader, GitStatusWatchSnapshot, GitStatusWatchTarget,
};
use crate::service::git::GitCommandOutput;
use crate::service::git::{
    build_git_changed_files_args, build_git_diff_args, parse_name_status_output, GitAddParams,
    GitChangedFile, GitChangedFilesParams, GitCommitParams, GitDiffParams, GitFileStatus,
    GitLogParams, GitPullParams, GitPushParams, GitService,
};
use crate::service::git::{
    trust, GitBranch, GitCommit, GitError, GitOperationResult, GitRepository, GitStatus,
    GitTrustOutcome, GitTrustReport, GitTrustState,
};
use crate::service::remote_ssh::{
    build_remote_git_command as build_remote_git_command_shared, normalize_remote_workspace_path,
};
use crate::service::remote_ssh::{
    workspace_state::ensure_saved_connection_services, SSHConnectionManager,
};
use crate::service::workspace::WorkspaceService;
use crate::service::workspace::{WorkspaceInfo, WorkspaceKind, WorktreeTopologyFreshness};
use log::{error, info};
use openbitfun_services_integrations::remote_ssh::{
    build_remote_git_tracked_change_count_command, SSHCommandOptions,
};
use serde::{Deserialize, Serialize};

mod repositories;
pub use repositories::{
    git_list_workspace_repositories, GitWorkspaceRepositories, GitWorkspaceRepositoriesRequest,
};

async fn ssh_manager() -> Result<SSHConnectionManager, String> {
    ensure_saved_connection_services()
        .await?
        .get_ssh_manager()
        .await
        .ok_or_else(|| "SSH manager is unavailable".into())
}

/// Flattens a Git service failure into the command error string, keeping
/// ownership rejections machine-recognizable across the command boundary. The
/// wire form is produced by `trust`, shared with the app-server surface.
fn git_error_message(context: &str, error: &GitError) -> String {
    match error.untrusted_repository_path() {
        Some(repository_path) => trust::untrusted_repository_error_message(repository_path),
        None => format!("{context}: {error}"),
    }
}

/// Same classification for repositories reached over a remote connection, where
/// only the remote diagnostic text is available.
fn remote_git_error_message(fallback_path: &str, message: String) -> String {
    if trust::is_untrusted_repository_message(&message) {
        let repository_path = trust::untrusted_repository_path_from_message(&message)
            .unwrap_or_else(|| fallback_path.to_string());
        return trust::untrusted_repository_error_message(&repository_path);
    }
    message
}

#[derive(Debug, Clone)]
struct RemoteGitTarget {
    connection_id: String,
    repository_path: String,
}

#[derive(Debug)]
struct RemoteGitOutput {
    stdout: String,
    stderr: String,
    exit_code: i32,
}

/// Resolve the execution environment from the authoritative workspace object.
/// repository_path is only an IO location inside that workspace, never its key.
async fn resolve_remote_git_target(
    service: &WorkspaceService,
    workspace_id: &str,
    repository_path: &str,
) -> Result<Option<RemoteGitTarget>, String> {
    let workspace = service
        .require_workspace(workspace_id)
        .await
        .map_err(|e| e.to_string())?;
    remote_git_target_for_workspace(&workspace, repository_path)
}

fn remote_git_target_for_workspace(
    workspace: &WorkspaceInfo,
    repository_path: &str,
) -> Result<Option<RemoteGitTarget>, String> {
    if workspace.workspace_kind != WorkspaceKind::Remote {
        return Ok(None);
    }
    let connection_id = workspace
        .remote_ssh_connection_id()
        .ok_or("Remote workspace has no saved SSH connection ID")?
        .to_string();
    Ok(Some(RemoteGitTarget {
        connection_id,
        repository_path: normalize_remote_workspace_path(repository_path),
    }))
}

/// Old HostInvoke payloads are decoded only at this temporary upgrade boundary.
async fn resolve_git_request(
    service: &WorkspaceService,
    workspace_id: &mut Option<String>,
    repository_path: &mut String,
    repository_id: Option<&str>,
) -> Result<(), String> {
    if repository_id.is_some() && workspace_id.is_none() {
        return Err("Selecting a repository requires a workspace id".into());
    }
    let workspace = match workspace_id.as_deref() {
        Some(id) => service
            .require_workspace(id)
            .await
            .map_err(|e| e.to_string())?,
        None => service
            .resolve_legacy_workspace_reference(None, repository_path, None, None)
            .await
            .map_err(|e| e.to_string())?
            .ok_or("Legacy Git workspace cannot be resolved; select a workspace by ID")?,
    };
    if let Some(id) = repository_id {
        *repository_path = repositories::resolve_entry(&workspace, id).await?.path;
    } else if workspace_id.is_some() || repository_path.is_empty() {
        *repository_path = workspace.root_path.to_string_lossy().into_owned();
    }
    *workspace_id = Some(workspace.id);
    Ok(())
}

fn build_remote_git_command(repository_path: &str, args: &[String]) -> String {
    build_remote_git_command_shared(repository_path, args)
}

async fn execute_remote_git_command(
    target: &RemoteGitTarget,
    args: &[String],
) -> Result<RemoteGitOutput, String> {
    let manager = ssh_manager().await?;
    let command = build_remote_git_command(&target.repository_path, args);
    let (stdout, stderr, exit_code) = manager
        .execute_command(&target.connection_id, &command)
        .await
        .map_err(|e| e.to_string())?;

    Ok(RemoteGitOutput {
        stdout,
        stderr,
        exit_code,
    })
}

async fn execute_remote_git_success(
    target: &RemoteGitTarget,
    args: &[String],
) -> Result<String, String> {
    let output = execute_remote_git_command(target, args).await?;
    if output.exit_code == 0 {
        Ok(output.stdout)
    } else {
        let error = if output.stderr.trim().is_empty() {
            output.stdout
        } else {
            output.stderr
        };
        Err(remote_git_error_message(
            &target.repository_path,
            error.trim().to_string(),
        ))
    }
}

async fn execute_remote_git_operation(
    target: &RemoteGitTarget,
    args: &[String],
) -> Result<GitOperationResult, String> {
    let output = execute_remote_git_command(target, args).await?;
    let success = output.exit_code == 0;
    let error = remote_operation_error(&target.repository_path, &output);

    Ok(GitOperationResult {
        success,
        data: Some(serde_json::json!({
            "remoteExecution": true,
            "exitCode": output.exit_code,
        })),
        error,
        output: Some(output.stdout),
        duration: None,
    })
}

/// The failure a remote mutation reports, `None` when it succeeded.
///
/// A mutation refused on ownership grounds hits the same wall a read hits, and
/// has to reach the frontend the same way — through the stable code the trust
/// recovery flow branches on. Reporting the raw remote diagnostic instead put
/// `fatal: detected dubious ownership` in front of the user with nothing to do
/// about it, while the same rejection on a read offered the way out.
fn remote_operation_error(fallback_path: &str, output: &RemoteGitOutput) -> Option<String> {
    if output.exit_code == 0 {
        return None;
    }

    Some(remote_git_error_message(
        fallback_path,
        remote_git_diagnostic(output),
    ))
}

fn parse_remote_status_line(
    line: &str,
) -> Option<(String, String, Option<String>, Option<String>)> {
    if line.len() < 4 {
        return None;
    }

    let index = line.chars().next()?;
    let worktree = line.chars().nth(1)?;
    let path = line.get(3..)?.to_string();
    if path.is_empty() {
        return None;
    }

    let index_status = (index != ' ' && index != '?').then(|| index.to_string());
    let workdir_status = (worktree != ' ' && worktree != '?').then(|| worktree.to_string());
    let status = if index == '?' && worktree == '?' {
        "?".to_string()
    } else {
        [index, worktree]
            .into_iter()
            .filter(|c| *c != ' ')
            .collect::<String>()
    };

    Some((path, status, index_status, workdir_status))
}

fn parse_remote_git_status(output: &str) -> GitStatus {
    let mut current_branch = "HEAD".to_string();
    let mut ahead = 0;
    let mut behind = 0;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut conflicts = Vec::new();

    let records = if output.contains('\0') {
        output.split('\0').collect::<Vec<_>>()
    } else {
        output.lines().collect::<Vec<_>>()
    };
    let mut record_index = 0usize;
    while record_index < records.len() {
        let line = records[record_index];
        record_index += 1;
        if line.is_empty() {
            continue;
        }
        if let Some(branch) = line.strip_prefix("## ") {
            let mut branch_part = branch.split("...").next().unwrap_or(branch).trim();
            if let Some((name, _)) = branch_part.split_once(' ') {
                branch_part = name;
            }
            if !branch_part.is_empty() {
                current_branch = branch_part.to_string();
            }

            if let Some(meta_start) = branch.find('[') {
                if let Some(meta_end) = branch[meta_start + 1..].find(']') {
                    let meta = &branch[meta_start + 1..meta_start + 1 + meta_end];
                    for part in meta.split(',').map(str::trim) {
                        if let Some(value) = part.strip_prefix("ahead ") {
                            ahead = value.parse().unwrap_or(0);
                        } else if let Some(value) = part.strip_prefix("behind ") {
                            behind = value.parse().unwrap_or(0);
                        }
                    }
                }
            }
            continue;
        }

        let Some((path, status, index_status, workdir_status)) = parse_remote_status_line(line)
        else {
            continue;
        };

        if status == "?" {
            untracked.push(path);
            continue;
        }

        let is_rename_or_copy = status.contains('R') || status.contains('C');
        if is_rename_or_copy && output.contains('\0') && record_index < records.len() {
            record_index += 1;
        }
        let is_conflict = matches!(
            (status.chars().next(), status.chars().nth(1)),
            (Some('D'), Some('D'))
                | (Some('A'), Some('U'))
                | (Some('U'), Some('D'))
                | (Some('U'), Some('A'))
                | (Some('D'), Some('U'))
                | (Some('A'), Some('A'))
                | (Some('U'), Some('U'))
        );
        if is_conflict {
            conflicts.push(path.clone());
        }

        let file = GitFileStatus {
            path,
            status,
            index_status,
            workdir_status,
        };

        if file.index_status.is_some() {
            staged.push(file.clone());
        }
        if file.workdir_status.is_some() {
            unstaged.push(file);
        }
    }

    GitStatus {
        staged,
        unstaged,
        untracked,
        conflicts,
        current_branch,
        ahead,
        behind,
    }
}

fn parse_remote_branches(output: &str) -> Vec<GitBranch> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(6, '\t');
            let current = fields.next()? == "*";
            let full_ref = fields.next()?;
            let name = fields.next()?.to_string();
            let upstream = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let last_commit = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let last_commit_date = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let remote = full_ref.starts_with("refs/remotes/");

            Some(GitBranch {
                name,
                current,
                remote,
                upstream,
                ahead: 0,
                behind: 0,
                last_commit,
                last_commit_date: last_commit_date.clone(),
                base_branch: None,
                child_branches: None,
                merged_branches: None,
                branch_type: None,
                has_conflicts: None,
                can_merge: None,
                is_stale: None,
                merge_status: None,
                stats: None,
                created_at: None,
                last_activity_at: last_commit_date,
                tags: None,
                description: None,
                linked_issues: None,
            })
        })
        .collect()
}

fn parse_remote_commits(output: &str) -> Vec<GitCommit> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(6, '\t');
            let hash = fields.next()?.to_string();
            let short_hash = fields.next()?.to_string();
            let author = fields.next()?.to_string();
            let author_email = fields.next()?.to_string();
            let date = fields.next()?.to_string();
            let message = fields.next().unwrap_or_default().to_string();
            Some(GitCommit {
                hash,
                short_hash,
                message,
                author,
                author_email,
                date,
                parents: Vec::new(),
                additions: None,
                deletions: None,
                files_changed: None,
            })
        })
        .collect()
}

fn remote_commit_history(
    repository_path: &str,
    output: &RemoteGitOutput,
) -> Result<Vec<GitCommit>, String> {
    if output.exit_code == 0 {
        return Ok(parse_remote_commits(&output.stdout));
    }
    // The SSH command pins LC_ALL=C. Git distinguishes an unborn branch
    // from a broken ref or a missing commit object in its diagnostic.
    let diagnostic = remote_git_diagnostic(output);
    if output.exit_code == 128
        && diagnostic.starts_with("fatal: your current branch '")
        && diagnostic.ends_with("' does not have any commits yet")
        && !diagnostic.contains('\n')
    {
        return Ok(Vec::new());
    }
    Err(remote_git_error_message(repository_path, diagnostic))
}

fn git_log_args(params: &GitLogParams) -> Vec<String> {
    let mut args = vec![
        "log".to_string(),
        format!("--max-count={}", params.max_count.unwrap_or(50)),
        "--format=%H%x09%h%x09%an%x09%ae%x09%ci%x09%s".to_string(),
    ];
    if let Some(skip) = params.skip {
        args.push(format!("--skip={skip}"));
    }
    if let Some(author) = params.author.as_deref().filter(|s| !s.trim().is_empty()) {
        args.push(format!("--author={author}"));
    }
    if let Some(grep) = params.grep.as_deref().filter(|s| !s.trim().is_empty()) {
        args.push(format!("--grep={grep}"));
    }
    if let Some(since) = params.since.as_deref().filter(|s| !s.trim().is_empty()) {
        args.push(format!("--since={since}"));
    }
    if let Some(until) = params.until.as_deref().filter(|s| !s.trim().is_empty()) {
        args.push(format!("--until={until}"));
    }
    args
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepositoryRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTrackedChangeCountRequest {
    #[serde(alias = "workspace_id")]
    pub workspace_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResolveRevisionRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceBranchesRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "include_remote")]
    pub include_remote: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitsRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: Option<GitLogParams>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAddFilesRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitAddParams,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitCommitParams,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPushRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitPushParams,
    /// Publishes the current branch (`push -u <origin|only remote> <branch>`)
    /// when it has no upstream and `params` names neither remote nor branch.
    /// Absent (older clients): the push runs exactly as requested.
    #[serde(default)]
    #[serde(alias = "publish_if_no_upstream")]
    pub publish_if_no_upstream: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitPullRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitPullParams,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCheckoutBranchRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "branch_name")]
    pub branch_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCreateBranchRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "branch_name")]
    pub branch_name: String,
    #[serde(alias = "start_point")]
    pub start_point: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDeleteBranchRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "branch_name")]
    pub branch_name: String,
    pub force: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitDiffParams,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangedFilesRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub params: GitChangedFilesParams,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResetFilesRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub files: Vec<String>,
    pub staged: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResetToCommitRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "commit_hash")]
    pub commit_hash: String,
    pub mode: String, // "soft", "mixed", or "hard"
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitGetFileContentRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "file_path")]
    pub file_path: String,
    pub commit: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCherryPickRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "commit_hash")]
    pub commit_hash: String,
    #[serde(alias = "no_commit")]
    pub no_commit: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAddWorktreeRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub branch: String,
    #[serde(alias = "create_branch")]
    pub create_branch: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoveWorktreeRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(alias = "worktree_path")]
    pub worktree_path: String,
    pub force: Option<bool>,
}

/// Read-only ownership-trust probe for a repository.
///
/// Git refuses to operate on a repository owned by another user until the path
/// is listed in the protected `safe.directory` configuration. Surfaces call
/// this to tell that state apart from "not a repository" before offering the
/// trust decision.
pub async fn git_get_repository_trust(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitTrustReport, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return inspect_remote_repository_trust(&target).await;
    }

    GitService::inspect_trust(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to inspect Git repository trust: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to inspect Git repository trust", &e)
        })
}

/// Grants ownership trust for a repository after the user confirmed it.
///
/// Writes the `safe.directory` exception Git asks for, then re-probes the
/// repository. A decision that could not be applied here (remote workspace,
/// read-only configuration) is reported with `state != trusted` and the manual
/// command, never silently swallowed.
pub async fn git_trust_repository(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitTrustOutcome, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let report = inspect_remote_repository_trust(&target).await?;
        info!(
            "Git repository trust must be granted on the remote host: path={}",
            target.repository_path
        );
        return Ok(GitTrustOutcome {
            already_trusted: report.state == GitTrustState::Trusted,
            state: report.state,
            repository_path: report.repository_path,
            added_entries: Vec::new(),
            detail: report.detail,
            manual_command: report.manual_command,
        });
    }

    let outcome = GitService::trust_repository(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to trust Git repository: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to trust Git repository", &e)
        })?;
    info!(
        "Git repository trust decision applied: path={}, state={:?}, added={}",
        request.repository_path,
        outcome.state,
        outcome.added_entries.len()
    );
    Ok(outcome)
}

async fn inspect_remote_repository_trust(
    target: &RemoteGitTarget,
) -> Result<GitTrustReport, String> {
    let output = execute_remote_git_command(
        target,
        &["rev-parse".to_string(), "--show-toplevel".to_string()],
    )
    .await?;

    if output.exit_code == 0 {
        // A successful `--show-toplevel` always names the worktree. Empty
        // output means the transport, not Git, produced this result; calling it
        // "trusted" would report a repository we never actually saw.
        // Normalized like every local path, so a remote report and a local one
        // are comparable and a `safe.directory` entry derived from either has
        // the same spelling.
        let Some(repository_path) = trust::normalize_trust_path(&output.stdout) else {
            return Err(
                "Failed to inspect Git repository trust on the remote host: git reported success without a repository path"
                    .to_string(),
            );
        };
        return Ok(GitTrustReport {
            state: GitTrustState::Trusted,
            repository_path: Some(repository_path),
            detail: None,
            manual_command: None,
        });
    }

    let diagnostic = remote_git_diagnostic(&output);
    if trust::is_untrusted_repository_message(&diagnostic) {
        let repository_path = trust::untrusted_repository_path_from_message(&diagnostic)
            .or_else(|| trust::normalize_trust_path(&target.repository_path))
            .unwrap_or_else(|| target.repository_path.clone());
        let manual_command = trust::manual_trust_command(&repository_path);
        return Ok(GitTrustReport {
            state: GitTrustState::TrustRequired,
            repository_path: Some(repository_path),
            detail: Some(diagnostic),
            manual_command: Some(manual_command),
        });
    }

    if trust::is_missing_repository_message(&diagnostic) {
        return Ok(GitTrustReport {
            state: GitTrustState::NotARepository,
            repository_path: trust::normalize_trust_path(&target.repository_path)
                .or_else(|| Some(target.repository_path.clone())),
            detail: Some(diagnostic),
            manual_command: None,
        });
    }

    // Anything else — a denied path, a broken `.git`, an SSH wrapper that died
    // — means the probe could not reach an answer. The local inspection returns
    // an error there, and so must this one: reporting "not a repository" would
    // send the user to initialize one over a repository that is already there.
    Err(format!(
        "Failed to inspect Git repository trust on the remote host: {}",
        if diagnostic.is_empty() {
            format!("git exited with code {}", output.exit_code)
        } else {
            diagnostic
        }
    ))
}

/// The remote diagnostic to classify: stderr when Git wrote one, stdout
/// otherwise (some SSH wrappers merge the streams).
fn remote_git_diagnostic(output: &RemoteGitOutput) -> String {
    if output.stderr.trim().is_empty() {
        output.stdout.trim().to_string()
    } else {
        output.stderr.trim().to_string()
    }
}

/// Whether a remote `rev-parse --is-inside-work-tree` found a repository.
///
/// Mirrors the local [`crate::service::git::utils::is_git_repository`]:
/// a repository Git refuses on ownership grounds still *is* one, and answering
/// `false` there hides the recovery affordance behind "not a repository".
fn remote_probe_found_repository(output: &RemoteGitOutput) -> bool {
    if output.exit_code == 0 {
        return output.stdout.trim() == "true";
    }
    trust::is_untrusted_repository_message(&remote_git_diagnostic(output))
}

pub async fn git_is_repository(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<bool, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        execute_remote_git_command(
            &target,
            &["rev-parse".to_string(), "--is-inside-work-tree".to_string()],
        )
        .await
        .map(|output| remote_probe_found_repository(&output))
    } else {
        GitService::is_repository(&request.repository_path)
            .await
            .map_err(|e| {
                error!(
                    "Failed to check Git repository: path={}, error={}",
                    request.repository_path, e
                );
                git_error_message("Failed to check Git repository", &e)
            })
    }
}

pub async fn git_get_repository(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitRepository, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let current_branch = execute_remote_git_success(
            &target,
            &["branch".to_string(), "--show-current".to_string()],
        )
        .await
        .map(|s| {
            let branch = s.trim();
            if branch.is_empty() {
                "HEAD".to_string()
            } else {
                branch.to_string()
            }
        })?;
        let remotes_output = execute_remote_git_success(&target, &["remote".to_string()]).await?;
        let status =
            execute_remote_git_success(&target, &["status".to_string(), "--porcelain".to_string()])
                .await?;

        let name = target
            .repository_path
            .rsplit('/')
            .find(|part| !part.is_empty())
            .unwrap_or("/")
            .to_string();

        return Ok(GitRepository {
            path: target.repository_path,
            name,
            current_branch,
            is_bare: false,
            has_changes: !status.trim().is_empty(),
            remotes: remotes_output
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
        });
    }

    GitService::get_repository(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to get Git repository info: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to get Git repository info", &e)
        })
}

pub async fn git_get_repository_basic(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitRepository, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let result = async {
        if let Some(target) = resolve_remote_git_target(
            service,
            request.workspace_id.as_deref().expect("resolved workspace"),
            &request.repository_path,
        )
        .await?
        {
            let current_branch = execute_remote_git_success(
                &target,
                &["branch".to_string(), "--show-current".to_string()],
            )
            .await
            .map(|s| {
                let branch = s.trim();
                if branch.is_empty() {
                    "HEAD".to_string()
                } else {
                    branch.to_string()
                }
            })?;

            let name = target
                .repository_path
                .rsplit('/')
                .find(|part| !part.is_empty())
                .unwrap_or("/")
                .to_string();

            Ok(GitRepository {
                path: target.repository_path,
                name,
                current_branch,
                is_bare: false,
                has_changes: false,
                remotes: Vec::new(),
            })
        } else {
            GitService::get_repository_basic(&request.repository_path)
                .await
                .map_err(|e| {
                    error!(
                        "Failed to get basic Git repository info: path={}, error={}",
                        request.repository_path, e
                    );
                    git_error_message("Failed to get basic Git repository info", &e)
                })
        }
    }
    .await;

    result
}

pub async fn git_resolve_revision(
    service: &WorkspaceService,
    mut request: GitResolveRevisionRequest,
) -> Result<String, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let revision = request.revision.trim();
    if revision.is_empty() {
        return Err("Revision cannot be empty".to_string());
    }

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return execute_remote_git_success(
            &target,
            &[
                "rev-parse".to_string(),
                "--verify".to_string(),
                format!("{}^{{commit}}", revision),
            ],
        )
        .await
        .map(|output| output.trim().to_string());
    }

    GitService::resolve_revision(&request.repository_path, revision)
        .await
        .map_err(|e| git_error_message("Failed to resolve Git revision", &e))
}

pub async fn git_get_tracked_change_count(
    service: &WorkspaceService,
    request: GitTrackedChangeCountRequest,
) -> Result<Option<usize>, String> {
    let workspace = service
        .require_workspace(&request.workspace_id)
        .await
        .map_err(|e| e.to_string())?;
    if let Some(target) =
        remote_git_target_for_workspace(&workspace, &workspace.root_path.to_string_lossy())?
    {
        let manager = ssh_manager().await?;
        let command = build_remote_git_tracked_change_count_command(&target.repository_path);
        let output = manager
            .execute_command_with_options(
                &target.connection_id,
                &command,
                SSHCommandOptions {
                    timeout_ms: Some(5_000),
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        if output.timed_out || output.interrupted {
            return Err("Remote Git change count was interrupted".into());
        }
        if output.exit_code != 0 {
            if trust::is_missing_repository_message(&output.stderr) {
                return Ok(None);
            }
            return Err(remote_git_error_message(
                &target.repository_path,
                format!("Failed to count tracked changes: {}", output.stderr.trim()),
            ));
        }
        return output
            .stdout
            .trim()
            .parse()
            .map(Some)
            .map_err(|_| "Invalid remote Git change count".into());
    }
    GitService::get_tracked_change_count(&workspace.root_path)
        .await
        .map_err(|error| git_error_message("Failed to count tracked changes", &error))
}

pub async fn git_get_status(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitStatus, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let output = execute_remote_git_success(
            &target,
            &[
                "status".to_string(),
                "--porcelain=v1".to_string(),
                "--branch".to_string(),
                "-z".to_string(),
            ],
        )
        .await?;
        return Ok(parse_remote_git_status(&output));
    }

    GitService::get_status(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to get Git status: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to get Git status", &e)
        })
}

pub async fn git_get_branches(
    service: &WorkspaceService,
    mut request: GitWorkspaceBranchesRequest,
) -> Result<Vec<GitBranch>, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let include_remote = request.include_remote.unwrap_or(false);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec![
            "for-each-ref".to_string(),
            "--format=%(if)%(HEAD)%(then)*%(else) %(end)%09%(refname)%09%(refname:short)%09%(upstream:short)%09%(objectname)%09%(committerdate:iso-strict)".to_string(),
            "refs/heads".to_string(),
        ];
        if include_remote {
            args.push("refs/remotes".to_string());
        }
        let output = execute_remote_git_success(&target, &args).await?;
        return Ok(parse_remote_branches(&output));
    }

    GitService::get_branches(&request.repository_path, include_remote)
        .await
        .map_err(|e| {
            error!(
                "Failed to get Git branches: path={}, include_remote={}, error={}",
                request.repository_path, include_remote, e
            );
            git_error_message("Failed to get Git branches", &e)
        })
}

pub async fn git_get_enhanced_branches(
    service: &WorkspaceService,
    mut request: GitWorkspaceBranchesRequest,
) -> Result<Vec<GitBranch>, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let include_remote = request.include_remote.unwrap_or(false);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec![
            "for-each-ref".to_string(),
            "--format=%(if)%(HEAD)%(then)*%(else) %(end)%09%(refname)%09%(refname:short)%09%(upstream:short)%09%(objectname)%09%(committerdate:iso-strict)".to_string(),
            "refs/heads".to_string(),
        ];
        if include_remote {
            args.push("refs/remotes".to_string());
        }
        let output = execute_remote_git_success(&target, &args).await?;
        return Ok(parse_remote_branches(&output));
    }

    GitService::get_enhanced_branches(&request.repository_path, include_remote)
        .await
        .map_err(|e| {
            error!(
                "Failed to get enhanced Git branches: path={}, include_remote={}, error={}",
                request.repository_path, include_remote, e
            );
            git_error_message("Failed to get enhanced Git branches", &e)
        })
}

pub async fn git_get_commits(
    service: &WorkspaceService,
    mut request: GitCommitsRequest,
) -> Result<Vec<GitCommit>, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let params = request.params.unwrap_or_default();
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let output = execute_remote_git_command(&target, &git_log_args(&params)).await?;
        return remote_commit_history(&target.repository_path, &output);
    }

    GitService::get_commits(&request.repository_path, params)
        .await
        .map_err(|e| {
            error!(
                "Failed to get Git commits: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to get Git commits", &e)
        })
}

pub async fn git_add_files(
    service: &WorkspaceService,
    mut request: GitAddFilesRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec!["add".to_string()];
        if request.params.all.unwrap_or(false) {
            args.push("-A".to_string());
        } else if request.params.update.unwrap_or(false) {
            args.push("-u".to_string());
        } else {
            args.extend(request.params.files);
        }
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::add_files(&request.repository_path, request.params)
        .await
        .map_err(|e| {
            error!(
                "Failed to add files: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to add files", &e)
        })
}

pub async fn git_commit(
    service: &WorkspaceService,
    mut request: GitCommitRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec![
            "commit".to_string(),
            "-m".to_string(),
            request.params.message.clone(),
        ];
        if request.params.amend.unwrap_or(false) {
            args.push("--amend".to_string());
        }
        if request.params.all.unwrap_or(false) {
            args.push("-a".to_string());
        }
        if request.params.no_verify.unwrap_or(false) {
            args.push("--no-verify".to_string());
        }
        if let Some(author) = request.params.author {
            args.push("--author".to_string());
            args.push(format!("{} <{}>", author.name, author.email));
        }
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::commit(&request.repository_path, request.params)
        .await
        .map_err(|e| {
            error!(
                "Failed to commit: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to commit", &e)
        })
}

pub async fn git_push(
    service: &WorkspaceService,
    mut request: GitPushRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if request.publish_if_no_upstream {
        let (runner, remote) = git_runner_for(
            service,
            request.workspace_id.as_deref().expect("resolved workspace"),
            &request.repository_path,
        )
        .await?;
        let plan = GitPushPlan {
            remote: request.params.remote,
            branch: request.params.branch,
            force: request.params.force.unwrap_or(false),
            set_upstream: request.params.set_upstream.unwrap_or(false),
            publish_if_no_upstream: true,
            timeout: remote.is_none().then(|| std::time::Duration::from_secs(30)),
        };
        return compound::push(runner.as_ref(), plan)
            .await
            .map_err(|error| compound_error("Failed to push", remote.as_ref(), error));
    }
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec!["push".to_string()];
        if request.params.force.unwrap_or(false) {
            args.push("--force".to_string());
        }
        if request.params.set_upstream.unwrap_or(false) {
            args.push("-u".to_string());
        }
        if let Some(remote) = request.params.remote {
            args.push(remote);
        }
        if let Some(branch) = request.params.branch {
            args.push(branch);
        }
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::push(&request.repository_path, request.params)
        .await
        .map_err(|e| {
            error!(
                "Failed to push: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to push", &e)
        })
}

pub async fn git_pull(
    service: &WorkspaceService,
    mut request: GitPullRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec!["pull".to_string()];
        if request.params.rebase.unwrap_or(false) {
            args.push("--rebase".to_string());
        }
        if let Some(remote) = request.params.remote {
            args.push(remote);
        }
        if let Some(branch) = request.params.branch {
            args.push(branch);
        }
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::pull(&request.repository_path, request.params)
        .await
        .map_err(|e| {
            error!(
                "Failed to pull: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to pull", &e)
        })
}

pub async fn git_checkout_branch(
    service: &WorkspaceService,
    mut request: GitCheckoutBranchRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return execute_remote_git_operation(
            &target,
            &["checkout".to_string(), request.branch_name],
        )
        .await;
    }

    GitService::checkout_branch(&request.repository_path, &request.branch_name)
        .await
        .map_err(|e| {
            error!(
                "Failed to checkout branch: path={}, branch={}, error={}",
                request.repository_path, request.branch_name, e
            );
            git_error_message("Failed to checkout branch", &e)
        })
}

pub async fn git_create_branch(
    service: &WorkspaceService,
    mut request: GitCreateBranchRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec![
            "checkout".to_string(),
            "-b".to_string(),
            request.branch_name,
        ];
        if let Some(start_point) = request.start_point.filter(|s| !s.trim().is_empty()) {
            args.push(start_point);
        }
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::create_branch(
        &request.repository_path,
        &request.branch_name,
        request.start_point.as_deref(),
    )
    .await
    .map_err(|e| {
        error!(
            "Failed to create branch: path={}, branch={}, error={}",
            request.repository_path, request.branch_name, e
        );
        git_error_message("Failed to create branch", &e)
    })
}

pub async fn git_delete_branch(
    service: &WorkspaceService,
    mut request: GitDeleteBranchRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    let force = request.force.unwrap_or(false);
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return execute_remote_git_operation(
            &target,
            &[
                "branch".to_string(),
                if force { "-D" } else { "-d" }.to_string(),
                request.branch_name,
            ],
        )
        .await;
    }

    GitService::delete_branch(&request.repository_path, &request.branch_name, force)
        .await
        .map_err(|e| {
            error!(
                "Failed to delete branch: path={}, branch={}, force={}, error={}",
                request.repository_path, request.branch_name, force, e
            );
            git_error_message("Failed to delete branch", &e)
        })
}

pub async fn git_get_diff(
    service: &WorkspaceService,
    mut request: GitDiffRequest,
) -> Result<String, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let diff =
            execute_remote_git_success(&target, &build_git_diff_args(&request.params)).await?;
        let manager = ssh_manager().await?;
        let runner = RemoteGitRunner {
            manager,
            target: target.clone(),
        };
        return compound::append_untracked_patches(&runner, &request.params, diff)
            .await
            .map_err(|error| remote_git_error_message(&target.repository_path, error.to_string()));
    }

    let diff = GitService::get_diff(&request.repository_path, &request.params)
        .await
        .map_err(|e| {
            error!(
                "Failed to get Git diff: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to get Git diff", &e)
        })?;
    // An untracked file among `files` is drawn as all additions.
    compound::append_untracked_patches(
        &LocalGitRunner::new(request.repository_path.as_str()),
        &request.params,
        diff,
    )
    .await
    .map_err(|e| git_error_message("Failed to get Git diff", &e))
}

pub async fn git_get_changed_files(
    service: &WorkspaceService,
    mut request: GitChangedFilesRequest,
) -> Result<Vec<GitChangedFile>, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    info!(
        "Getting changed Git files for repository: {}",
        request.repository_path
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let output =
            execute_remote_git_success(&target, &build_git_changed_files_args(&request.params))
                .await?;
        return Ok(parse_name_status_output(&output));
    }

    GitService::get_changed_files(&request.repository_path, &request.params)
        .await
        .map_err(|e| {
            error!("Failed to get changed Git files: {}", e);
            git_error_message("Failed to get changed Git files", &e)
        })
}

pub async fn git_reset_files(
    service: &WorkspaceService,
    mut request: GitResetFilesRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    let staged = request.staged.unwrap_or(false);

    info!(
        "Resetting files in '{}' (staged: {}): {:?}",
        request.repository_path, staged, request.files
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec!["restore".to_string()];
        if staged {
            args.push("--staged".to_string());
        }
        args.extend(request.files);
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::reset_files(&request.repository_path, &request.files, staged)
        .await
        .map(|output| GitOperationResult {
            success: true,
            data: None,
            error: None,
            output: Some(output),
            duration: None,
        })
        .map_err(|e| git_error_message("Failed to reset files", &e))
}

pub async fn git_get_file_content(
    service: &WorkspaceService,
    mut request: GitGetFileContentRequest,
) -> Result<String, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    info!(
        "Getting file content for '{}' at commit '{:?}' in repo '{}'",
        request.file_path, request.commit, request.repository_path
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let object_spec = format!(
            "{}:{}",
            request.commit.as_deref().unwrap_or("HEAD"),
            request.file_path
        );
        return execute_remote_git_success(&target, &["show".to_string(), object_spec]).await;
    }

    let content = GitService::get_file_content(
        &request.repository_path,
        &request.file_path,
        request.commit.as_deref(),
    )
    .await
    .map_err(|e| git_error_message("Failed to get file content", &e))?;

    Ok(content)
}

pub async fn git_reset_to_commit(
    service: &WorkspaceService,
    mut request: GitResetToCommitRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    info!(
        "Resetting to commit '{}' with mode '{}' in repo '{}'",
        request.commit_hash, request.mode, request.repository_path
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mode_flag = match request.mode.as_str() {
            "soft" => "--soft",
            "mixed" => "--mixed",
            "hard" => "--hard",
            _ => return Err(format!("Invalid reset mode: {}", request.mode)),
        };
        return execute_remote_git_operation(
            &target,
            &[
                "reset".to_string(),
                mode_flag.to_string(),
                request.commit_hash,
            ],
        )
        .await;
    }

    GitService::reset_to_commit(
        &request.repository_path,
        &request.commit_hash,
        &request.mode,
    )
    .await
    .map_err(|e| {
        error!(
            "Failed to reset to commit: path={}, commit={}, mode={}, error={}",
            request.repository_path, request.commit_hash, request.mode, e
        );
        git_error_message("Failed to reset", &e)
    })
}

pub async fn git_get_graph(
    service: &WorkspaceService,
    repository_path: Option<String>,
    mut workspace_id: Option<String>,
    repository_id: Option<String>,
    max_count: Option<usize>,
    branch_name: Option<String>,
) -> Result<crate::service::git::GitGraph, String> {
    let mut repository_path = repository_path.unwrap_or_default();
    info!(
        "Getting git graph: repository_path={}, max_count={:?}, branch_name={:?}",
        repository_path, max_count, branch_name
    );

    resolve_git_request(
        service,
        &mut workspace_id,
        &mut repository_path,
        repository_id.as_deref(),
    )
    .await?;
    if resolve_remote_git_target(
        service,
        workspace_id.as_deref().expect("resolved workspace"),
        &repository_path,
    )
    .await?
    .is_some()
    {
        return Err("Git graph is not supported for remote SSH workspaces yet".to_string());
    }

    GitService::get_git_graph_for_branch(&repository_path, max_count, branch_name)
        .await
        .map_err(|e| git_error_message("Failed to get Git graph", &e))
}

pub async fn git_cherry_pick(
    service: &WorkspaceService,
    mut request: GitCherryPickRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    let no_commit = request.no_commit.unwrap_or(false);

    info!(
        "Cherry-picking commit '{}' in repo '{}' (no_commit: {})",
        request.commit_hash, request.repository_path, no_commit
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        let mut args = vec!["cherry-pick".to_string()];
        if no_commit {
            args.push("-n".to_string());
        }
        args.push(request.commit_hash);
        return execute_remote_git_operation(&target, &args).await;
    }

    GitService::cherry_pick(&request.repository_path, &request.commit_hash, no_commit)
        .await
        .map_err(|e| {
            error!(
                "Failed to cherry-pick: path={}, commit={}, no_commit={}, error={}",
                request.repository_path, request.commit_hash, no_commit, e
            );
            git_error_message("Failed to cherry-pick", &e)
        })
}

pub async fn git_cherry_pick_abort(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    info!("Aborting cherry-pick in repo '{}'", request.repository_path);

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return execute_remote_git_operation(
            &target,
            &["cherry-pick".to_string(), "--abort".to_string()],
        )
        .await;
    }

    GitService::cherry_pick_abort(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to abort cherry-pick: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to abort cherry-pick", &e)
        })
}

pub async fn git_cherry_pick_continue(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    info!(
        "Continuing cherry-pick in repo '{}'",
        request.repository_path
    );

    if let Some(target) = resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    {
        return execute_remote_git_operation(
            &target,
            &["cherry-pick".to_string(), "--continue".to_string()],
        )
        .await;
    }

    GitService::cherry_pick_continue(&request.repository_path)
        .await
        .map_err(|e| {
            error!(
                "Failed to continue cherry-pick: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to continue cherry-pick", &e)
        })
}

pub async fn git_list_worktrees(
    service: &WorkspaceService,
    mut request: GitRepositoryRequest,
) -> Result<Vec<crate::service::git::GitWorktreeInfo>, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    info!("Listing worktrees for '{}'", request.repository_path);

    if resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    .is_some()
    {
        return Err("Git worktrees are not supported for remote SSH workspaces yet".to_string());
    }

    service
        .list_worktrees(
            std::path::Path::new(&request.repository_path),
            WorktreeTopologyFreshness::ForceRefresh,
        )
        .await
        .map_err(|e| {
            error!(
                "Failed to list worktrees: path={}, error={}",
                request.repository_path, e
            );
            git_error_message("Failed to list worktrees", &e)
        })
}

pub async fn git_add_worktree(
    service: &WorkspaceService,
    mut request: GitAddWorktreeRequest,
) -> Result<crate::service::git::GitWorktreeInfo, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let create_branch = request.create_branch.unwrap_or(false);
    info!(
        "Adding worktree for branch '{}' in '{}' (create_branch: {})",
        request.branch, request.repository_path, create_branch
    );

    if resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    .is_some()
    {
        return Err("Git worktrees are not supported for remote SSH workspaces yet".to_string());
    }

    let worktree =
        GitService::add_worktree(&request.repository_path, &request.branch, create_branch)
            .await
            .map_err(|e| {
                error!(
                    "Failed to add worktree: path={}, branch={}, create_branch={}, error={}",
                    request.repository_path, request.branch, create_branch, e
                );
                git_error_message("Failed to add worktree", &e)
            })?;
    service
        .invalidate_worktree_topology(std::path::Path::new(&request.repository_path))
        .await;
    Ok(worktree)
}

pub async fn git_remove_worktree(
    service: &WorkspaceService,
    mut request: GitRemoveWorktreeRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let force = request.force.unwrap_or(false);
    info!(
        "Removing worktree '{}' from '{}' (force: {})",
        request.worktree_path, request.repository_path, force
    );

    if resolve_remote_git_target(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?
    .is_some()
    {
        return Err("Git worktrees are not supported for remote SSH workspaces yet".to_string());
    }

    let result =
        GitService::remove_worktree(&request.repository_path, &request.worktree_path, force)
            .await
            .map_err(|e| {
                error!(
                    "Failed to remove worktree: path={}, worktree_path={}, force={}, error={}",
                    request.repository_path, request.worktree_path, force, e
                );
                git_error_message("Failed to remove worktree", &e)
            })?;
    service
        .invalidate_worktree_topology(std::path::Path::new(&request.repository_path))
        .await;
    Ok(result)
}

// MARK: Compound workbench operations and status liveness (logic batch 5)

/// Runs Git for the compound operations on an SSH host.
struct RemoteGitRunner {
    manager: openbitfun_services_integrations::remote_ssh::SSHConnectionManager,
    target: RemoteGitTarget,
}

#[async_trait::async_trait]
impl GitCommandRunner for RemoteGitRunner {
    async fn run(&self, args: &[String]) -> Result<GitCommandOutput, GitError> {
        let command = build_remote_git_command(&self.target.repository_path, args);
        let (stdout, stderr, exit_code) = self
            .manager
            .execute_command(&self.target.connection_id, &command)
            .await
            .map_err(|error| GitError::CommandFailed(error.to_string()))?;
        Ok(GitCommandOutput {
            stdout,
            stderr,
            exit_code,
        })
    }
}

/// The runner for a resolved request: the SSH host of a remote workspace, or
/// the local repository.
async fn git_runner_for(
    service: &WorkspaceService,
    workspace_id: &str,
    repository_path: &str,
) -> Result<(Box<dyn GitCommandRunner>, Option<RemoteGitTarget>), String> {
    match resolve_remote_git_target(service, workspace_id, repository_path).await? {
        Some(target) => {
            let manager = ssh_manager().await?;
            Ok((
                Box::new(RemoteGitRunner {
                    manager,
                    target: target.clone(),
                }),
                Some(target),
            ))
        }
        None => Ok((Box::new(LocalGitRunner::new(repository_path)), None)),
    }
}

fn compound_error(context: &str, remote: Option<&RemoteGitTarget>, error: GitError) -> String {
    match remote {
        Some(target) => remote_git_error_message(&target.repository_path, error.to_string()),
        None => git_error_message(context, &error),
    }
}

/// Publishes the repository's status after a mutating command, so every
/// client (and an SSH workspace, which has no watcher) sees the result at once.
struct GitStatusPoke {
    workspace_id: Option<String>,
    repository_path: String,
}

impl GitStatusPoke {
    fn new(workspace_id: &Option<String>, repository_path: &str) -> Self {
        Self {
            workspace_id: workspace_id.clone(),
            repository_path: repository_path.to_string(),
        }
    }
}

impl Drop for GitStatusPoke {
    fn drop(&mut self) {
        get_global_git_status_monitor().poke(self.workspace_id.as_deref(), &self.repository_path);
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiscardFilesRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    pub files: Vec<String>,
    /// Untracked paths among `files` are deleted only when set; without it the
    /// command refuses instead of deleting user files.
    #[serde(default)]
    #[serde(alias = "include_untracked")]
    pub include_untracked: bool,
}

/// Discards the changes of `files`, whatever their state: tracked files go
/// back to `HEAD` (index and working tree), files only added in the index are
/// removed, and untracked files are deleted when `includeUntracked` is set.
pub async fn git_discard_files(
    service: &WorkspaceService,
    mut request: GitDiscardFilesRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    let (runner, remote) = git_runner_for(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?;
    compound::discard_files(runner.as_ref(), &request.files, request.include_untracked)
        .await
        .map_err(|error| compound_error("Failed to discard changes", remote.as_ref(), error))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitAndCheckoutRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    #[serde(flatten)]
    pub params: GitCommitAndCheckoutParams,
}

/// Commit & switch as one operation: stages `files`, commits with `message`,
/// then checks out `targetBranch` (created from `startPoint` when given).
/// Refuses before committing while conflicts are unresolved; a checkout that
/// still fails reports `success: false`, `data.committed` and the blocking files.
pub async fn git_commit_and_checkout(
    service: &WorkspaceService,
    mut request: GitCommitAndCheckoutRequest,
) -> Result<GitOperationResult, String> {
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let _poke = GitStatusPoke::new(&request.workspace_id, &request.repository_path);
    let (runner, remote) = git_runner_for(
        service,
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
    )
    .await?;
    compound::commit_and_checkout(runner.as_ref(), request.params)
        .await
        .map_err(|error| compound_error("Failed to commit and switch", remote.as_ref(), error))
}

struct LocalStatusReader(String);

#[async_trait::async_trait]
impl GitStatusReader for LocalStatusReader {
    async fn read_status(&self) -> Result<GitStatus, String> {
        GitService::get_status(&self.0)
            .await
            .map_err(|error| git_error_message("Failed to get Git status", &error))
    }
}

struct RemoteStatusReader(RemoteGitRunner);

#[async_trait::async_trait]
impl GitStatusReader for RemoteStatusReader {
    async fn read_status(&self) -> Result<GitStatus, String> {
        let output = self
            .0
            .run(&[
                "status".to_string(),
                "--porcelain=v1".to_string(),
                "--branch".to_string(),
                "-z".to_string(),
            ])
            .await
            .map_err(|error| error.to_string())?;
        if output.exit_code != 0 {
            return Err(remote_git_error_message(
                &self.0.target.repository_path,
                remote_git_diagnostic(&RemoteGitOutput {
                    stdout: output.stdout,
                    stderr: output.stderr,
                    exit_code: output.exit_code,
                }),
            ));
        }
        Ok(parse_remote_git_status(&output.stdout))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWatchStatusRequest {
    #[serde(default)]
    #[serde(alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default)]
    #[serde(alias = "repository_path")]
    pub repository_path: String,
    #[serde(default, alias = "repository_id")]
    pub repository_id: Option<String>,
    /// One id per client view; watching twice with the same id is one lease.
    pub watcher_id: String,
}

/// Leases live status for a repository: returns the status now and then
/// publishes `git://status-changed` whenever it changes (filesystem events for
/// a local repository, a backend poll for an SSH workspace).
pub async fn git_watch_status(
    service: &WorkspaceService,
    mut request: GitWatchStatusRequest,
) -> Result<GitStatusWatchSnapshot, String> {
    let watcher_id = request.watcher_id.trim().to_string();
    if watcher_id.is_empty() {
        return Err("watcherId is required".to_string());
    }
    resolve_git_request(
        service,
        &mut request.workspace_id,
        &mut request.repository_path,
        request.repository_id.as_deref(),
    )
    .await?;
    let workspace_id = request.workspace_id.clone().expect("resolved workspace");
    let (reader, local_root): (std::sync::Arc<dyn GitStatusReader>, _) =
        match resolve_remote_git_target(service, &workspace_id, &request.repository_path).await? {
            Some(target) => {
                let manager = ssh_manager().await?;
                (
                    std::sync::Arc::new(RemoteStatusReader(RemoteGitRunner { manager, target })),
                    None,
                )
            }
            None => (
                std::sync::Arc::new(LocalStatusReader(request.repository_path.clone())),
                Some(std::path::PathBuf::from(&request.repository_path)),
            ),
        };
    Ok(get_global_git_status_monitor()
        .watch(
            GitStatusWatchTarget {
                workspace_id,
                repository_path: request.repository_path,
                local_root,
            },
            &watcher_id,
            reader,
        )
        .await)
}

/// Ends a `git_watch_status` lease; the last lease stops watching the repository.
pub async fn git_unwatch_status(
    service: &WorkspaceService,
    mut request: GitWatchStatusRequest,
) -> Result<bool, String> {
    // A deleted or moved checkout must still release its lease. Unwatch
    // only removes the exact (workspace, path, watcher) key and performs no IO.
    if request.repository_id.is_none() || request.workspace_id.is_none() {
        resolve_git_request(
            service,
            &mut request.workspace_id,
            &mut request.repository_path,
            request.repository_id.as_deref(),
        )
        .await?;
    }
    Ok(get_global_git_status_monitor().unwatch(
        request.workspace_id.as_deref().expect("resolved workspace"),
        &request.repository_path,
        request.watcher_id.trim(),
    ))
}

// MARK: Git Repo History

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoHistory {
    pub url: String,
    pub last_used: String,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitRepoHistoryData {
    pub repos: Vec<GitRepoHistory>,
    pub saved_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveGitRepoHistoryRequest {
    pub repos: Vec<GitRepoHistory>,
}

pub async fn save_git_repo_history(
    service: &WorkspaceService,
    request: SaveGitRepoHistoryRequest,
) -> Result<(), String> {
    let workspace_service = service;
    let persistence = workspace_service.persistence();

    let data = GitRepoHistoryData {
        repos: request.repos,
        saved_at: chrono::Utc::now().to_rfc3339(),
    };

    persistence
        .save_json("git_repo_history", &data, StorageOptions::default())
        .await
        .map_err(|e| {
            error!("Failed to save git repo history: {}", e);
            format!("Failed to save git repo history: {}", e)
        })
}

pub async fn load_git_repo_history(
    service: &WorkspaceService,
) -> Result<Vec<GitRepoHistory>, String> {
    let workspace_service = service;
    let persistence = workspace_service.persistence();

    let data: Option<GitRepoHistoryData> = persistence
        .load_json("git_repo_history")
        .await
        .map_err(|e| {
            error!("Failed to load git repo history: {}", e);
            format!("Failed to load git repo history: {}", e)
        })?;

    match data {
        Some(data) => Ok(data.repos),
        None => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_push_request_keeps_the_plain_push() {
        let request: GitPushRequest = serde_json::from_value(serde_json::json!({
            "workspaceId": "ws",
            "repositoryPath": "/repo",
            "params": {"remote": null, "branch": null, "force": false, "set_upstream": false}
        }))
        .unwrap();
        assert!(!request.publish_if_no_upstream);
        let request: GitPushRequest = serde_json::from_value(serde_json::json!({
            "workspaceId": "ws",
            "params": {},
            "publishIfNoUpstream": true
        }))
        .unwrap();
        assert!(request.publish_if_no_upstream);
    }

    #[test]
    fn compound_git_requests_read_their_wire_shapes() {
        let discard: GitDiscardFilesRequest = serde_json::from_value(serde_json::json!({
            "workspaceId": "ws",
            "files": ["a.txt"]
        }))
        .unwrap();
        assert!(
            !discard.include_untracked,
            "deleting untracked files is opt-in"
        );
        let switch: GitCommitAndCheckoutRequest = serde_json::from_value(serde_json::json!({
            "workspaceId": "ws",
            "repositoryPath": "/repo",
            "message": "wip",
            "files": ["a.txt"],
            "targetBranch": "feat/x",
            "startPoint": "origin/feat/x"
        }))
        .unwrap();
        assert_eq!(switch.params.target_branch, "feat/x");
        assert_eq!(switch.params.start_point.as_deref(), Some("origin/feat/x"));
        let watch: GitWatchStatusRequest = serde_json::from_value(serde_json::json!({
            "workspaceId": "ws",
            "watcherId": "git-scene-1"
        }))
        .unwrap();
        assert_eq!(watch.repository_path, "");
    }

    #[test]
    fn a_remote_status_carries_the_same_fingerprint_as_a_local_read() {
        // SSH workspaces parse porcelain here instead of reading through the
        // service; the status must still reach clients with its fingerprint,
        // equal to what a local read of the same state would carry.
        let output = "## main...origin/main [ahead 2]\0M  staged.rs\0 M dirty.rs\0?? new.txt\0";
        let parsed = parse_remote_git_status(output);
        let value = serde_json::to_value(&parsed).unwrap();
        let fingerprint = value["fingerprint"].as_str().unwrap();
        assert_eq!(fingerprint, parsed.fingerprint());
        let local = GitStatus {
            staged: vec![GitFileStatus {
                path: "staged.rs".into(),
                status: "M".into(),
                index_status: Some("M".into()),
                workdir_status: None,
            }],
            unstaged: vec![GitFileStatus {
                path: "dirty.rs".into(),
                status: "M".into(),
                index_status: None,
                workdir_status: Some("M".into()),
            }],
            untracked: vec!["new.txt".into()],
            conflicts: Vec::new(),
            current_branch: "main".into(),
            ahead: 2,
            behind: 0,
        };
        assert_eq!(fingerprint, local.fingerprint());
        let changed = parse_remote_git_status("## main...origin/main [ahead 2]\0M  staged.rs\0");
        assert_ne!(changed.fingerprint(), fingerprint);
    }

    fn remote_output(stdout: &str, stderr: &str, exit_code: i32) -> RemoteGitOutput {
        RemoteGitOutput {
            stdout: stdout.to_string(),
            stderr: stderr.to_string(),
            exit_code,
        }
    }

    #[cfg(unix)]
    #[test]
    fn remote_commit_history_distinguishes_unborn_and_broken_head() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().to_str().unwrap();
        let run = |command: String| {
            let output = openbitfun_services_core::process_manager::create_command("sh")
                .args(["-c", &command])
                .output()
                .unwrap();
            remote_output(
                &String::from_utf8_lossy(&output.stdout),
                &String::from_utf8_lossy(&output.stderr),
                output.status.code().unwrap(),
            )
        };
        let init = run(build_remote_git_command_shared(
            path,
            ["init", "-b", "topic/new"],
        ));
        assert_eq!(init.exit_code, 0, "{}", init.stderr);

        let history = || {
            let output = run(build_remote_git_command(
                path,
                &git_log_args(&GitLogParams::default()),
            ));
            remote_commit_history(path, &output)
        };
        assert!(history().unwrap().is_empty());

        std::fs::write(
            directory.path().join(".git/HEAD"),
            format!("{}\n", "1".repeat(40)),
        )
        .unwrap();
        assert!(history().is_err());
    }

    #[test]
    fn a_remote_repository_git_refuses_on_ownership_is_still_a_repository() {
        // Answering `false` here is what sent shared SSH hosts and containers
        // running under a different uid to the "initialize a repository" page.
        let output = remote_output(
            "",
            "fatal: detected dubious ownership in repository at '/srv/shared/repo'",
            128,
        );

        assert!(remote_probe_found_repository(&output));
    }

    #[test]
    fn a_remote_path_without_a_repository_is_reported_as_none() {
        let output = remote_output(
            "",
            "fatal: not a git repository (or any parent up to /)",
            128,
        );

        assert!(!remote_probe_found_repository(&output));
    }

    #[test]
    fn a_remote_worktree_answers_the_probe() {
        assert!(remote_probe_found_repository(&remote_output(
            "true\n", "", 0
        )));
        assert!(!remote_probe_found_repository(&remote_output(
            "false\n", "", 0
        )));
    }

    #[test]
    fn a_merged_stream_still_carries_the_ownership_rejection() {
        // Some SSH wrappers fold stderr into stdout; the diagnostic must be
        // read from whichever stream carried it.
        let output = remote_output(
            "fatal: detected dubious ownership in repository at '/srv/shared/repo'",
            "",
            128,
        );

        assert!(remote_probe_found_repository(&output));
    }

    #[test]
    fn a_remote_mutation_refused_on_ownership_carries_the_stable_code() {
        // Commit, push, checkout and the rest went through a path that reported
        // the raw diagnostic, so the frontend could not tell this failure from
        // any other and the user saw Git's prose with no way out — while the
        // same rejection on a read offered one.
        let output = remote_output(
            "",
            "fatal: detected dubious ownership in repository at '/srv/shared/repo'",
            128,
        );

        assert_eq!(
            remote_operation_error("/srv/shared/other", &output).as_deref(),
            Some("git_repository_untrusted: /srv/shared/repo")
        );
    }

    #[test]
    fn an_ordinary_remote_mutation_failure_is_reported_as_is() {
        let output = remote_output("", "error: failed to push some refs", 1);

        assert_eq!(
            remote_operation_error("/srv/shared/repo", &output).as_deref(),
            Some("error: failed to push some refs")
        );
        assert_eq!(
            remote_operation_error("/srv/shared/repo", &remote_output("ok\n", "", 0)),
            None
        );
    }
}
