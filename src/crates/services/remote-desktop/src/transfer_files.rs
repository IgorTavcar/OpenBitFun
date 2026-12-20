//! File selection shared by clipboard streaming and explicit file transfers.
//! A sender enumerates only the selected items. Directory descendants are
//! reopened relative to the selected directory handle, never a peer path.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use cap_std::fs::{Dir, Metadata, MetadataExt, OpenOptions, OpenOptionsExt};
use unicode_normalization::UnicodeNormalization;

pub(crate) const MAX_MANIFEST_ENTRIES: usize = 100_000;
pub(crate) const MAX_PATH_BYTES: usize = 16 * 1024 * 1024;
const MAX_DEPTH: usize = 128;

#[derive(Default)]
pub(crate) struct FileManifest {
    pub roots: Vec<String>,
    pub entries: Vec<ManifestEntry>,
    path_bytes: usize,
}

pub(crate) struct ManifestEntry {
    pub rel_path: String,
    pub is_dir: bool,
    pub size: u64,
    pub executable: bool,
    pub source: Source,
}

#[derive(Clone)]
pub(crate) struct Source {
    directory: Option<Arc<Dir>>,
    path: PathBuf,
    stamp: Stamp,
}

#[derive(Clone, PartialEq)]
struct Stamp {
    size: u64,
    modified: Option<cap_std::time::SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64),
}

impl Stamp {
    fn read(metadata: &Metadata) -> Result<Self, String> {
        if metadata.is_symlink() || !(metadata.is_file() || metadata.is_dir()) {
            return Err("clipboard_unsupported_file_type".into());
        }
        #[cfg(windows)]
        if metadata.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return Err("clipboard_unsupported_file_type".into());
        }
        Ok(Self {
            size: if metadata.is_dir() { 0 } else { metadata.len() },
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            identity: (metadata.dev(), metadata.ino()),
        })
    }
}

pub(crate) fn storage_full(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
    )
}

fn io_error(err: std::io::Error) -> String {
    if storage_full(&err) {
        return "clipboard_storage_full".into();
    }
    format!("clipboard_file_io: {}", err.kind())
}

impl Source {
    pub(crate) async fn open(&self) -> Result<tokio::fs::File, String> {
        let this = self.clone();
        tokio::task::spawn_blocking(move || this.open_std().map(tokio::fs::File::from_std))
            .await
            .map_err(|_| "clipboard_file_open_failed")?
    }

    pub(crate) fn open_std(&self) -> Result<std::fs::File, String> {
        let this = self;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        #[cfg(windows)]
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
        let file = match &this.directory {
            Some(root) => root.open_with(&this.path, &options),
            None => cap_std::fs::File::open_ambient_with(
                &this.path,
                &options,
                cap_std::ambient_authority(),
            ),
        }
        .map_err(io_error)?;
        let meta = file.metadata().map_err(io_error)?;
        if !meta.is_file() || Stamp::read(&meta)? != this.stamp {
            return Err("clipboard_file_changed".into());
        }
        Ok(file.into_std())
    }

    pub(crate) fn verify_std(&self, file: &std::fs::File) -> Result<(), String> {
        if Stamp::read(&Metadata::from_file(file).map_err(io_error)?)? != self.stamp {
            return Err("clipboard_file_changed".into());
        }
        Ok(())
    }

    pub(crate) async fn verify(&self, file: &tokio::fs::File) -> Result<(), String> {
        let meta = Metadata::from_just_metadata(file.metadata().await.map_err(io_error)?);
        if Stamp::read(&meta)? != self.stamp {
            return Err("clipboard_file_changed".into());
        }
        Ok(())
    }
}

pub(crate) fn collect_file_manifest(paths: &[PathBuf]) -> Result<FileManifest, String> {
    if paths.is_empty() || paths.len() > MAX_MANIFEST_ENTRIES {
        return Err("clipboard_invalid_file_selection".into());
    }
    let mut manifest = FileManifest::default();
    let mut names = HashSet::new();
    for path in paths {
        if !path.is_absolute() {
            return Err("clipboard_invalid_file_selection".into());
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("clipboard_invalid_file_name")?;
        let root_name = unique_name(name, &mut names)?;
        let meta = Metadata::from_just_metadata(std::fs::symlink_metadata(path).map_err(io_error)?);
        let stamp = Stamp::read(&meta)?;
        manifest.roots.push(root_name.clone());
        if meta.is_dir() {
            let dir = Arc::new(
                Dir::open_ambient_dir(path, cap_std::ambient_authority()).map_err(io_error)?,
            );
            if Stamp::read(&dir.dir_metadata().map_err(io_error)?)? != stamp {
                return Err("clipboard_file_changed".into());
            }
            manifest.visit(Some(dir), PathBuf::from("."), root_name, meta, 1)?;
        } else {
            manifest.visit(None, path.clone(), root_name, meta, 1)?;
        }
    }
    Ok(manifest)
}

/// Anchor mobile selections at the app-owned exports directory. A picker
/// selection is a single regular file, never an arbitrary directory tree.
#[cfg(feature = "sandbox-viewer")]
pub(crate) fn selection_directory(path: &Path, create: bool) -> Result<(Dir, Dir), String> {
    let root = path
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or("transfer_invalid_id")?;
    let id = path.file_name().ok_or("transfer_invalid_id")?;
    if create {
        #[cfg(unix)]
        let create_root = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(root)
        };
        #[cfg(not(unix))]
        let create_root = std::fs::create_dir(root);
        match create_root {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(io_error(e)),
        }
    }
    let checked_dir = |meta: Metadata| {
        if !meta.is_dir() {
            return Err(String::from("clipboard_unsupported_file_type"));
        }
        Stamp::read(&meta)
    };
    let before = checked_dir(Metadata::from_just_metadata(
        std::fs::symlink_metadata(root).map_err(io_error)?,
    ))?;
    let exports = Dir::open_ambient_dir(root, cap_std::ambient_authority()).map_err(io_error)?;
    if checked_dir(exports.dir_metadata().map_err(io_error)?)? != before {
        return Err("clipboard_file_changed".into());
    }
    if create {
        // A stale selection (including a symlink) is never reused.
        #[cfg(unix)]
        {
            use cap_std::fs::DirBuilderExt;
            exports
                .create_dir_with(id, cap_std::fs::DirBuilder::new().mode(0o700))
                .map_err(io_error)?;
        }
        #[cfg(not(unix))]
        exports.create_dir(id).map_err(io_error)?;
    }
    let before = checked_dir(exports.symlink_metadata(id).map_err(io_error)?)?;
    let directory = exports.open_dir(id).map_err(io_error)?;
    if checked_dir(directory.dir_metadata().map_err(io_error)?)? != before {
        return Err("clipboard_file_changed".into());
    }
    Ok((exports, directory))
}

#[cfg(feature = "sandbox-viewer")]
pub(crate) fn adopt_picker_copy(path: &Path, destination: &Path) -> Result<String, String> {
    // Only platform-owned picker copies reach here. Keep a handle to their
    // original directory so cleanup cannot follow a substituted parent.
    let parent = path.parent().ok_or("transfer_invalid_name")?;
    let component = path.file_name().ok_or("transfer_invalid_name")?;
    let (_, origin) = selection_directory(parent, false)?;
    let meta = origin.symlink_metadata(component).map_err(io_error)?;
    if !meta.is_file() {
        return Err("clipboard_unsupported_file_type".into());
    }
    let origin = Arc::new(origin);
    let source = Source {
        directory: Some(origin.clone()),
        path: component.into(),
        stamp: Stamp::read(&meta)?,
    };
    let result = (|| {
        // Keep the original component for opening and removing the private
        // picker copy. Its exported name must also work on the other OS.
        let name = unique_name(
            component.to_str().ok_or("transfer_invalid_name")?,
            &mut HashSet::new(),
        )?;
        let name = name.as_str();
        let file = source.open_std()?;
        let (root, directory) = selection_directory(destination, true)?;
        let mut created = false;
        let staged = (|| -> Result<(), String> {
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
                // Link then unlink inside the private sandbox. Unlike rename,
                // link fails if the destination has appeared. A hard-linked
                // input gets its own copy so its other owners are unaffected.
                if file.metadata().map_err(io_error)?.nlink() == 1
                    && origin.hard_link(component, &directory, name).is_ok()
                {
                    created = true;
                    let linked = directory.symlink_metadata(name).map_err(io_error)?;
                    if Stamp::read(&linked)? != source.stamp {
                        return Err("clipboard_file_changed".into());
                    }
                    file.set_permissions(std::fs::Permissions::from_mode(0o600))
                        .map_err(io_error)?;
                    return Ok(());
                }
            }
            // Separate volumes and filesystems without hard links: keep the
            // copy bounded and never reopen or overwrite an existing name.
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut out = directory
                .open_with(name, &options)
                .map_err(io_error)?
                .into_std();
            created = true;
            let mut limited = std::io::Read::take(&file, source.stamp.size);
            let written = std::io::copy(&mut limited, &mut out).map_err(io_error)?;
            if written != source.stamp.size {
                return Err("clipboard_file_changed".into());
            }
            source.verify_std(&file)
        })();
        if let Err(error) = staged {
            if created {
                let _ = directory.remove_file(name);
            }
            drop(directory);
            let _ = root.remove_dir(destination.file_name().ok_or("transfer_invalid_id")?);
            return Err(error);
        }
        Ok(name.to_owned())
    })();
    if origin
        .symlink_metadata(component)
        .ok()
        .and_then(|s| Stamp::read(&s).ok())
        == Some(source.stamp)
    {
        let _ = origin.remove_file(component);
    }
    result
}

#[cfg(feature = "sandbox-viewer")]
pub(crate) fn selection_manifest(path: &Path, name: String) -> Result<FileManifest, String> {
    validate_component(&name)?;
    let (_, directory) = selection_directory(path, false)?;
    let meta = directory.symlink_metadata(&name).map_err(io_error)?;
    if !meta.is_file() {
        return Err("clipboard_unsupported_file_type".into());
    }
    let mut manifest = FileManifest::default();
    manifest.roots.push(name.clone());
    manifest.visit(
        Some(Arc::new(directory)),
        PathBuf::from(&name),
        name,
        meta,
        1,
    )?;
    Ok(manifest)
}

impl FileManifest {
    fn visit(
        &mut self,
        root: Option<Arc<Dir>>,
        path: PathBuf,
        rel_path: String,
        meta: Metadata,
        depth: usize,
    ) -> Result<(), String> {
        self.path_bytes = self.path_bytes.saturating_add(rel_path.len());
        if self.path_bytes > MAX_PATH_BYTES
            || depth > MAX_DEPTH
            || self.entries.len() >= MAX_MANIFEST_ENTRIES
        {
            return Err("clipboard_manifest_too_large".into());
        }
        let stamp = Stamp::read(&meta)?;
        #[cfg(unix)]
        let executable = meta.is_file() && meta.mode() & 0o111 != 0;
        #[cfg(not(unix))]
        let executable = false;
        self.entries.push(ManifestEntry {
            source: Source {
                directory: root.clone(),
                path: path.clone(),
                stamp: stamp.clone(),
            },
            rel_path: rel_path.clone(),
            is_dir: meta.is_dir(),
            size: stamp.size,
            executable,
        });
        if meta.is_dir() {
            let directory = root.ok_or("clipboard_directory_unavailable")?;
            let mut names = HashSet::new();
            for child in directory.read_dir(&path).map_err(io_error)? {
                let child = child.map_err(io_error)?;
                let raw = child.file_name();
                let name = unique_name(
                    raw.to_str().ok_or("clipboard_invalid_file_name")?,
                    &mut names,
                )?;
                let source = path.join(raw);
                let meta = directory.symlink_metadata(&source).map_err(io_error)?;
                self.visit(
                    Some(directory.clone()),
                    source,
                    format!("{rel_path}/{name}"),
                    meta,
                    depth + 1,
                )?;
            }
            if stamp != Stamp::read(&directory.symlink_metadata(&path).map_err(io_error)?)? {
                return Err("clipboard_file_changed".into());
            }
        }
        Ok(())
    }
}

// Transform on the sender so a name is identical on both sides of the wire.
// The receiver separately refuses path separators, ADS and device names.
fn portable_component(part: &str) -> String {
    let mut name: String = part
        .trim_end_matches(['.', ' '])
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '\\' | '/') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty()
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        || ["LPT", "COM"].iter().any(|p| {
            stem.strip_prefix(p).is_some_and(|tail| {
                matches!(
                    tail,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
    {
        name.insert(0, '_');
    }
    name
}

pub(crate) fn unique_name(base: &str, used: &mut HashSet<String>) -> Result<String, String> {
    if base.is_empty() || matches!(base, "." | "..") || base.contains(['/', '\0']) {
        return Err("clipboard_invalid_file_name".into());
    }
    let base = portable_component(base);
    for n in 1..=10_000 {
        let candidate = numbered_name(&base, n)?;
        // A Linux selection can contain both é and e + combining acute,
        // or several case variants which collapse on a Mac or Windows.
        // Fold only the collision key. Keep the actual spelling on the wire.
        let key = if candidate.is_ascii() {
            candidate.to_ascii_uppercase()
        } else {
            candidate
                .chars()
                .flat_map(char::to_lowercase)
                .flat_map(char::to_uppercase)
                .nfc()
                .collect()
        };
        if used.insert(key) {
            return Ok(candidate);
        }
    }
    Err("clipboard_too_many_duplicates".into())
}

/// The caller supplies a portable basename. Preserve the extension whenever
/// possible, but leave room for the suffix even for a 255-byte extension.
pub(crate) fn numbered_name(base: &str, n: usize) -> Result<String, String> {
    let suffix = if n == 1 {
        String::new()
    } else {
        format!(" ({n})")
    };
    let limit = 255 - suffix.len();
    let stem = Path::new(base)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(base);
    let ext = &base[stem.len()..];
    let (stem, ext) = if ext.len() + stem.chars().next().map_or(0, char::len_utf8) > limit {
        (base, "")
    } else {
        (stem, ext)
    };
    let mut end = stem.len().min(limit - ext.len());
    while !stem.is_char_boundary(end) {
        end -= 1;
    }
    let candidate = portable_component(&format!("{}{suffix}{ext}", &stem[..end]));
    validate_component(&candidate)?;
    Ok(candidate)
}

pub(crate) fn validate_component(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 255 || portable_component(name) != name {
        return Err("clipboard_invalid_file_name".into());
    }
    Ok(())
}

#[cfg(any(feature = "viewer", feature = "host"))]
pub(crate) fn safe_join_relative(base: &Path, relative: &str) -> Result<PathBuf, String> {
    let mut out = base.to_path_buf();
    for (depth, component) in relative.split('/').enumerate() {
        if depth >= MAX_DEPTH {
            return Err("clipboard_manifest_too_large".into());
        }
        validate_component(component)?;
        out.push(component);
    }
    Ok(out)
}

#[cfg(any(feature = "viewer", feature = "host"))]
pub(crate) async fn private_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    let result = tokio::fs::DirBuilder::new().mode(0o700).create(path).await;
    #[cfg(not(unix))]
    let result = tokio::fs::create_dir(path).await;
    result.map_err(io_error)
}

pub(crate) async fn check_space(path: &Path, size: u64) -> Result<(), String> {
    if size == 0 {
        return Ok(());
    }
    let dir = path.to_owned();
    let available = tokio::task::spawn_blocking(move || fs2::available_space(dir))
        .await
        .map_err(|_| "clipboard_storage_unavailable")?
        .map_err(io_error)?;
    if size > available.saturating_sub(8 * 1024 * 1024) {
        return Err("clipboard_storage_full".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_collisions_keep_both_spellings_and_never_reuse_a_suffix() {
        for (first, second) in [
            ("é", "e\u{301}"),
            ("Å", "A\u{30a}"),
            ("한글", "\u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af}"),
            ("Σ", "ς"),
            ("ß", "ss"),
            ("ẞ", "ß"),
            ("Mixed", "mixed"),
        ] {
            let mut seen = HashSet::new();
            for original in [format!("{first}.txt"), format!("{first} (2).txt")] {
                assert_eq!(unique_name(&original, &mut seen).unwrap(), original);
            }
            assert_eq!(
                unique_name(&format!("{second}.TXT"), &mut seen).unwrap(),
                format!("{second} (3).TXT")
            );
        }
    }

    #[test]
    fn collision_suffixes_fit_portable_names_even_at_a_unicode_boundary() {
        for base in [
            format!("{}.bin", "文".repeat(83)),
            format!("a.{}", "x".repeat(253)),
            format!("{} .", "z".repeat(254)),
            format!("{}.zip", "🙂".repeat(70)),
            "COM¹.log".to_owned(),
        ] {
            let mut seen = HashSet::new();
            let first = unique_name(&base, &mut seen).unwrap();
            let second = unique_name(&base, &mut seen).unwrap();
            assert_ne!(first, second);
            for name in [first, second] {
                validate_component(&name).unwrap();
            }
        }
    }
}
