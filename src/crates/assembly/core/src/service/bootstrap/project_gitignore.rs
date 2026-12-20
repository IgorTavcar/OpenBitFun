use openbitfun_core_types::product_identity::hidden_data_directory;
use openbitfun_services_core::json_store::JsonFileStore;
use std::io::{self, ErrorKind};
use std::path::Path;
use tokio::fs;

async fn in_git_worktree(root: &Path) -> io::Result<bool> {
    // A linked worktree or submodule has a .git file instead of a directory.
    for directory in root.ancestors() {
        if fs::try_exists(directory.join(".git")).await? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn ensure_project_gitignore(workspace_root: &Path) -> io::Result<bool> {
    if !in_git_worktree(workspace_root).await? {
        return Ok(false);
    }
    let directory = workspace_root.join(hidden_data_directory());
    match fs::create_dir(&directory).await {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(&directory).await?.is_dir() {
                return Err(io::Error::other(format!(
                    "Expected a project directory at {}",
                    directory.display()
                )));
            }
        }
        Err(e) => return Err(e),
    }
    let path = directory.join(".gitignore");
    if fs::try_exists(&path).await? {
        return Ok(false);
    }

    match JsonFileStore
        .write_text_atomic_create_new(&path, "/*\n!/agents/\n!/skills/\n")
        .await
    {
        Ok(()) => Ok(true),
        Err(e) if e.is_already_exists() => Ok(false),
        Err(e) => Err(io::Error::other(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = crate::util::create_test_command("git")
            .current_dir(repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    #[tokio::test]
    async fn project_gitignore_is_created_once_without_a_root_ignore_file() {
        let repo = tempfile::tempdir().unwrap();
        git(repo.path(), &["init", "--quiet"]);
        let (first, second) = tokio::join!(
            ensure_project_gitignore(repo.path()),
            ensure_project_gitignore(repo.path())
        );
        assert_ne!(first.unwrap(), second.unwrap());
        assert!(!repo.path().join(".gitignore").exists());
        assert_eq!(
            fs::read(repo.path().join(hidden_data_directory()).join(".gitignore")).unwrap(),
            b"/*\n!/agents/\n!/skills/\n"
        );
        let dir = repo.path().join(hidden_data_directory());
        for name in ["agents/team", "skills/build", "tmp"] {
            fs::create_dir_all(dir.join(name)).unwrap();
            fs::write(dir.join(name).join("example.md"), "test").unwrap();
        }
        let visible = git(
            repo.path(),
            &["ls-files", "--others", "--exclude-per-directory=.gitignore"],
        );
        assert_eq!(
            visible.lines().collect::<Vec<_>>(),
            [
                format!("{}/agents/team/example.md", hidden_data_directory()),
                format!("{}/skills/build/example.md", hidden_data_directory()),
            ]
        );
    }

    #[tokio::test]
    async fn project_gitignore_preserves_existing_files_and_legacy_root_rules() {
        let repo = tempfile::tempdir().unwrap();
        fs::write(repo.path().join(".git"), "gitdir: ../metadata").unwrap();
        let root_ignore = repo.path().join(".gitignore");
        let legacy = b".openbitfun/\r\ntarget/";
        fs::write(&root_ignore, legacy).unwrap();
        let directory = repo.path().join(hidden_data_directory());
        fs::create_dir_all(directory.join("agents")).unwrap();
        assert!(ensure_project_gitignore(repo.path()).await.unwrap());
        let path = directory.join(".gitignore");
        for content in [b"".as_slice(), b"custom/\r\n"] {
            fs::write(&path, content).unwrap();
            assert!(!ensure_project_gitignore(repo.path()).await.unwrap());
            assert_eq!(fs::read(&path).unwrap(), content);
        }
        assert_eq!(fs::read(root_ignore).unwrap(), legacy);
    }

    #[tokio::test]
    async fn project_gitignore_skips_non_git_workspaces() {
        let workspace = tempfile::tempdir().unwrap();
        assert!(!ensure_project_gitignore(workspace.path()).await.unwrap());
        assert!(!workspace.path().join(hidden_data_directory()).exists());
    }
}
