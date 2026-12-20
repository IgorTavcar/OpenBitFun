//! OBP adapter for review platform requests.
use crate::{api::app_state::AppState, host::State};
use openbitfun_core::service::review_platform::{
    operations::{self, *},
    ReviewPlatformCiLog, ReviewPlatformIssueEvidence, ReviewPlatformPullRequestDetail,
    ReviewPlatformPullRequestDetailPage, ReviewPlatformPullRequestReviewTarget,
    ReviewPlatformWorkspaceSnapshot,
};
pub(super) use operations::review_platform_ui_error;

// @backend-command
pub async fn review_platform_get_workspace_snapshot(
    _state: State<'_, AppState>,
    request: ReviewPlatformWorkspaceSnapshotRequest,
) -> Result<ReviewPlatformWorkspaceSnapshot, String> {
    operations::review_platform_get_workspace_snapshot(request).await
}

// @backend-command
pub async fn review_platform_get_workspace_context(
    _state: State<'_, AppState>,
    request: ReviewPlatformWorkspaceContextRequest,
) -> Result<ReviewPlatformWorkspaceSnapshot, String> {
    operations::review_platform_get_workspace_context(request).await
}

// @backend-command
pub async fn review_platform_get_pull_request_detail(
    _state: State<'_, AppState>,
    request: ReviewPlatformPullRequestDetailRequest,
) -> Result<ReviewPlatformPullRequestDetail, String> {
    operations::review_platform_get_pull_request_detail(request).await
}

// @backend-command
pub async fn review_platform_get_pull_request_review_target(
    _state: State<'_, AppState>,
    request: ReviewPlatformPullRequestDetailRequest,
) -> Result<ReviewPlatformPullRequestReviewTarget, String> {
    operations::review_platform_get_pull_request_review_target(request).await
}

// @backend-command
pub async fn review_platform_get_issue(
    _state: State<'_, AppState>,
    request: ReviewPlatformIssueRequest,
) -> Result<ReviewPlatformIssueEvidence, String> {
    operations::review_platform_get_issue(request).await
}

// @backend-command
pub async fn review_platform_get_pull_request_review_target_by_identity(
    _state: State<'_, AppState>,
    request: ReviewPlatformPullRequestIdentityRequest,
) -> Result<ReviewPlatformPullRequestReviewTarget, String> {
    operations::review_platform_get_pull_request_review_target_by_identity(request).await
}

// @backend-command
pub async fn review_platform_get_pull_request_detail_page(
    _state: State<'_, AppState>,
    request: ReviewPlatformPullRequestDetailPageRequest,
) -> Result<ReviewPlatformPullRequestDetailPage, String> {
    operations::review_platform_get_pull_request_detail_page(request).await
}

// @backend-command
pub async fn review_platform_get_pull_request_ci_log(
    _state: State<'_, AppState>,
    request: ReviewPlatformPullRequestCiLogRequest,
) -> Result<ReviewPlatformCiLog, String> {
    operations::review_platform_get_pull_request_ci_log(request).await
}

// @backend-command
pub async fn review_platform_update_auth_token(
    _state: State<'_, AppState>,
    request: ReviewPlatformUpdateAuthTokenRequest,
) -> Result<(), String> {
    operations::review_platform_update_auth_token(request).await
}

// @backend-command
pub async fn review_platform_clear_auth_token(
    _state: State<'_, AppState>,
    request: ReviewPlatformClearAuthTokenRequest,
) -> Result<(), String> {
    operations::review_platform_clear_auth_token(request).await
}
