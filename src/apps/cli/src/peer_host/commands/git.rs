//! Project the same workspace-scoped Git operations on CLI peers.
use crate::peer_host::args::{optional_string, request_value};
use openbitfun_core::service::{git::operations, workspace::WorkspaceService};
use serde::Deserialize;
use serde_json::Value;

pub(super) async fn dispatch(
    command: &str,
    args: &Value,
    workspaces: &WorkspaceService,
) -> Result<Value, String> {
    let request = request_value(args);
    macro_rules! run {
        ($op:ident) => {{
            let input = Deserialize::deserialize(request)
                .map_err(|e| format!("Invalid {command} request: {e}"))?;
            serde_json::to_value(operations::$op(workspaces, input).await?)
        }};
    }
    match command {
        "git_get_repository_trust" => run!(git_get_repository_trust),
        "git_list_workspace_repositories" => run!(git_list_workspace_repositories),
        "git_is_repository" => run!(git_is_repository),
        "git_get_repository" => run!(git_get_repository),
        "git_get_repository_basic" => run!(git_get_repository_basic),
        "git_resolve_revision" => run!(git_resolve_revision),
        "git_get_tracked_change_count" => run!(git_get_tracked_change_count),
        "git_get_status" => run!(git_get_status),
        "git_get_branches" => run!(git_get_branches),
        "git_get_enhanced_branches" => run!(git_get_enhanced_branches),
        "git_get_commits" => run!(git_get_commits),
        "git_add_files" => run!(git_add_files),
        "git_commit" => run!(git_commit),
        "git_push" => run!(git_push),
        "git_pull" => run!(git_pull),
        "git_checkout_branch" => run!(git_checkout_branch),
        "git_create_branch" => run!(git_create_branch),
        "git_delete_branch" => run!(git_delete_branch),
        "git_get_diff" => run!(git_get_diff),
        "git_get_changed_files" => run!(git_get_changed_files),
        "git_reset_files" => run!(git_reset_files),
        "git_get_file_content" => run!(git_get_file_content),
        "git_reset_to_commit" => run!(git_reset_to_commit),
        "git_cherry_pick" => run!(git_cherry_pick),
        "git_cherry_pick_abort" => run!(git_cherry_pick_abort),
        "git_cherry_pick_continue" => run!(git_cherry_pick_continue),
        "git_list_worktrees" => run!(git_list_worktrees),
        "git_add_worktree" => run!(git_add_worktree),
        "git_remove_worktree" => run!(git_remove_worktree),
        "git_discard_files" => run!(git_discard_files),
        "git_commit_and_checkout" => run!(git_commit_and_checkout),
        "git_watch_status" => run!(git_watch_status),
        "git_unwatch_status" => run!(git_unwatch_status),
        "save_git_repo_history" => run!(save_git_repo_history),
        "load_git_repo_history" => {
            serde_json::to_value(operations::load_git_repo_history(workspaces).await?)
        }
        "git_get_graph" => {
            let max_count = request
                .get("maxCount")
                .or_else(|| request.get("max_count"))
                .map(Option::<usize>::deserialize)
                .transpose()
                .map_err(|error| error.to_string())?
                .flatten();
            serde_json::to_value(
                operations::git_get_graph(
                    workspaces,
                    optional_string(request, "repositoryPath"),
                    optional_string(request, "workspaceId"),
                    optional_string(request, "repositoryId"),
                    max_count,
                    optional_string(request, "branchName"),
                )
                .await?,
            )
        }
        _ => return Err(format!("Unknown Git command: {command}")),
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn sibling_repositories_keep_their_own_status_and_reject_escape() {
        let home = tempfile::tempdir().unwrap();
        let service = WorkspaceService::new_isolated_for_tests(home.path().to_owned()).await;
        let root = tempfile::tempdir().unwrap();
        for name in ["a", "b"] {
            let dir = root.path().join(name);
            std::fs::create_dir_all(&dir).unwrap();
            git(&dir, &["init", "-b", "main"]);
            std::fs::write(dir.join("same.txt"), name).unwrap();
        }
        let ws = service
            .track_dispatch_workspace(root.path().to_owned())
            .await
            .unwrap();
        let request = |id: &str| {
            json!({"request":{"workspaceId":ws.id,"repositoryId":id,
            "repositoryPath":"/wrong", "params":{"files":["same.txt"],"all":false}}})
        };
        let catalog = dispatch(
            "git_list_workspace_repositories",
            &json!({"request":{"workspaceId":ws.id}}),
            &service,
        )
        .await
        .unwrap();
        assert_eq!(catalog["repositories"].as_array().unwrap().len(), 2);
        assert!(catalog["selectedId"].is_null());
        dispatch("git_add_files", &request("a"), &service)
            .await
            .unwrap();
        let a = dispatch("git_get_status", &request("a"), &service)
            .await
            .unwrap();
        let b = dispatch("git_get_status", &request("b"), &service)
            .await
            .unwrap();
        assert_eq!(a["staged"][0]["path"], "same.txt");
        assert_eq!(b["untracked"][0], "same.txt");
        assert!(dispatch("git_add_files", &request("../a"), &service)
            .await
            .is_err());
    }

    async fn read_at_path(command: &str, path: &str, request: &Value) -> Result<Value, String> {
        let home = tempfile::tempdir().unwrap();
        let service = WorkspaceService::new_isolated_for_tests(home.path().to_owned()).await;
        let workspace = service.track_dispatch_workspace(path.into()).await.unwrap();
        let mut request = request.clone();
        request["workspaceId"] = json!(workspace.id);
        dispatch(command, &request, &service).await
    }

    use openbitfun_services_core::process_manager::create_command;
    use std::path::Path;

    fn git(path: &Path, args: &[&str]) -> String {
        let output = create_command("git")
            .current_dir(path)
            .args(["-c", "core.hooksPath=", "-c", "commit.gpgSign=false"])
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", path.join("fixture-global-config"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_string()
    }

    fn fixture() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-b", "main"]);
        git(dir.path(), &["config", "user.name", "Fixture"]);
        git(
            dir.path(),
            &["config", "user.email", "fixture@example.invalid"],
        );
        std::fs::write(dir.path().join("tracked.txt"), "before\n").unwrap();
        git(dir.path(), &["add", "tracked.txt"]);
        git(dir.path(), &["commit", "-m", "initial fixture"]);
        dir
    }

    #[tokio::test]
    async fn git_diff_of_an_untracked_file_is_drawn_as_additions() {
        let dir = fixture();
        std::fs::write(dir.path().join("fresh.txt"), "new line\n").unwrap();
        let path = dir.path().to_str().unwrap();
        let diff = read_at_path(
            "git_get_diff",
            path,
            &json!({"params": {"files": ["fresh.txt"]}}),
        )
        .await
        .unwrap();
        assert!(diff.as_str().unwrap().contains("+new line"));
        // A legacy request without `files` keeps the plain tracked diff.
        let all = read_at_path("git_get_diff", path, &json!({"params": {}}))
            .await
            .unwrap();
        assert_eq!(all.as_str().unwrap(), "");
    }

    #[tokio::test]
    async fn git_panel_reads_keep_owner_wire_shapes_and_do_not_mutate_repository() {
        let dir = fixture();
        let path = dir.path().to_str().unwrap();
        let head = git(dir.path(), &["rev-parse", "HEAD"]);
        std::fs::write(dir.path().join("tracked.txt"), "after\n").unwrap();
        std::fs::write(dir.path().join("untracked.txt"), "new\n").unwrap();
        let status_before = git(dir.path(), &["status", "--porcelain"]);
        let index_before = std::fs::read(dir.path().join(".git/index")).unwrap();
        for command in ["git_get_repository", "git_get_repository_basic"] {
            let result = read_at_path(command, path, &json!({})).await.unwrap();
            assert_eq!(result["current_branch"], "main");
            assert_eq!(result["is_bare"], false);
            assert!(result["remotes"].is_array());
        }
        let status = read_at_path("git_get_status", path, &json!({}))
            .await
            .unwrap();
        assert_eq!(status["unstaged"][0]["path"], "tracked.txt");
        assert_eq!(status["untracked"][0], "untracked.txt");
        // Same fingerprint as the desktop host: the shared status serializer adds it.
        assert_eq!(status["fingerprint"].as_str().map(str::len), Some(16));
        let count = read_at_path("git_get_tracked_change_count", path, &json!({}))
            .await
            .unwrap();
        assert_eq!(count, 1);
        for command in ["git_get_branches", "git_get_enhanced_branches"] {
            let branches = read_at_path(command, path, &json!({"includeRemote": false}))
                .await
                .unwrap();
            assert!(branches
                .as_array()
                .unwrap()
                .iter()
                .any(|b| b["name"] == "main" && b["current"] == true));
        }
        let commits = read_at_path(
            "git_get_commits",
            path,
            &json!({"params": {"max_count": 1}}),
        )
        .await
        .unwrap();
        assert_eq!(commits.as_array().unwrap().len(), 1);
        assert_eq!(commits[0]["hash"], head);
        let diff = read_at_path(
            "git_get_diff",
            path,
            &json!({"params": {"files": ["tracked.txt"], "reviewSafe": true}}),
        )
        .await
        .unwrap();
        assert!(diff.as_str().unwrap().contains("+after"));
        let files = read_at_path(
            "git_get_changed_files",
            path,
            &json!({"params": {"reviewSafe": true}}),
        )
        .await
        .unwrap();
        assert_eq!(files[0]["path"], "tracked.txt");
        assert_eq!(files[0]["status"], "modified");
        let revision = read_at_path("git_resolve_revision", path, &json!({"revision": "HEAD"}))
            .await
            .unwrap();
        assert_eq!(revision, head);
        assert_eq!(git(dir.path(), &["status", "--porcelain"]), status_before);
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), head);
        assert_eq!(
            std::fs::read(dir.path().join(".git/index")).unwrap(),
            index_before
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("tracked.txt")).unwrap(),
            "after\n"
        );
    }

    #[tokio::test]
    async fn workspace_identity_wins_and_unknown_scope_never_uses_local_path() {
        let sentinel = fixture();
        let path = sentinel.path().to_str().unwrap();
        let home = tempfile::tempdir().unwrap();
        let service = WorkspaceService::new_isolated_for_tests(home.path().to_owned()).await;
        let workspace = service.track_dispatch_workspace(path.into()).await.unwrap();
        assert_eq!(
            dispatch(
                "git_is_repository",
                &json!({"workspaceId": workspace.id, "repositoryPath": "wrong-path"}),
                &service
            )
            .await
            .unwrap(),
            true
        );
        assert!(dispatch(
            "git_is_repository",
            &json!({"workspaceId": "unknown", "repositoryPath": path}),
            &service
        )
        .await
        .is_err());
        assert_eq!(
            dispatch(
                "git_is_repository",
                &json!({"repository_path": path}),
                &service
            )
            .await
            .unwrap(),
            true
        );
    }

    #[tokio::test]
    async fn legacy_payloads_and_invalid_params_are_handled_without_fake_success() {
        let dir = fixture();
        let path = dir.path().to_str().unwrap();
        let legacy = json!({"repository_path": path, "include_remote": false, "futureField": true});
        let wrapped = json!({"request": legacy});
        let old = read_at_path("git_get_branches", path, request_value(&legacy))
            .await
            .unwrap();
        let new = read_at_path("git_get_branches", path, request_value(&wrapped))
            .await
            .unwrap();
        assert_eq!(old, new);
        for payload in [json!({}), json!({"params": null})] {
            assert!(!read_at_path("git_get_commits", path, &payload)
                .await
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty());
            assert!(read_at_path("git_get_diff", path, &payload).await.is_err());
        }
        assert!(
            read_at_path("git_get_branches", path, &json!({"includeRemote": "yes"}))
                .await
                .is_err()
        );
        assert!(read_at_path(
            "git_get_commits",
            path,
            &json!({"params": {"max_count": "bad"}})
        )
        .await
        .is_err());
        assert!(read_at_path(
            "git_resolve_revision",
            path,
            &json!({"revision": "missing-fixture-ref"})
        )
        .await
        .is_err());
        assert!(read_at_path("git_push", path, &json!({})).await.is_err());
    }
}
