//! Centralized, platform-agnostic policy deciding how a clicked file path
//! should be opened (side-pane preview, system file manager, default application
//! or an explicit unsupported state).
//!
//! All format classifications, size thresholds, user preference overrides,
//! safety caps, and remote/locality checks live here so Desktop, CLI peer
//! hosts, and every NSH UI surface (desktop, browser, mobile) share one
//! authoritative decision rule instead of duplicating heuristics on the client.
//!
//! Path classification splits on both `/` and `\` so remote POSIX workspace
//! paths work identically on Windows, macOS, and Linux without consulting host
//! `std::path::Path`.

use serde::{Deserialize, Serialize};

/// Maximum byte size of a plain-text, source-code, or Markdown file to open in
/// the embedded side-pane preview when clicked from a session link under
/// [`FileOpenBehaviorPreference::Auto`].
///
/// Matches the NSH editor's 1 MiB syntax-highlighting threshold (`LARGE_FILE_BYTES`)
/// so large logs, generated bundles, or data dumps appear in the file manager
/// instead of stalling the single-threaded JS runtime.
pub const SESSION_LINK_INLINE_TEXT_MAX_BYTES: u64 = 1024 * 1024;

/// Maximum byte size of an image file to preview inline when clicked from a
/// session link under [`FileOpenBehaviorPreference::Auto`]. Images travel over
/// IPC/OBP as base64 (~33% overhead), so larger images appear in the file manager.
pub const SESSION_LINK_INLINE_IMAGE_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Maximum byte size of a PDF file to preview inline when clicked from a
/// session link under [`FileOpenBehaviorPreference::Auto`].
///
/// PDFs travel over IPC/OBP as base64 (~33% wire expansion, so 5 MiB ≈ 6.7 MiB
/// JSON string) and are loaded whole into the embedded viewer (whose hard cap
/// in `mediaFormats.ts` is `MEDIA_PREVIEW_LIMIT_BYTES = 32 MiB`). Capping
/// automatic inline preview at 5 MiB keeps papers, design specs, invoices, and
/// slide exports quick in the side pane while routing large scanned or
/// image-heavy PDFs to the file manager.
pub const SESSION_LINK_INLINE_PDF_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// Maximum byte size of an unrecognized-extension file to preview inline from a
/// session link under [`FileOpenBehaviorPreference::Auto`]. Small custom
/// text/config files stay convenient inline while substantial unknown or binary
/// blobs route externally without reading bytes.
pub const SESSION_LINK_INLINE_UNKNOWN_MAX_BYTES: u64 = 256 * 1024;

/// Maximum input size accepted by `preview_document` for spreadsheet formats
/// (`xls`, `xlsx`, `xlsm`, `xlsb`, `ods`).
///
/// OOXML workbooks are ZIP-compressed XML that expand 10x-30x into cell tables;
/// rejecting oversized spreadsheets via a cheap metadata `stat` before reading
/// bytes prevents both backend memory spikes and UI freezes.
pub const DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum input size accepted by `preview_document` for non-spreadsheet Office
/// documents, ebooks, delimited tables, and archives when explicitly previewed
/// in the Files explorer or under [`FileOpenBehaviorPreference::InlinePreview`].
pub const DOCUMENT_PREVIEW_GENERAL_MAX_BYTES: u64 = 10 * 1024 * 1024;

/// Maximum rendered Markdown payload returned by `preview_document` to the
/// single-threaded NSH `<TextView>` renderer (truncated at a line boundary).
pub const DOCUMENT_PREVIEW_MAX_MARKDOWN_BYTES: usize = 512 * 1024;

/// Maximum byte size of a text/code/Markdown file loaded directly into the
/// Files explorer editor (also the safety ceiling under
/// [`FileOpenBehaviorPreference::InlinePreview`]). Files above this are
/// rejected before reading bytes.
pub const INLINE_TEXT_HARD_LIMIT_BYTES: u64 = 10 * 1024 * 1024;

/// Hard safety ceiling for base64-transferred media and PDF previews under
/// [`FileOpenBehaviorPreference::InlinePreview`], matching
/// `MEDIA_PREVIEW_LIMIT_BYTES` (32 MiB) in `src/nsh-ui/src/mediaFormats.ts`.
pub const INLINE_MEDIA_HARD_LIMIT_BYTES: u64 = 32 * 1024 * 1024;

/// Hard safety ceiling for unrecognized-extension files under
/// [`FileOpenBehaviorPreference::InlinePreview`].
pub const INLINE_UNKNOWN_HARD_LIMIT_BYTES: u64 = 1024 * 1024;

/// Spreadsheet extensions whose ZIP/XML expansion ratio is especially high.
pub const SPREADSHEET_EXTENSIONS: &[&str] = &["xls", "xlsx", "xlsm", "xlsb", "ods"];

/// Office / ebook extensions supported by the backend `preview_document`
/// converter (`PREVIEW_DOCUMENT_EXTENSIONS` minus CSV/TSV).
pub const PREVIEWABLE_OFFICE_DOCUMENT_EXTENSIONS: &[&str] = &[
    "doc", "docx", "docm", "odt", "rtf", "epub", "ppt", "pptx", "pptm", "pps", "ppsx", "ppsm",
    "pot", "odp", "xls", "xlsx", "xlsm", "xlsb", "ods",
];

/// Office / rich document extensions, including formats without an inline viewer.
pub const OFFICE_DOCUMENT_EXTENSIONS: &[&str] = &[
    // Word / rich text / ebooks
    "doc", "docx", "docm", "odt", "rtf", "epub", "pages", "wps", // Spreadsheets
    "xls", "xlsx", "xlsm", "xlsb", "ods", "numbers", "et", // Presentations
    "ppt", "pptx", "pptm", "pps", "ppsx", "ppsm", "pot", "odp", "key", "dps",
];

/// Archive extensions whose directory listing is supported by `preview_document`.
pub const PREVIEWABLE_ARCHIVE_EXTENSIONS: &[&str] = &[
    "zip", "jar", "war", "apk", "aab", "whl", "vsix", "cbz", "tar", "tgz",
];

/// Archive and package extensions that default to external opening under `Auto`.
pub const ARCHIVE_EXTENSIONS: &[&str] = &[
    "zip", "tar", "tgz", "tbz2", "txz", "gz", "bz2", "xz", "7z", "rar", "zst", "br", "jar", "war",
    "apk", "aab", "whl", "vsix", "cbz", "cbr", "cab", "lz4",
];

/// Compound archive suffixes checked before single-extension lookup.
const COMPOUND_ARCHIVE_SUFFIXES: &[&str] = &[".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"];

/// Audio and video extensions, including formats without an inline player.
pub const MEDIA_EXTENSIONS: &[&str] = &[
    // Video (note: `.ts` is TypeScript, never video)
    "mp4", "m4v", "mov", "webm", "ogv", "mpg", "mpeg", "3gp", "avi", "mkv", "flv", "wmv", "m2ts",
    // Audio
    "mp3", "wav", "ogg", "m4a", "aac", "oga", "opus", "weba", "aif", "aiff", "flac", "wma", "mid",
    "midi",
];

/// These formats have no media MIME mapping in the Files viewer. Treating them
/// as previewable would send their bytes to the text editor.
const NON_PREVIEWABLE_MEDIA_EXTENSIONS: &[&str] = &["flv", "wmv", "m2ts", "wma", "mid", "midi"];

/// Binary, executable, database, font, and design-tool extensions that cannot
/// be rendered inline. Known text lockfiles are classified by name first.
pub const BINARY_EXTENSIONS: &[&str] = &[
    "dmg",
    "iso",
    "img",
    "deb",
    "rpm",
    "msi",
    "exe",
    "dll",
    "so",
    "dylib",
    "bin",
    "wasm",
    "app",
    "pkg",
    "appimage",
    "sqlite",
    "sqlite3",
    "db",
    "duckdb",
    "parquet",
    "feather",
    "arrow",
    "orc",
    "avro",
    "h5",
    "hdf5",
    "npy",
    "npz",
    "pkl",
    "pickle",
    "pt",
    "pth",
    "onnx",
    "safetensors",
    "gguf",
    "psd",
    "psb",
    "ai",
    "sketch",
    "fig",
    "xd",
    "blend",
    "fbx",
    "stl",
    "glb",
    "gltf",
    "dwg",
    "dxf",
    "woff",
    "woff2",
    "ttf",
    "otf",
    "eot",
    "class",
    "o",
    "a",
    "pyc",
    "pyo",
    "rlib",
    "rmeta",
    "lock",
    "lockb",
    "dat",
    "pcap",
    "pcapng",
];

/// Image extensions eligible for inline preview below
/// [`SESSION_LINK_INLINE_IMAGE_MAX_BYTES`] (or [`INLINE_MEDIA_HARD_LIMIT_BYTES`]
/// when preferring inline preview).
pub const IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "heif", "apng", "jfif",
    "heic", "tif", "tiff",
];

/// Markdown extensions eligible for inline preview below
/// [`SESSION_LINK_INLINE_TEXT_MAX_BYTES`].
pub const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdx", "mkd", "mdown"];

/// Plain-text, source-code, markup, and config extensions eligible for inline
/// preview below [`SESSION_LINK_INLINE_TEXT_MAX_BYTES`].
pub const TEXT_OR_CODE_EXTENSIONS: &[&str] = &[
    "txt",
    "log",
    "text",
    "csv",
    "tsv",
    "json",
    "jsonc",
    "jsonl",
    "ndjson",
    "yaml",
    "yml",
    "toml",
    "xml",
    "xsd",
    "xsl",
    "plist",
    "html",
    "htm",
    "xhtml",
    "css",
    "scss",
    "sass",
    "less",
    "sql",
    "graphql",
    "gql",
    "proto",
    "thrift",
    "avsc",
    "ini",
    "cfg",
    "conf",
    "config",
    "env",
    "properties",
    "editorconfig",
    "gitignore",
    "gitattributes",
    "dockerignore",
    "npmrc",
    "nvmrc",
    "diff",
    "patch",
    "tex",
    "bib",
    "rst",
    "adoc",
    "org",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "psm1",
    "bat",
    "cmd",
    "rs",
    "ts",
    "tsx",
    "mts",
    "cts",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "pyi",
    "go",
    "java",
    "kt",
    "kts",
    "swift",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hpp",
    "hxx",
    "m",
    "mm",
    "cs",
    "fs",
    "vb",
    "rb",
    "php",
    "lua",
    "r",
    "scala",
    "sbt",
    "dart",
    "ex",
    "exs",
    "erl",
    "hrl",
    "hs",
    "ml",
    "mli",
    "clj",
    "cljs",
    "zig",
    "nim",
    "v",
    "vue",
    "svelte",
    "astro",
    "tf",
    "tfvars",
    "hcl",
    "nix",
    "cmake",
    "gradle",
    "groovy",
    "pl",
    "pm",
    "awk",
    "sed",
    "makefile",
    "dockerfile",
    "justfile",
    "ipynb",
    "prisma",
    "sol",
    "wgsl",
    "glsl",
    "hlsl",
    "metal",
];

/// Well-known text/config filenames eligible for inline preview.
const WELL_KNOWN_TEXT_FILENAMES: &[&str] = &[
    "cargo.lock",
    "poetry.lock",
    "pdm.lock",
    "uv.lock",
    "composer.lock",
    "pipfile.lock",
    "yarn.lock",
    "bun.lock",
    "gemfile.lock",
    "podfile.lock",
    "makefile",
    "dockerfile",
    "containerfile",
    "justfile",
    "gemfile",
    "rakefile",
    "podfile",
    "vagrantfile",
    "procfile",
    "brewfile",
    "readme",
    "license",
    "licence",
    "copying",
    "notice",
    "changelog",
    "authors",
    "contributors",
    "codeowners",
    "cmakelists.txt",
];

/// User preference (`app.flow_chat.file_link_open_behavior`) controlling how
/// clicked file links in Sessions are handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOpenBehaviorPreference {
    /// Prefer inline preview whenever the client supports the format and the
    /// file stays within hard anti-freeze safety caps; oversized or
    /// non-previewable files still degrade to external open with a clear notice.
    InlinePreview,
    /// Always skip inline preview and open with the operating system's default
    /// application (or return explicit `Unsupported` in remote/non-desktop
    /// topologies).
    ExternalApp,
    /// Preview small files inline, use the default app for Office documents,
    /// archives and media, and reveal oversized or binary files.
    #[default]
    #[serde(other)]
    Auto,
}

impl FileOpenBehaviorPreference {
    pub fn is_auto(&self) -> bool {
        *self == Self::Auto
    }
}

/// Locality of the client requesting how to open a file relative to the
/// backend host that owns the workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOpenClientLocality {
    /// Native desktop UI running on the same machine as the owning backend.
    LocalDesktop,
    /// Native desktop UI operating a workspace owned by another fleet device.
    RemoteDevice,
    /// Browser, mobile, or headless client with no local desktop shell.
    /// Also used as the safe default when an older client omits this field.
    #[default]
    NoLocalShell,
}

/// High-level format bucket derived from the path and filesystem entry kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOpenCategory {
    Markdown,
    TextOrCode,
    Image,
    OfficeDocument,
    Pdf,
    Archive,
    Media,
    Binary,
    Directory,
    Unknown,
}

/// Authoritative action returned by the backend to the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOpenAction {
    /// Safe and responsive to open in the embedded AuxPane Files preview.
    InlinePreview,
    /// Reveal in the file manager for `ExceedsInlineSizeLimit`,
    /// `ExceedsInlineSafetyLimit` or `FormatNotPreviewableInline`.
    /// Other reasons request the default application.
    OpenExternal,
    /// Not safe for inline preview and cannot be opened in a local application
    /// in the current remote/client topology. UI must surface an explicit
    /// unsupported notice without falling back locally or triggering conversion.
    Unsupported,
}

/// Machine-readable reason accompanying [`FileOpenDecision`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOpenReason {
    InlineSupported,
    FormatPrefersExternal,
    ExceedsInlineSizeLimit,
    /// The file exceeds the hard ceiling for its inline viewer.
    ExceedsInlineSafetyLimit,
    /// The file format has no inline renderer.
    FormatNotPreviewableInline,
    /// The file format (e.g. small PDF) would preview inline, but the calling
    /// client reported that its inline viewer is unavailable.
    InlinePreviewUnavailable,
    /// User configured `ExternalApp` (`app.flow_chat.file_link_open_behavior`).
    UserPrefersExternal,
    DirectoryOpensExternally,
    RemoteWorkspaceExternalUnavailable,
    RemoteDeviceExternalUnavailable,
    ClientNoLocalShell,
    HostNoDesktopShell,
}

/// Pure inputs to [`decide_file_open`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileOpenDecisionInput<'a> {
    pub path: &'a str,
    pub size_bytes: Option<u64>,
    pub is_dir: bool,
    pub is_remote_workspace: bool,
    pub client_locality: FileOpenClientLocality,
    pub host_supports_local_open: bool,
    /// Whether the requesting client runtime can render PDFs inline (e.g.
    /// bundled PDF renderer assets or native `nsh-desktop` shell).
    pub client_supports_pdf_preview: bool,
    /// Effective user preference (`app.flow_chat.file_link_open_behavior`).
    pub preference: FileOpenBehaviorPreference,
}

/// Backend decision serialized to clients for file-link clicks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpenDecision {
    pub action: FileOpenAction,
    pub category: FileOpenCategory,
    pub reason: FileOpenReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_limit_bytes: Option<u64>,
    #[serde(default)]
    pub is_remote_workspace: bool,
    #[serde(default)]
    pub can_download: bool,
}

/// Extracts the final path component using both `/` and `\` so remote POSIX
/// paths and Windows paths parse identically on every host OS.
pub fn basename_platform_neutral(path: &str) -> &str {
    let trimmed = path.trim().trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|segment| !segment.is_empty())
        .unwrap_or(trimmed)
}

/// Extracts the ASCII extension of `path` (without leading `.`), returning
/// `None` for dotfiles without a second dot (e.g. `.gitignore`) and
/// extensionless names.
pub fn extension_platform_neutral(path: &str) -> Option<&str> {
    let name = basename_platform_neutral(path);
    let (stem, ext) = name.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        return None;
    }
    Some(ext)
}

/// Whether `path` names a spreadsheet format whose XML expansion requires a
/// stricter document-preview input cap.
pub fn is_spreadsheet_path(path: &str) -> bool {
    extension_platform_neutral(path).is_some_and(|ext| {
        SPREADSHEET_EXTENSIONS
            .iter()
            .any(|candidate| ext.eq_ignore_ascii_case(candidate))
    })
}

/// Whether `path` is an Office/ebook document supported by `preview_document`.
pub fn is_previewable_office_path(path: &str) -> bool {
    extension_platform_neutral(path)
        .is_some_and(|ext| contains_ascii_ci(PREVIEWABLE_OFFICE_DOCUMENT_EXTENSIONS, ext))
}

/// Whether `path` is an archive supported by `preview_document` directory listing.
pub fn is_previewable_archive_path(path: &str) -> bool {
    let lower_name = basename_platform_neutral(path).to_ascii_lowercase();
    if lower_name.ends_with(".tar.gz") {
        return true;
    }
    extension_platform_neutral(path)
        .is_some_and(|ext| contains_ascii_ci(PREVIEWABLE_ARCHIVE_EXTENSIONS, ext))
}

/// Maximum input bytes accepted by `preview_document` for `path`.
pub fn document_preview_max_input_bytes(path: &str) -> u64 {
    if is_spreadsheet_path(path) {
        DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES
    } else {
        DOCUMENT_PREVIEW_GENERAL_MAX_BYTES
    }
}

fn contains_ascii_ci(list: &[&str], value: &str) -> bool {
    list.iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(value))
}

/// Classifies `path` (and `is_dir`) into its [`FileOpenCategory`].
pub fn classify_file_open_path(path: &str, is_dir: bool) -> FileOpenCategory {
    if is_dir {
        return FileOpenCategory::Directory;
    }

    let name = basename_platform_neutral(path);
    let lower_name = name.to_ascii_lowercase();
    if WELL_KNOWN_TEXT_FILENAMES.contains(&lower_name.as_str()) {
        return FileOpenCategory::TextOrCode;
    }
    if COMPOUND_ARCHIVE_SUFFIXES
        .iter()
        .any(|suffix| lower_name.ends_with(suffix))
    {
        return FileOpenCategory::Archive;
    }

    if let Some(ext) = extension_platform_neutral(name) {
        if contains_ascii_ci(MARKDOWN_EXTENSIONS, ext) {
            return FileOpenCategory::Markdown;
        }
        if contains_ascii_ci(IMAGE_EXTENSIONS, ext) {
            return FileOpenCategory::Image;
        }
        if ext.eq_ignore_ascii_case("pdf") {
            return FileOpenCategory::Pdf;
        }
        if contains_ascii_ci(OFFICE_DOCUMENT_EXTENSIONS, ext) {
            return FileOpenCategory::OfficeDocument;
        }
        if contains_ascii_ci(ARCHIVE_EXTENSIONS, ext) {
            return FileOpenCategory::Archive;
        }
        if contains_ascii_ci(MEDIA_EXTENSIONS, ext) {
            return FileOpenCategory::Media;
        }
        if contains_ascii_ci(BINARY_EXTENSIONS, ext) {
            return FileOpenCategory::Binary;
        }
        if contains_ascii_ci(TEXT_OR_CODE_EXTENSIONS, ext) {
            return FileOpenCategory::TextOrCode;
        }
        return FileOpenCategory::Unknown;
    }

    if lower_name.starts_with('.') {
        return FileOpenCategory::TextOrCode;
    }

    FileOpenCategory::Unknown
}

/// Maximum size eligible for inline session-link preview under
/// [`FileOpenBehaviorPreference::Auto`] for `category`, or `None` when the
/// category always prefers opening externally in `Auto` mode.
pub const fn session_link_inline_limit_bytes(category: FileOpenCategory) -> Option<u64> {
    match category {
        FileOpenCategory::Markdown | FileOpenCategory::TextOrCode => {
            Some(SESSION_LINK_INLINE_TEXT_MAX_BYTES)
        }
        FileOpenCategory::Image => Some(SESSION_LINK_INLINE_IMAGE_MAX_BYTES),
        FileOpenCategory::Pdf => Some(SESSION_LINK_INLINE_PDF_MAX_BYTES),
        FileOpenCategory::Unknown => Some(SESSION_LINK_INLINE_UNKNOWN_MAX_BYTES),
        FileOpenCategory::OfficeDocument
        | FileOpenCategory::Archive
        | FileOpenCategory::Media
        | FileOpenCategory::Binary
        | FileOpenCategory::Directory => None,
    }
}

/// Auto applies the same size ceilings to formats normally opened in other
/// apps, including those without an inline renderer.
fn category_safety_limit_bytes(path: &str, category: FileOpenCategory) -> Option<u64> {
    match category {
        FileOpenCategory::Markdown | FileOpenCategory::TextOrCode => {
            Some(INLINE_TEXT_HARD_LIMIT_BYTES)
        }
        FileOpenCategory::Image | FileOpenCategory::Pdf | FileOpenCategory::Media => {
            Some(INLINE_MEDIA_HARD_LIMIT_BYTES)
        }
        FileOpenCategory::OfficeDocument | FileOpenCategory::Archive => {
            Some(document_preview_max_input_bytes(path))
        }
        FileOpenCategory::Unknown => Some(INLINE_UNKNOWN_HARD_LIMIT_BYTES),
        FileOpenCategory::Binary | FileOpenCategory::Directory => None,
    }
}

/// Hard inline safety limit for `path` / `category`, or `None` when the format
/// has no inline preview renderer at all.
pub fn inline_preview_safety_limit_bytes(path: &str, category: FileOpenCategory) -> Option<u64> {
    let supported = match category {
        FileOpenCategory::OfficeDocument => is_previewable_office_path(path),
        FileOpenCategory::Archive => is_previewable_archive_path(path),
        FileOpenCategory::Media => extension_platform_neutral(path)
            .is_some_and(|ext| !contains_ascii_ci(NON_PREVIEWABLE_MEDIA_EXTENSIONS, ext)),
        _ => true,
    };
    if !supported {
        return None;
    }
    category_safety_limit_bytes(path, category)
}

/// Size checks take precedence over format preferences and missing PDF viewers.
/// A limit or an unsupported format asks the client to reveal the file without
/// launching it. Explicit requests for the default app keep their own behavior.
fn preview_limit_and_reason(
    input: &FileOpenDecisionInput<'_>,
    category: FileOpenCategory,
) -> (Option<u64>, FileOpenReason) {
    if input.is_dir {
        return (None, FileOpenReason::DirectoryOpensExternally);
    }
    let hard_limit = match input.preference {
        FileOpenBehaviorPreference::ExternalApp => {
            return (None, FileOpenReason::UserPrefersExternal);
        }
        FileOpenBehaviorPreference::Auto => category_safety_limit_bytes(input.path, category),
        FileOpenBehaviorPreference::InlinePreview => {
            inline_preview_safety_limit_bytes(input.path, category)
        }
    };
    let Some(hard_limit) = hard_limit else {
        return (None, FileOpenReason::FormatNotPreviewableInline);
    };
    if input.size_bytes.is_some_and(|size| size > hard_limit) {
        return (Some(hard_limit), FileOpenReason::ExceedsInlineSafetyLimit);
    }

    let limit = if input.preference.is_auto() {
        let Some(limit) = session_link_inline_limit_bytes(category) else {
            return (None, FileOpenReason::FormatPrefersExternal);
        };
        if input.size_bytes.is_some_and(|size| size > limit) {
            return (Some(limit), FileOpenReason::ExceedsInlineSizeLimit);
        }
        limit
    } else {
        hard_limit
    };

    let reason = if category == FileOpenCategory::Pdf && !input.client_supports_pdf_preview {
        FileOpenReason::InlinePreviewUnavailable
    } else {
        FileOpenReason::InlineSupported
    };
    (Some(limit), reason)
}

/// Evaluate the viewer policy on the workspace owner. Only a local desktop
/// with a local workspace may act on an external-open decision.
pub fn decide_file_open(input: &FileOpenDecisionInput<'_>) -> FileOpenDecision {
    let category = classify_file_open_path(input.path, input.is_dir);
    let (inline_limit_bytes, reason) = preview_limit_and_reason(input, category);

    if reason == FileOpenReason::InlineSupported {
        return FileOpenDecision {
            action: FileOpenAction::InlinePreview,
            category,
            reason,
            size_bytes: input.size_bytes,
            inline_limit_bytes,
            is_remote_workspace: input.is_remote_workspace,
            can_download: !input.is_dir,
        };
    }

    let can_open_locally = !input.is_remote_workspace
        && input.host_supports_local_open
        && input.client_locality == FileOpenClientLocality::LocalDesktop;

    if can_open_locally {
        return FileOpenDecision {
            action: FileOpenAction::OpenExternal,
            category,
            reason,
            size_bytes: input.size_bytes,
            inline_limit_bytes,
            is_remote_workspace: false,
            can_download: !input.is_dir,
        };
    }

    let unsupported_reason = if input.is_remote_workspace {
        FileOpenReason::RemoteWorkspaceExternalUnavailable
    } else if !input.host_supports_local_open {
        FileOpenReason::HostNoDesktopShell
    } else {
        match input.client_locality {
            FileOpenClientLocality::RemoteDevice => FileOpenReason::RemoteDeviceExternalUnavailable,
            FileOpenClientLocality::NoLocalShell | FileOpenClientLocality::LocalDesktop => {
                FileOpenReason::ClientNoLocalShell
            }
        }
    };

    FileOpenDecision {
        action: FileOpenAction::Unsupported,
        category,
        reason: unsupported_reason,
        size_bytes: input.size_bytes,
        inline_limit_bytes,
        is_remote_workspace: input.is_remote_workspace,
        can_download: !input.is_dir,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local_input(path: &str, size_bytes: Option<u64>) -> FileOpenDecisionInput<'_> {
        FileOpenDecisionInput {
            path,
            size_bytes,
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        }
    }

    #[test]
    fn small_text_code_markdown_images_and_pdfs_open_inline_in_auto_mode() {
        for (path, size, expected_category) in [
            ("/repo/src/main.rs", 12_000, FileOpenCategory::TextOrCode),
            (
                "C:\\work\\app\\index.ts",
                64_000,
                FileOpenCategory::TextOrCode,
            ),
            ("/repo/README.md", 8_192, FileOpenCategory::Markdown),
            ("/repo/Makefile", 512, FileOpenCategory::TextOrCode),
            ("/repo/Cargo.lock", 128, FileOpenCategory::TextOrCode),
            ("/repo/yarn.lock", 128, FileOpenCategory::TextOrCode),
            ("/repo/.gitignore", 128, FileOpenCategory::TextOrCode),
            ("/repo/data.csv", 100_000, FileOpenCategory::TextOrCode),
            ("/repo/diagram.png", 512 * 1024, FileOpenCategory::Image),
            (
                "/repo/spec.pdf",
                SESSION_LINK_INLINE_PDF_MAX_BYTES,
                FileOpenCategory::Pdf,
            ),
            ("/repo/custom.myext", 64 * 1024, FileOpenCategory::Unknown),
        ] {
            let decision = decide_file_open(&local_input(path, Some(size)));
            assert_eq!(decision.action, FileOpenAction::InlinePreview, "{path}");
            assert_eq!(decision.category, expected_category, "{path}");
            assert_eq!(decision.reason, FileOpenReason::InlineSupported, "{path}");
        }
    }

    #[test]
    fn pdf_size_boundary_and_missing_client_viewer_behave_explicitly() {
        // Exact boundary: 5 MiB opens inline when client supports PDF preview.
        let exact_pdf = decide_file_open(&local_input(
            "/repo/paper.pdf",
            Some(SESSION_LINK_INLINE_PDF_MAX_BYTES),
        ));
        assert_eq!(exact_pdf.action, FileOpenAction::InlinePreview);
        assert_eq!(exact_pdf.category, FileOpenCategory::Pdf);
        assert_eq!(
            exact_pdf.inline_limit_bytes,
            Some(SESSION_LINK_INLINE_PDF_MAX_BYTES)
        );

        // 1 byte over threshold: routes to external open locally, unsupported remotely.
        let over_pdf = decide_file_open(&local_input(
            "/repo/scan.pdf",
            Some(SESSION_LINK_INLINE_PDF_MAX_BYTES + 1),
        ));
        assert_eq!(over_pdf.action, FileOpenAction::OpenExternal);
        assert_eq!(over_pdf.reason, FileOpenReason::ExceedsInlineSizeLimit);
        let over_pdf_no_viewer = decide_file_open(&FileOpenDecisionInput {
            client_supports_pdf_preview: false,
            ..local_input(
                "/repo/scan.pdf",
                Some(SESSION_LINK_INLINE_PDF_MAX_BYTES + 1),
            )
        });
        assert_eq!(over_pdf_no_viewer, over_pdf);

        let remote_over_pdf = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/docs/scan.pdf",
            size_bytes: Some(SESSION_LINK_INLINE_PDF_MAX_BYTES + 1),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(remote_over_pdf.action, FileOpenAction::Unsupported);
        assert_eq!(
            remote_over_pdf.reason,
            FileOpenReason::RemoteWorkspaceExternalUnavailable
        );

        // Small PDF when client lacks PDF preview support: opens externally on
        // local desktop and returns explicit unsupported on browser/remote/CLI
        // (never returns InlinePreview to an empty panel).
        let local_no_pdf_viewer = decide_file_open(&FileOpenDecisionInput {
            client_supports_pdf_preview: false,
            ..local_input("/repo/small.pdf", Some(256 * 1024))
        });
        assert_eq!(local_no_pdf_viewer.action, FileOpenAction::OpenExternal);
        assert_eq!(
            local_no_pdf_viewer.reason,
            FileOpenReason::InlinePreviewUnavailable
        );

        let browser_no_pdf_viewer = decide_file_open(&FileOpenDecisionInput {
            path: "/Users/alice/small.pdf",
            size_bytes: Some(256 * 1024),
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::NoLocalShell,
            host_supports_local_open: true,
            client_supports_pdf_preview: false,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(browser_no_pdf_viewer.action, FileOpenAction::Unsupported);
        assert_eq!(
            browser_no_pdf_viewer.reason,
            FileOpenReason::ClientNoLocalShell
        );

        // Remote SSH small PDF WITH client PDF preview still previews inline.
        let remote_small_pdf = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/docs/small.pdf",
            size_bytes: Some(512 * 1024),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::NoLocalShell,
            host_supports_local_open: false,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(remote_small_pdf.action, FileOpenAction::InlinePreview);
    }

    #[test]
    fn office_archive_and_media_default_to_external_in_auto_mode() {
        for (path, expected_category) in [
            ("/repo/report.xlsx", FileOpenCategory::OfficeDocument),
            ("/repo/budget.XLS", FileOpenCategory::OfficeDocument),
            ("/repo/macro.xlsm", FileOpenCategory::OfficeDocument),
            ("/repo/fast.xlsb", FileOpenCategory::OfficeDocument),
            ("/repo/spec.docx", FileOpenCategory::OfficeDocument),
            ("/repo/legacy.doc", FileOpenCategory::OfficeDocument),
            ("/repo/deck.pptx", FileOpenCategory::OfficeDocument),
            ("/repo/slides.ppt", FileOpenCategory::OfficeDocument),
            ("/repo/release.zip", FileOpenCategory::Archive),
            ("/repo/backup.tar.gz", FileOpenCategory::Archive),
            ("/repo/archive.7z", FileOpenCategory::Archive),
            ("/repo/demo.mp4", FileOpenCategory::Media),
            ("/repo/voice.mp3", FileOpenCategory::Media),
        ] {
            let decision = decide_file_open(&local_input(path, Some(16 * 1024)));
            assert_eq!(decision.action, FileOpenAction::OpenExternal, "{path}");
            assert_eq!(decision.category, expected_category, "{path}");
            assert_eq!(
                decision.reason,
                FileOpenReason::FormatPrefersExternal,
                "{path}"
            );
        }
    }

    #[test]
    fn unsupported_formats_never_open_inline_and_binaries_do_not_auto_launch() {
        for (path, category) in [
            ("installer.dmg", FileOpenCategory::Binary),
            ("app.exe", FileOpenCategory::Binary),
            ("blob.bin", FileOpenCategory::Binary),
            ("store.sqlite3", FileOpenCategory::Binary),
            ("table.parquet", FileOpenCategory::Binary),
            ("worker.lock", FileOpenCategory::Binary),
            ("archive.7z", FileOpenCategory::Archive),
            ("report.pages", FileOpenCategory::OfficeDocument),
            ("clip.WMV", FileOpenCategory::Media),
            ("music.mid", FileOpenCategory::Media),
        ] {
            let input = local_input(path, Some(4096));
            let auto = decide_file_open(&input);
            assert_eq!(auto.category, category, "{path}");
            assert_eq!(auto.action, FileOpenAction::OpenExternal, "{path}");
            let auto_reason = if category == FileOpenCategory::Binary {
                FileOpenReason::FormatNotPreviewableInline
            } else {
                FileOpenReason::FormatPrefersExternal
            };
            assert_eq!(auto.reason, auto_reason, "{path}");
            let inline = decide_file_open(&FileOpenDecisionInput {
                preference: FileOpenBehaviorPreference::InlinePreview,
                ..input
            });
            assert_eq!(inline.action, FileOpenAction::OpenExternal, "{path}");
            assert_eq!(
                inline.reason,
                FileOpenReason::FormatNotPreviewableInline,
                "{path}"
            );
            let explicit = decide_file_open(&FileOpenDecisionInput {
                preference: FileOpenBehaviorPreference::ExternalApp,
                ..input
            });
            assert_eq!(
                explicit.reason,
                FileOpenReason::UserPrefersExternal,
                "{path}"
            );
        }
    }

    #[test]
    fn hard_caps_take_precedence_over_auto_format_preferences_and_pdf_viewer_availability() {
        for (path, limit) in [
            ("sheet.xlsx", DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES),
            ("report.docx", DOCUMENT_PREVIEW_GENERAL_MAX_BYTES),
            ("backup.tar.gz", DOCUMENT_PREVIEW_GENERAL_MAX_BYTES),
            ("archive.7z", DOCUMENT_PREVIEW_GENERAL_MAX_BYTES),
            ("movie.mp4", INLINE_MEDIA_HARD_LIMIT_BYTES),
            ("clip.wmv", INLINE_MEDIA_HARD_LIMIT_BYTES),
            ("scan.pdf", INLINE_MEDIA_HARD_LIMIT_BYTES),
            ("server.log", INLINE_TEXT_HARD_LIMIT_BYTES),
        ] {
            let input = FileOpenDecisionInput {
                client_supports_pdf_preview: false,
                ..local_input(path, Some(limit + 1))
            };
            let auto = decide_file_open(&input);
            assert_eq!(auto.action, FileOpenAction::OpenExternal, "{path}");
            assert_eq!(
                auto.reason,
                FileOpenReason::ExceedsInlineSafetyLimit,
                "{path}"
            );
            assert_eq!(auto.inline_limit_bytes, Some(limit), "{path}");
            let explicit = decide_file_open(&FileOpenDecisionInput {
                preference: FileOpenBehaviorPreference::ExternalApp,
                ..input
            });
            assert_eq!(
                explicit.reason,
                FileOpenReason::UserPrefersExternal,
                "{path}"
            );
            let remote = decide_file_open(&FileOpenDecisionInput {
                is_remote_workspace: true,
                ..input
            });
            assert_eq!(remote.action, FileOpenAction::Unsupported, "{path}");
            assert_eq!(
                remote.reason,
                FileOpenReason::RemoteWorkspaceExternalUnavailable,
                "{path}"
            );
        }
    }

    #[test]
    fn three_tier_preference_controls_inline_vs_external_while_preserving_safety_caps() {
        // InlinePreview preference allows small .xlsx (<= 2 MiB) and medium .pdf (<= 32 MiB) inline,
        // while hard-capping huge .xlsx (> 2 MiB), huge .log (> 10 MiB), huge .pdf (> 32 MiB),
        // and non-previewable binaries to external open.
        let small_xlsx_inline = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::InlinePreview,
            ..local_input(
                "/repo/sheet.xlsx",
                Some(DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES),
            )
        });
        assert_eq!(small_xlsx_inline.action, FileOpenAction::InlinePreview);

        let huge_xlsx_inline = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::InlinePreview,
            ..local_input(
                "/repo/huge.xlsx",
                Some(DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES + 1),
            )
        });
        assert_eq!(huge_xlsx_inline.action, FileOpenAction::OpenExternal);
        assert_eq!(
            huge_xlsx_inline.reason,
            FileOpenReason::ExceedsInlineSafetyLimit
        );

        let medium_pdf_inline = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::InlinePreview,
            ..local_input("/repo/book.pdf", Some(12 * 1024 * 1024))
        });
        assert_eq!(medium_pdf_inline.action, FileOpenAction::InlinePreview);

        let huge_pdf_inline = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::InlinePreview,
            ..local_input("/repo/huge.pdf", Some(INLINE_MEDIA_HARD_LIMIT_BYTES + 1))
        });
        assert_eq!(huge_pdf_inline.action, FileOpenAction::OpenExternal);
        assert_eq!(
            huge_pdf_inline.reason,
            FileOpenReason::ExceedsInlineSafetyLimit
        );

        let binary_inline = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::InlinePreview,
            ..local_input("/repo/app.exe", Some(4096))
        });
        assert_eq!(binary_inline.action, FileOpenAction::OpenExternal);
        assert_eq!(
            binary_inline.reason,
            FileOpenReason::FormatNotPreviewableInline
        );

        // ExternalApp preference forces even small .ts and small .pdf to external open locally,
        // and returns explicit Unsupported remotely / in browser / on CLI peer.
        let ts_external = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::ExternalApp,
            ..local_input("/repo/src/app.ts", Some(1024))
        });
        assert_eq!(ts_external.action, FileOpenAction::OpenExternal);
        assert_eq!(ts_external.reason, FileOpenReason::UserPrefersExternal);

        let pdf_external = decide_file_open(&FileOpenDecisionInput {
            preference: FileOpenBehaviorPreference::ExternalApp,
            ..local_input("/repo/small.pdf", Some(100_000))
        });
        assert_eq!(pdf_external.action, FileOpenAction::OpenExternal);
        assert_eq!(pdf_external.reason, FileOpenReason::UserPrefersExternal);

        let remote_ts_external = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/repo/src/app.ts",
            size_bytes: Some(1024),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::ExternalApp,
        });
        assert_eq!(remote_ts_external.action, FileOpenAction::Unsupported);
        assert_eq!(
            remote_ts_external.reason,
            FileOpenReason::RemoteWorkspaceExternalUnavailable
        );

        let browser_ts_external = decide_file_open(&FileOpenDecisionInput {
            path: "/Users/alice/app.ts",
            size_bytes: Some(1024),
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::NoLocalShell,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::ExternalApp,
        });
        assert_eq!(browser_ts_external.action, FileOpenAction::Unsupported);
        assert_eq!(
            browser_ts_external.reason,
            FileOpenReason::ClientNoLocalShell
        );

        // Remote InlinePreview over safety cap still returns Unsupported (never local fallback).
        let remote_huge_xlsx_inline = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/repo/huge.xlsx",
            size_bytes: Some(DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES + 1),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::InlinePreview,
        });
        assert_eq!(remote_huge_xlsx_inline.action, FileOpenAction::Unsupported);
        assert_eq!(
            remote_huge_xlsx_inline.reason,
            FileOpenReason::RemoteWorkspaceExternalUnavailable
        );
    }

    #[test]
    fn oversized_text_markdown_image_and_unknown_switch_to_external() {
        let large_log = decide_file_open(&local_input(
            "/repo/server.log",
            Some(SESSION_LINK_INLINE_TEXT_MAX_BYTES + 1),
        ));
        assert_eq!(large_log.action, FileOpenAction::OpenExternal);
        assert_eq!(large_log.reason, FileOpenReason::ExceedsInlineSizeLimit);
        assert_eq!(
            large_log.inline_limit_bytes,
            Some(SESSION_LINK_INLINE_TEXT_MAX_BYTES)
        );

        let boundary_text = decide_file_open(&local_input(
            "/repo/exact.txt",
            Some(SESSION_LINK_INLINE_TEXT_MAX_BYTES),
        ));
        assert_eq!(boundary_text.action, FileOpenAction::InlinePreview);

        let large_image = decide_file_open(&local_input(
            "/repo/photo.png",
            Some(SESSION_LINK_INLINE_IMAGE_MAX_BYTES + 1),
        ));
        assert_eq!(large_image.action, FileOpenAction::OpenExternal);
        assert_eq!(large_image.reason, FileOpenReason::ExceedsInlineSizeLimit);

        let large_unknown = decide_file_open(&local_input(
            "/repo/blob.custom",
            Some(SESSION_LINK_INLINE_UNKNOWN_MAX_BYTES + 1),
        ));
        assert_eq!(large_unknown.action, FileOpenAction::OpenExternal);
        assert_eq!(large_unknown.reason, FileOpenReason::ExceedsInlineSizeLimit);
    }

    #[test]
    fn remote_and_non_local_topologies_return_explicit_unsupported_for_external_files() {
        let remote_code = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/project/src/lib.rs",
            size_bytes: Some(4_096),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(remote_code.action, FileOpenAction::InlinePreview);
        assert!(remote_code.is_remote_workspace);

        let remote_xlsx = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/project/reports/q4.xlsx",
            size_bytes: Some(50_000),
            is_dir: false,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(remote_xlsx.action, FileOpenAction::Unsupported);
        assert_eq!(
            remote_xlsx.reason,
            FileOpenReason::RemoteWorkspaceExternalUnavailable
        );
        assert!(remote_xlsx.can_download);

        let peer_xlsx = decide_file_open(&FileOpenDecisionInput {
            path: "/Users/alice/reports/q4.xlsx",
            size_bytes: Some(50_000),
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::RemoteDevice,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(peer_xlsx.action, FileOpenAction::Unsupported);
        assert_eq!(
            peer_xlsx.reason,
            FileOpenReason::RemoteDeviceExternalUnavailable
        );

        let browser_large_pdf = decide_file_open(&FileOpenDecisionInput {
            path: "/Users/alice/docs/spec.pdf",
            size_bytes: Some(SESSION_LINK_INLINE_PDF_MAX_BYTES + 1),
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::NoLocalShell,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(browser_large_pdf.action, FileOpenAction::Unsupported);
        assert_eq!(browser_large_pdf.reason, FileOpenReason::ClientNoLocalShell);

        let cli_peer_xlsx = decide_file_open(&FileOpenDecisionInput {
            path: "/home/dev/data.xlsx",
            size_bytes: Some(50_000),
            is_dir: false,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: false,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(cli_peer_xlsx.action, FileOpenAction::Unsupported);
        assert_eq!(cli_peer_xlsx.reason, FileOpenReason::HostNoDesktopShell);
    }

    #[test]
    fn directories_route_to_external_locally_and_unsupported_remotely() {
        let local_dir = decide_file_open(&FileOpenDecisionInput {
            path: "/Users/alice/reports",
            size_bytes: None,
            is_dir: true,
            is_remote_workspace: false,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(local_dir.action, FileOpenAction::OpenExternal);
        assert_eq!(local_dir.category, FileOpenCategory::Directory);
        assert_eq!(local_dir.reason, FileOpenReason::DirectoryOpensExternally);
        assert!(!local_dir.can_download);

        let remote_dir = decide_file_open(&FileOpenDecisionInput {
            path: "/srv/reports",
            size_bytes: None,
            is_dir: true,
            is_remote_workspace: true,
            client_locality: FileOpenClientLocality::LocalDesktop,
            host_supports_local_open: true,
            client_supports_pdf_preview: true,
            preference: FileOpenBehaviorPreference::Auto,
        });
        assert_eq!(remote_dir.action, FileOpenAction::Unsupported);
        assert!(!remote_dir.can_download);
    }

    #[test]
    fn spreadsheet_preview_limit_is_stricter_than_general_document_limit() {
        assert_eq!(
            document_preview_max_input_bytes("/srv/big.xlsx"),
            DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES
        );
        assert_eq!(
            document_preview_max_input_bytes("C:\\docs\\sheet.XLSB"),
            DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES
        );
        assert_eq!(
            document_preview_max_input_bytes("/srv/report.docx"),
            DOCUMENT_PREVIEW_GENERAL_MAX_BYTES
        );
        assert!(DOCUMENT_PREVIEW_SPREADSHEET_MAX_BYTES < DOCUMENT_PREVIEW_GENERAL_MAX_BYTES);
    }

    #[test]
    fn legacy_and_unknown_payloads_deserialize_tolerantly() {
        let default_locality: FileOpenClientLocality =
            serde_json::from_str("\"no_local_shell\"").unwrap();
        assert_eq!(default_locality, FileOpenClientLocality::NoLocalShell);

        let unknown_pref: FileOpenBehaviorPreference =
            serde_json::from_str("\"future_mode\"").unwrap();
        assert_eq!(unknown_pref, FileOpenBehaviorPreference::Auto);

        let minimal_decision: FileOpenDecision = serde_json::from_value(serde_json::json!({
            "action": "open_external",
            "category": "office_document",
            "reason": "format_prefers_external"
        }))
        .unwrap();
        assert_eq!(minimal_decision.action, FileOpenAction::OpenExternal);
        assert_eq!(minimal_decision.size_bytes, None);
        assert!(!minimal_decision.is_remote_workspace);
        assert!(!minimal_decision.can_download);
    }
}
