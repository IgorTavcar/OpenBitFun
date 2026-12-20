//! Worktree roots inside a workspace. An id names a directory relative to
//! that workspace, never a Git common directory (linked checkouts share it).
use serde::Serialize;
use std::collections::VecDeque;
use std::path::Path;

pub const EXCLUDED: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "vendor",
    ".venv",
    ".cache",
    ".next",
    ".gradle",
];
pub const DEPTH: usize = 4;
pub const MAX_REPOSITORIES: usize = 64;
const DIRECTORY_BUDGET: usize = 4096;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryEntry {
    pub id: String,
    pub path: String,
    pub label: String,
    pub worktree: bool,
}

#[derive(Default, Debug, Clone)]
pub struct Discovery {
    pub repositories: Vec<RepositoryEntry>,
    pub incomplete: bool,
}

pub fn validate_id(id: &str) -> Result<(), String> {
    if id != "."
        && id.split('/').any(|part| {
            part.is_empty()
                || matches!(part, "." | "..")
                || part.eq_ignore_ascii_case(".git")
                || part.contains(['\\', ':'])
                || part.chars().any(char::is_control)
                || (cfg!(windows) && part.ends_with(['.', ' ']))
        })
    {
        return Err("Invalid workspace-relative repository id".into());
    }
    Ok(())
}

fn local_entry(root: &Path, id: &str) -> Result<RepositoryEntry, String> {
    validate_id(id)?;
    let mut path = root.to_owned();
    if id != "." {
        for part in id.split('/') {
            path.push(part);
            let metadata = path.symlink_metadata().map_err(|err| err.to_string())?;
            if !metadata.is_dir() || metadata.is_symlink() {
                return Err("Repository path must be a directory inside the workspace".into());
            }
        }
        let canonical = path.canonicalize().map_err(|e| e.to_string())?;
        let base = root.canonicalize().map_err(|e| e.to_string())?;
        if canonical == base || !canonical.starts_with(base) {
            return Err("Repository is outside the workspace".into());
        }
    }
    let marker = path.join(".git");
    if marker.is_symlink() || (id != "." && !marker.is_file() && !marker.is_dir()) {
        return Err("Missing Git working tree".into());
    }
    let worktree = match super::open_repository(&path) {
        Ok(repo) => repo.is_worktree(),
        Err(e) if e.untrusted_repository_path().is_some() => false,
        Err(e) => return Err(e.to_string()),
    };
    Ok(RepositoryEntry {
        label: if id == "." {
            path.file_name()
                .unwrap_or(path.as_os_str())
                .to_string_lossy()
                .into_owned()
        } else {
            id.to_owned()
        },
        path: path
            .to_str()
            .ok_or("Repository path is not UTF-8")?
            .to_owned(),
        id: id.to_owned(),
        worktree,
    })
}

/// Resolve anew for each operation. A cached directory can have disappeared
/// or been replaced by a link since the user selected the repository.
pub async fn resolve_local(
    root: std::path::PathBuf,
    id: String,
) -> Result<RepositoryEntry, String> {
    tokio::task::spawn_blocking(move || local_entry(&root, &id))
        .await
        .map_err(|e| e.to_string())?
}

pub fn scan(root: &Path) -> Result<Discovery, String> {
    let mut result = Discovery::default();
    let mut pending = VecDeque::from([(root.to_owned(), 0)]);
    let mut remaining = DIRECTORY_BUDGET;
    while let Some((dir, depth)) = pending.pop_front() {
        let marker = dir.join(".git");
        if depth == 0 || marker.exists() {
            let id = if depth == 0 {
                ".".to_owned()
            } else {
                let Ok(relative) = dir.strip_prefix(root) else {
                    continue;
                };
                let Some(text) = relative.to_str() else {
                    result.incomplete = true;
                    continue;
                };
                text.replace(std::path::MAIN_SEPARATOR, "/")
            };
            match local_entry(root, &id) {
                Ok(entry) => result.repositories.push(entry),
                Err(_) if marker.exists() => result.incomplete = true,
                Err(_) => {}
            }
            if result.repositories.len() >= MAX_REPOSITORIES {
                result.incomplete = true;
                break;
            }
        }
        if depth == DEPTH {
            continue;
        }
        let entries = match dir.read_dir() {
            Ok(entries) => entries,
            Err(err) if depth == 0 => return Err(err.to_string()),
            Err(_) => {
                result.incomplete = true;
                continue;
            }
        };
        for item in entries {
            let Ok(item) = item else {
                result.incomplete = true;
                continue;
            };
            if !item.file_type().is_ok_and(|kind| kind.is_dir())
                || EXCLUDED.contains(&item.file_name().to_str().unwrap_or(""))
            {
                continue;
            }
            if remaining == 0 {
                result.incomplete = true;
                break;
            }
            remaining -= 1;
            pending.push_back((item.path(), depth + 1));
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_siblings_nested_and_linked_checkouts_without_scanning_dependencies() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let repo = git2::Repository::init(root.join("one")).unwrap();
        let tree_id = repo.index().unwrap().write_tree().unwrap();
        let author = git2::Signature::now("Test", "test@example.org").unwrap();
        repo.commit(
            Some("HEAD"),
            &author,
            &author,
            "start",
            &repo.find_tree(tree_id).unwrap(),
            &[],
        )
        .unwrap();
        repo.worktree("linked", &root.join("linked"), None).unwrap();
        for path in ["two", "one/nested", "node_modules/ignored"] {
            git2::Repository::init(root.join(path)).unwrap();
        }
        let found = scan(root).unwrap();
        assert_eq!(found.repositories.len(), 4);
        assert!(found
            .repositories
            .iter()
            .any(|r| r.id == "linked" && r.worktree));
        assert!(found.repositories.iter().any(|r| r.id == "one/nested"));
        assert!(local_entry(root, "node_modules/ignored").is_ok());
        assert!(local_entry(root, "one/.git").is_err());
        git2::Repository::init(root).unwrap();
        assert_eq!(scan(root).unwrap().repositories[0].id, ".");
    }

    #[test]
    fn refuses_parent_paths_absolute_paths_and_stale_ids() {
        let temp = tempfile::tempdir().unwrap();
        for id in [
            "",
            "../x",
            "/x",
            "a//b",
            "a/./b",
            "C:/repo",
            "x\\..\\repo",
            ".GIT/objects",
        ] {
            assert!(validate_id(id).is_err(), "{id}");
        }
        assert!(scan(temp.path()).unwrap().repositories.is_empty());
        assert!(local_entry(temp.path(), "missing").is_err());
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            git2::Repository::init(outside.path()).unwrap();
            std::os::unix::fs::symlink(outside.path(), temp.path().join("escape")).unwrap();
            assert!(local_entry(temp.path(), "escape").is_err());
            assert!(scan(temp.path()).unwrap().repositories.is_empty());
        }
    }
}
