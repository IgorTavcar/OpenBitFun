//! Git OBP adapter. Repository routing and operations are shared with the CLI.
use crate::api::app_state::AppState;
use crate::host::State;
use crate::startup_trace::DesktopStartupTrace;
use openbitfun_core::service::git::{
    operations::{self, *},
    status_watch::GitStatusWatchSnapshot,
    GitBranch, GitChangedFile, GitCommit, GitOperationResult, GitRepository, GitStatus,
    GitTrustOutcome, GitTrustReport,
};
use std::time::Instant;

// @backend-command
pub async fn git_get_repository_trust(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitTrustReport, String> {
    operations::git_get_repository_trust(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_trust_repository(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitTrustOutcome, String> {
    operations::git_trust_repository(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_list_workspace_repositories(
    state: State<'_, AppState>,
    request: GitWorkspaceRepositoriesRequest,
) -> Result<GitWorkspaceRepositories, String> {
    operations::git_list_workspace_repositories(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_is_repository(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: GitRepositoryRequest,
) -> Result<bool, String> {
    let started = Instant::now();
    let result = operations::git_is_repository(&state.workspace_service, request).await;
    startup_trace.record_command_elapsed("git_is_repository", None, started);
    result
}

// @backend-command
pub async fn git_get_repository(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitRepository, String> {
    operations::git_get_repository(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_repository_basic(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: GitRepositoryRequest,
) -> Result<GitRepository, String> {
    let started = Instant::now();
    let result = operations::git_get_repository_basic(&state.workspace_service, request).await;
    startup_trace.record_command_elapsed("git_get_repository_basic", None, started);
    result
}

// @backend-command
pub async fn git_resolve_revision(
    state: State<'_, AppState>,
    request: GitResolveRevisionRequest,
) -> Result<String, String> {
    operations::git_resolve_revision(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_tracked_change_count(
    state: State<'_, AppState>,
    request: GitTrackedChangeCountRequest,
) -> Result<Option<usize>, String> {
    operations::git_get_tracked_change_count(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_status(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitStatus, String> {
    operations::git_get_status(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_branches(
    state: State<'_, AppState>,
    request: GitWorkspaceBranchesRequest,
) -> Result<Vec<GitBranch>, String> {
    operations::git_get_branches(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_enhanced_branches(
    state: State<'_, AppState>,
    request: GitWorkspaceBranchesRequest,
) -> Result<Vec<GitBranch>, String> {
    operations::git_get_enhanced_branches(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_commits(
    state: State<'_, AppState>,
    request: GitCommitsRequest,
) -> Result<Vec<GitCommit>, String> {
    operations::git_get_commits(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_add_files(
    state: State<'_, AppState>,
    request: GitAddFilesRequest,
) -> Result<GitOperationResult, String> {
    operations::git_add_files(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_commit(
    state: State<'_, AppState>,
    request: GitCommitRequest,
) -> Result<GitOperationResult, String> {
    operations::git_commit(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_push(
    state: State<'_, AppState>,
    request: GitPushRequest,
) -> Result<GitOperationResult, String> {
    operations::git_push(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_pull(
    state: State<'_, AppState>,
    request: GitPullRequest,
) -> Result<GitOperationResult, String> {
    operations::git_pull(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_checkout_branch(
    state: State<'_, AppState>,
    request: GitCheckoutBranchRequest,
) -> Result<GitOperationResult, String> {
    operations::git_checkout_branch(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_create_branch(
    state: State<'_, AppState>,
    request: GitCreateBranchRequest,
) -> Result<GitOperationResult, String> {
    operations::git_create_branch(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_delete_branch(
    state: State<'_, AppState>,
    request: GitDeleteBranchRequest,
) -> Result<GitOperationResult, String> {
    operations::git_delete_branch(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_diff(
    state: State<'_, AppState>,
    request: GitDiffRequest,
) -> Result<String, String> {
    operations::git_get_diff(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_changed_files(
    state: State<'_, AppState>,
    request: GitChangedFilesRequest,
) -> Result<Vec<GitChangedFile>, String> {
    operations::git_get_changed_files(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_reset_files(
    state: State<'_, AppState>,
    request: GitResetFilesRequest,
) -> Result<GitOperationResult, String> {
    operations::git_reset_files(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_file_content(
    state: State<'_, AppState>,
    request: GitGetFileContentRequest,
) -> Result<String, String> {
    operations::git_get_file_content(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_reset_to_commit(
    state: State<'_, AppState>,
    request: GitResetToCommitRequest,
) -> Result<GitOperationResult, String> {
    operations::git_reset_to_commit(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_get_graph(
    state: State<'_, AppState>,
    repository_path: Option<String>,
    workspace_id: Option<String>,
    repository_id: Option<String>,
    max_count: Option<usize>,
    branch_name: Option<String>,
) -> Result<openbitfun_core::service::git::GitGraph, String> {
    operations::git_get_graph(
        &state.workspace_service,
        repository_path,
        workspace_id,
        repository_id,
        max_count,
        branch_name,
    )
    .await
}

// @backend-command
pub async fn git_cherry_pick(
    state: State<'_, AppState>,
    request: GitCherryPickRequest,
) -> Result<GitOperationResult, String> {
    operations::git_cherry_pick(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_cherry_pick_abort(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitOperationResult, String> {
    operations::git_cherry_pick_abort(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_cherry_pick_continue(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<GitOperationResult, String> {
    operations::git_cherry_pick_continue(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_list_worktrees(
    state: State<'_, AppState>,
    request: GitRepositoryRequest,
) -> Result<Vec<openbitfun_core::service::git::GitWorktreeInfo>, String> {
    operations::git_list_worktrees(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_add_worktree(
    state: State<'_, AppState>,
    request: GitAddWorktreeRequest,
) -> Result<openbitfun_core::service::git::GitWorktreeInfo, String> {
    operations::git_add_worktree(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_remove_worktree(
    state: State<'_, AppState>,
    request: GitRemoveWorktreeRequest,
) -> Result<GitOperationResult, String> {
    operations::git_remove_worktree(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_discard_files(
    state: State<'_, AppState>,
    request: GitDiscardFilesRequest,
) -> Result<GitOperationResult, String> {
    operations::git_discard_files(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_commit_and_checkout(
    state: State<'_, AppState>,
    request: GitCommitAndCheckoutRequest,
) -> Result<GitOperationResult, String> {
    operations::git_commit_and_checkout(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_watch_status(
    state: State<'_, AppState>,
    request: GitWatchStatusRequest,
) -> Result<GitStatusWatchSnapshot, String> {
    operations::git_watch_status(&state.workspace_service, request).await
}

// @backend-command
pub async fn git_unwatch_status(request: GitWatchStatusRequest) -> Result<bool, String> {
    let service = openbitfun_core::service::workspace::get_global_workspace_service()
        .ok_or("Workspace service is unavailable")?;
    operations::git_unwatch_status(&service, request).await
}

// @backend-command
pub async fn save_git_repo_history(
    state: State<'_, AppState>,
    request: SaveGitRepoHistoryRequest,
) -> Result<(), String> {
    operations::save_git_repo_history(&state.workspace_service, request).await
}

// @backend-command
pub async fn load_git_repo_history(
    state: State<'_, AppState>,
) -> Result<Vec<GitRepoHistory>, String> {
    operations::load_git_repo_history(&state.workspace_service).await
}
