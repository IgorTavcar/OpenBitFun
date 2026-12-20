//! Open a regular file beneath a bound workspace, including across symlink races.
use cap_std::fs::{Dir, OpenOptions};
use std::{io, path::Path, sync::Arc};

pub struct WorkspaceReader(Arc<Dir>);

impl WorkspaceReader {
    pub fn open(root: &Path) -> io::Result<Self> {
        Ok(Self(Arc::new(Dir::open_ambient_dir(
            root,
            cap_std::ambient_authority(),
        )?)))
    }

    pub async fn open_file(&self, relative: &Path) -> io::Result<tokio::fs::File> {
        self.open_regular(relative, false).await
    }

    async fn open_regular(&self, relative: &Path, no_follow: bool) -> io::Result<tokio::fs::File> {
        let root = self.0.clone();
        let relative = relative.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut options = OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                options.custom_flags(
                    libc::O_NONBLOCK
                        | libc::O_NOCTTY
                        | if no_follow { libc::O_NOFOLLOW } else { 0 },
                );
            }
            #[cfg(windows)]
            if no_follow {
                use cap_std::fs::OpenOptionsExt;
                const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
                options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
            }
            let file = root.open_with(relative, &options)?;
            if !file.metadata()?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Read requires a regular file",
                ));
            }
            Ok(tokio::fs::File::from_std(file.into_std()))
        })
        .await?
    }
}

/// The complete selection is enumerated before creating anything on the
/// destination. A bind mount can expose the same directory on both ends.
pub struct ClipboardSource {
    reader: WorkspaceReader,
    pub name: String,
    pub entries: Vec<ClipboardEntry>,
}

pub struct ClipboardEntry {
    pub relative: std::path::PathBuf,
    pub parent: Option<usize>,
    pub directory: bool,
    pub bytes: u64,
}

impl ClipboardSource {
    /// Pass the canonical receiving directory only when it shares the controller filesystem.
    pub fn inspect(source: &Path, local_destination: Option<&Path>) -> io::Result<Self> {
        let invalid = |reason| io::Error::new(io::ErrorKind::InvalidInput, reason);
        let name = source
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| invalid("Clipboard source needs a UTF-8 file name"))?
            .to_owned();
        if !source.is_absolute() {
            return Err(invalid("Clipboard source must be an absolute path"));
        }
        let parent = WorkspaceReader::open(
            source
                .parent()
                .ok_or_else(|| invalid("Clipboard source has no parent"))?,
        )?;
        let metadata = parent.0.symlink_metadata(&name)?;
        let kind = metadata.file_type();
        if !kind.is_dir() && !kind.is_file() {
            return Err(invalid("Symbolic links and special files cannot be pasted"));
        }
        let (reader, relative) = if kind.is_dir() {
            if let Some(destination) = local_destination {
                if destination.starts_with(std::fs::canonicalize(source)?) {
                    return Err(invalid(
                        "Cannot copy a directory into itself or one of its subdirectories",
                    ));
                }
            }
            (
                WorkspaceReader(Arc::new(parent.0.open_dir(&name)?)),
                std::path::PathBuf::from("."),
            )
        } else {
            (parent, std::path::PathBuf::from(&name))
        };
        let mut entries = vec![ClipboardEntry {
            relative,
            parent: None,
            directory: kind.is_dir(),
            bytes: if kind.is_file() { metadata.len() } else { 0 },
        }];
        let mut index = 0;
        while index < entries.len() {
            if entries[index].directory {
                let base = entries[index].relative.clone();
                for child in reader.0.read_dir(&base)? {
                    let child = child?;
                    let metadata = child.metadata()?;
                    let kind = metadata.file_type();
                    if !kind.is_dir() && !kind.is_file() {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidInput,
                            format!(
                                "Cannot paste symbolic link or special file: {}",
                                base.join(child.file_name()).display()
                            ),
                        ));
                    }
                    let name = child.file_name();
                    if name.to_str().is_none() {
                        return Err(invalid("Clipboard entry has no UTF-8 file name"));
                    }
                    entries.push(ClipboardEntry {
                        relative: base.join(name),
                        parent: Some(index),
                        directory: kind.is_dir(),
                        bytes: if kind.is_file() { metadata.len() } else { 0 },
                    });
                }
            }
            index += 1;
        }
        Ok(Self {
            reader,
            name,
            entries,
        })
    }

    pub async fn open_file(&self, relative: &Path) -> io::Result<tokio::fs::File> {
        self.reader.open_regular(relative, true).await
    }
}
