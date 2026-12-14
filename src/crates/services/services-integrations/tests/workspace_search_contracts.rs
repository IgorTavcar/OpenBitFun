#![cfg(feature = "workspace-search")]

use std::path::Path;
use std::time::{Duration, Instant};

use openbitfun_services_integrations::workspace_search::{
    ContentSearchOutputMode, ContentSearchRequest, WorkspaceSearchService,
};

#[tokio::test]
async fn indexed_search_requires_a_local_worktree_with_a_commit() {
    use openbitfun_services_integrations::workspace_search::workspace_search_supports_local_root;

    let directory = tempfile::tempdir().expect("temporary directory");
    let root = directory.path();
    std::fs::write(root.join("example.txt"), "Cas fixture\n").unwrap();
    assert!(!workspace_search_supports_local_root(root).await);

    git(root, &["init", "--quiet"]);
    assert!(!workspace_search_supports_local_root(root).await);

    git(root, &["add", "."]);
    git(
        root,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "fixture",
        ],
    );
    assert!(workspace_search_supports_local_root(root).await);

    let subdirectory = root.join("nested");
    std::fs::create_dir(&subdirectory).unwrap();
    assert!(workspace_search_supports_local_root(&subdirectory).await);

    let linked = root.join("linked");
    git(
        root,
        &["worktree", "add", "--detach", linked.to_str().unwrap()],
    );
    assert!(workspace_search_supports_local_root(&linked).await);

    let bare = root.join("bare.git");
    git(root, &["clone", "--bare", ".", bare.to_str().unwrap()]);
    assert!(!workspace_search_supports_local_root(&bare).await);
}

#[tokio::test]
async fn non_indexable_folders_can_search_contents_without_a_daemon() {
    use openbitfun_services_core::filesystem::{FileSearchOptions, FileSystemService};
    use openbitfun_services_integrations::workspace_search::workspace_search_supports_local_root;

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    std::fs::write(root.join("example.txt"), "Cas fixture\n").unwrap();
    let filesystem = FileSystemService::default();
    let indexed_search = WorkspaceSearchService::new();
    for initialized in [false, true] {
        if initialized {
            git(root, &["init", "--quiet"]);
        }
        assert!(!workspace_search_supports_local_root(root).await);
        assert!(indexed_search.get_index_status(root).await.is_err());
        let result = filesystem
            .search_file_contents_with_progress(
                root.to_str().unwrap(),
                "Cas",
                FileSearchOptions {
                    include_content: true,
                    include_directories: false,
                    max_results: Some(100),
                    ..Default::default()
                },
                None,
                None,
            )
            .await
            .expect("ordinary folders and unborn repositories remain searchable");
        assert_eq!(result.results.len(), 1);
        assert_eq!(result.results[0].line_number, Some(1));
        assert_eq!(
            result.results[0].matched_content.as_deref(),
            Some("Cas fixture")
        );
    }
}

#[test]
fn service_constructs_without_core_runtime_dependencies() {
    let _service = WorkspaceSearchService::new();
}

#[tokio::test]
async fn embedded_search_builds_indexes_and_hydrates_line_previews() {
    let repo = tempfile::tempdir().expect("temp repo should be created");
    let repo_root = repo.path().canonicalize().expect("repo root canonicalizes");
    git(&repo_root, &["init"]);
    git(&repo_root, &["config", "user.email", "test@example.com"]);
    git(&repo_root, &["config", "user.name", "test"]);
    std::fs::create_dir_all(repo_root.join(".openbitfun")).unwrap();
    let host_ignore = "/*\n!/agents/\n!/skills/\n";
    std::fs::write(repo_root.join(".openbitfun/.gitignore"), host_ignore).unwrap();
    std::fs::write(
        repo_root.join("needle.rs"),
        "fn main() {}\nlet answer = compute_needle_value(41 + 1);\n",
    )
    .expect("fixture file should be written");
    std::fs::write(repo_root.join(".gitignore"), "*.log\n").unwrap();
    git(&repo_root, &["add", "."]);
    git(
        &repo_root,
        &["-c", "commit.gpgsign=false", "commit", "-m", "fixture"],
    );

    let service = WorkspaceSearchService::new();
    let handle = service
        .build_index(&repo_root)
        .await
        .expect("index build should start");
    println!("index task: {:?}", handle.task.state);

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let status = service
            .get_index_status(&repo_root)
            .await
            .expect("index status should be readable");
        if status.active_task.is_none() {
            assert!(
                status.repo_status.snapshot_key.is_some(),
                "the index build must succeed: {status:?}"
            );
            break;
        }
        assert!(Instant::now() < deadline, "index build did not finish");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    service.stop().await;
    let reopened = service
        .get_index_status(&repo_root)
        .await
        .expect("workspace search should reopen after stopping");
    assert!(
        reopened.repo_status.snapshot_key.is_some(),
        "the existing index should be reused"
    );

    let result = service
        .search_content(ContentSearchRequest {
            repo_root: repo_root.clone(),
            search_path: None,
            pattern: "compute_needle_value".to_string(),
            output_mode: ContentSearchOutputMode::Content,
            case_sensitive: false,
            use_regex: false,
            whole_word: false,
            multiline: false,
            max_results: None,
            globs: Vec::new(),
            file_types: Vec::new(),
            exclude_file_types: Vec::new(),
        })
        .await
        .expect("content search should succeed");

    println!(
        "backend={:?} results={:?}",
        result.backend, result.outcome.results
    );
    let matched = result
        .outcome
        .results
        .first()
        .expect("content search should return the fixture match");
    assert_eq!(matched.line_number, Some(2));
    assert_eq!(
        matched.matched_content.as_deref(),
        Some("let answer = compute_needle_value(41 + 1);")
    );
    assert_eq!(
        matched.preview_inside.as_deref(),
        Some("compute_needle_value")
    );
    assert_eq!(matched.preview_before.as_deref(), Some("let answer = "));
    assert_eq!(matched.preview_after.as_deref(), Some("(41 + 1);"));

    git(
        &repo_root,
        &["diff", "--exit-code", "HEAD", "--", ".gitignore"],
    );
    assert_eq!(
        std::fs::read(repo_root.join(".openbitfun/.gitignore")).unwrap(),
        host_ignore.as_bytes()
    );
    let usage = service
        .index_usage(&repo_root, vec![repo_root.clone(), repo_root.clone()])
        .await
        .expect("measure the built index");
    assert!(usage.workspace_bytes > 0);
    assert_eq!(usage.total_bytes, usage.workspace_bytes);
    assert_eq!(usage.budget_bytes, 2 << 30);
    service
        .remove_workspace_index(&repo_root)
        .await
        .expect("clear the idle index");
    assert!(repo_root.join("needle.rs").is_file());
    assert_eq!(
        service
            .index_usage(&repo_root, vec![])
            .await
            .unwrap()
            .total_bytes,
        0
    );
    let cleared = service.get_index_status(&repo_root).await.unwrap();
    assert!(cleared.repo_status.snapshot_key.is_none());
    assert!(!cleared.auto_index_queued);
    service.shutdown().await;
    assert!(service.get_index_status(&repo_root).await.is_err());
}

#[cfg(test)]
fn git(repo_root: &Path, args: &[&str]) {
    let output = openbitfun_services_core::process_manager::create_command("git")
        .current_dir(repo_root)
        .args(args)
        .output()
        .expect("git should be available");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
