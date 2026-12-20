//! Workspace-owned Git repository discovery. The catalog is a hint for the
//! picker, never authority for a later read or write.
use super::*;
use openbitfun_services_integrations::{
    git::discovery::{self, Discovery, RepositoryEntry},
    remote_ssh::shell_quote_posix,
};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceRepositoriesRequest {
    pub workspace_id: String,
    #[serde(default)]
    pub refresh: bool,
    pub file_path: Option<String>,
    pub add_path: Option<String>,
    pub selected_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorkspaceRepositories {
    pub repositories: Vec<RepositoryEntry>,
    /// None opens grouped changes; "." is the root repository.
    pub selected_id: Option<String>,
    pub reveal_path: Option<String>,
    pub incomplete: bool,
}

type CacheKey = (String, String, Option<String>);
struct Cached {
    scanned: Instant,
    discovery: Discovery,
    manual: Vec<String>,
}
static CACHE: LazyLock<Mutex<HashMap<CacheKey, Cached>>> = LazyLock::new(Default::default);

fn relative_path(root: &str, path: &str, remote: bool) -> Option<String> {
    let normalize = |s: &str| {
        if !remote && cfg!(windows) {
            s.replace('\\', "/")
        } else {
            s.to_owned()
        }
    };
    let base = normalize(root);
    let path = normalize(path);
    let base = base.trim_end_matches('/');
    if path == base {
        return Some(".".into());
    }
    let relative = path
        .strip_prefix(base)
        .and_then(|p| p.strip_prefix('/'))
        .unwrap_or(&path);
    discovery::validate_id(relative).ok()?;
    Some(relative.to_string())
}

fn remote_entry(root: &str, id: &str, worktree: bool) -> Result<RepositoryEntry, String> {
    discovery::validate_id(id)?;
    let base = root.trim_end_matches('/');
    let (path, label) = if id == "." {
        (
            root.to_string(),
            base.rsplit('/').next().unwrap_or(root).to_string(),
        )
    } else {
        (format!("{base}/{id}"), id.to_string())
    };
    Ok(RepositoryEntry {
        id: id.to_string(),
        label,
        path,
        worktree,
    })
}

async fn remote_command(target: &RemoteGitTarget, script: &str) -> Result<String, String> {
    let command = format!(
        "cd {} && {script}",
        shell_quote_posix(&target.repository_path)
    );
    let (out, err, code) = ssh_manager()
        .await?
        .execute_command(&target.connection_id, &command)
        .await
        .map_err(|err| err.to_string())?;
    if code != 0 {
        return Err(if err.trim().is_empty() {
            "Remote Git repository is missing or outside the workspace".into()
        } else {
            err
        });
    }
    Ok(out)
}

pub(super) async fn resolve_entry(
    workspace: &WorkspaceInfo,
    id: &str,
) -> Result<RepositoryEntry, String> {
    discovery::validate_id(id)?;
    let root = workspace.root_path.to_string_lossy();
    if let Some(target) = remote_git_target_for_workspace(workspace, &root)? {
        let mut script = String::from("( ");
        for part in id.split('/') {
            let dir = shell_quote_posix(&format!("./{part}"));
            script.push_str(&format!("test ! -L {dir} && cd {dir} && "));
        }
        script.push_str("test ! -L .git && (test -d .git || test -f .git) && if test -f .git && grep -q '/worktrees/' .git; then printf linked; else printf repo; fi )");
        let kind = remote_command(&target, &script).await?;
        return remote_entry(&target.repository_path, id, kind.trim() == "linked");
    }
    discovery::resolve_local(workspace.root_path.clone(), id.to_string()).await
}

async fn scan_remote(target: &RemoteGitTarget) -> Result<Discovery, String> {
    // One round trip. Do not follow directory links or traverse Git metadata.
    let excluded = discovery::EXCLUDED
        .iter()
        .filter(|name| **name != ".git")
        .map(|name| format!("-name {}", shell_quote_posix(name)))
        .collect::<Vec<_>>()
        .join(" -o ");
    let script = format!(
        r#"find . -maxdepth {} \( -type d \( {excluded} \) -prune \) -o \( -name .git \( -type d -o -type f \) -prune -print0 \)"#,
        discovery::DEPTH + 1
    );
    let out = remote_command(target, &script).await?;
    let mut result = Discovery::default();
    for marker in out.split_terminator('\0') {
        let Some(folder) = marker.strip_suffix("/.git") else {
            return Err("Invalid remote Git discovery result".into());
        };
        let id = folder.strip_prefix("./").unwrap_or(folder);
        if result.repositories.len() == discovery::MAX_REPOSITORIES {
            result.incomplete = true;
            break;
        }
        match remote_entry(&target.repository_path, id, false) {
            Ok(entry) => result.repositories.push(entry),
            Err(_) => result.incomplete = true,
        }
    }
    Ok(result)
}

fn project(
    mut result: Discovery,
    selected: Option<String>,
    file: Option<String>,
) -> GitWorkspaceRepositories {
    result
        .repositories
        .sort_by(|a, b| (a.id != ".", &a.id).cmp(&(b.id != ".", &b.id)));
    let repos = &result.repositories;
    let mut reveal_path = None;
    let owner = file.as_deref().and_then(|file| {
        let entry = repos
            .iter()
            .filter(|repo| {
                repo.id == "."
                    || file
                        .strip_prefix(&repo.id)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
            .max_by_key(|repo| repo.id.len() + usize::from(repo.id != "."))?;
        reveal_path = Some(if entry.id == "." {
            file.to_string()
        } else {
            file[entry.id.len() + 1..].to_string()
        });
        Some(entry.id.clone())
    });
    let selected_id = owner.or_else(|| match selected {
        Some(id) if id.is_empty() && repos.len() > 1 => None,
        Some(id) if repos.iter().any(|repo| repo.id == id) => Some(id),
        _ => repos
            .first()
            .filter(|r| repos.len() == 1 || r.id == ".")
            .map(|r| r.id.clone()),
    });
    GitWorkspaceRepositories {
        repositories: result.repositories,
        selected_id,
        reveal_path,
        incomplete: result.incomplete,
    }
}

pub async fn git_list_workspace_repositories(
    service: &WorkspaceService,
    request: GitWorkspaceRepositoriesRequest,
) -> Result<GitWorkspaceRepositories, String> {
    let workspace = service
        .require_workspace(&request.workspace_id)
        .await
        .map_err(|err| err.to_string())?;
    let root = workspace.root_path.to_string_lossy().to_string();
    let remote = remote_git_target_for_workspace(&workspace, &root)?;
    let key = (
        workspace.id.clone(),
        root.clone(),
        remote.as_ref().map(|r| r.connection_id.clone()),
    );
    let (cached, mut manual) = {
        let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let previous = cache.get(&key);
        (
            previous
                .filter(|v| !request.refresh && v.scanned.elapsed() < Duration::from_secs(20))
                .map(|v| v.discovery.clone()),
            previous.map(|v| v.manual.clone()).unwrap_or_default(),
        )
    };
    let fresh = cached.is_none();
    let mut discovery = if let Some(value) = cached {
        value
    } else if let Some(target) = &remote {
        scan_remote(target).await?
    } else {
        let path = workspace.root_path.clone();
        tokio::task::spawn_blocking(move || discovery::scan(&path))
            .await
            .map_err(|e| e.to_string())??
    };
    let mut selected = request.selected_id;
    if let Some(add) = request.add_path {
        let id = relative_path(&root, add.trim_end_matches('/'), remote.is_some())
            .ok_or("Invalid repository path")?;
        let entry = resolve_entry(&workspace, &id).await?;
        if !discovery.repositories.iter().any(|repo| repo.id == id) {
            discovery.repositories.push(entry);
            if !manual.contains(&id) {
                manual.push(id.clone());
            }
        }
        selected = Some(id);
    }
    if fresh {
        for id in &manual {
            if !discovery.repositories.iter().any(|repo| repo.id == *id) {
                if let Ok(entry) = resolve_entry(&workspace, id).await {
                    discovery.repositories.push(entry);
                }
            }
        }
    }
    {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 64 && !cache.contains_key(&key) {
            if let Some(old) = cache
                .iter()
                .min_by_key(|(_, v)| v.scanned)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&old);
            }
        }
        let scanned = if fresh {
            Instant::now()
        } else {
            cache
                .get(&key)
                .map(|v| v.scanned)
                .unwrap_or_else(Instant::now)
        };
        cache.insert(
            key,
            Cached {
                scanned,
                discovery: discovery.clone(),
                manual,
            },
        );
    }
    let file = request
        .file_path
        .and_then(|path| relative_path(&root, &path, remote.is_some()));
    Ok(project(discovery, selected, file))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn catalog(ids: &[&str]) -> Discovery {
        Discovery {
            repositories: ids
                .iter()
                .map(|id| remote_entry("/repo", id, false).unwrap())
                .collect(),
            incomplete: false,
        }
    }

    #[test]
    fn defaults_and_file_ownership_use_complete_path_segments() {
        assert!(project(catalog(&["a", "b"]), None, None)
            .selected_id
            .is_none());
        assert_eq!(
            project(catalog(&["one"]), None, None)
                .selected_id
                .as_deref(),
            Some("one")
        );
        assert_eq!(
            project(catalog(&["child", "."]), None, None)
                .selected_id
                .as_deref(),
            Some(".")
        );
        let choice = project(
            catalog(&["a", "abc", "abc/lib", "."]),
            None,
            Some("abc/lib/x.rs".into()),
        );
        assert_eq!(choice.selected_id.as_deref(), Some("abc/lib"));
        assert_eq!(choice.reveal_path.as_deref(), Some("x.rs"));
        assert!(relative_path("/repo", "/repo2/a", true).is_none());
        assert!(relative_path("/repo", "/repo/../other", true).is_none());
    }
}
