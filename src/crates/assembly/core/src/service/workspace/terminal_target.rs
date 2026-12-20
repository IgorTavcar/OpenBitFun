//! Pin a host PTY to the workspace snapshot selected by the controller.
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTerminalWorkspaceTarget {
    pub root_path: String,
    pub connection_id: Option<String>,
}

/// A missing connection means that the PTY runs on the owning device.
pub fn resolve(
    target: Option<&HostTerminalWorkspaceTarget>,
    root: &Path,
    connection_id: Option<&str>,
    cwd: &mut Option<String>,
) -> Result<Option<String>, String> {
    let root = root.to_string_lossy();
    if let Some(expected) = target {
        if expected.root_path != root || expected.connection_id.as_deref() != connection_id {
            return Err("Terminal owner workspace changed".into());
        }
        if connection_id.is_some() {
            // A path on the SSH server cannot be used as a host shell directory.
            *cwd = None;
            return Ok(None);
        }
    }
    cwd.get_or_insert_with(|| root.into_owned());
    Ok(connection_id.map(str::to_owned))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_shell_never_inherits_an_ssh_working_directory() {
        let target = HostTerminalWorkspaceTarget {
            root_path: "/repo".into(),
            connection_id: Some("ssh-a".into()),
        };
        let mut cwd = Some("/repo/private".into());
        assert!(resolve(Some(&target), Path::new("/repo"), Some("ssh-b"), &mut cwd).is_err());
        assert!(resolve(Some(&target), Path::new("/other"), Some("ssh-a"), &mut cwd).is_err());
        assert!(
            resolve(Some(&target), Path::new("/repo"), Some("ssh-a"), &mut cwd)
                .unwrap()
                .is_none()
        );
        assert!(cwd.is_none());
        assert_eq!(
            resolve(None, Path::new("/repo"), Some("ssh-a"), &mut cwd)
                .unwrap()
                .as_deref(),
            Some("ssh-a")
        );
        assert_eq!(cwd.as_deref(), Some("/repo"));
    }
}
