//! Readable previews of Office and other documents for the file explorer.
//!
//! Word, PowerPoint, Excel (OOXML, legacy binary and OpenDocument), RTF and
//! EPUB are converted to Markdown with the same converter the Read tool uses,
//! on the device that owns the workspace, so the UI only renders the result.
//! Delimited text returns literal cells and archives return entry names.
//! PDFs keep their own page viewer and are not handled here.

use openbitfun_product_domains::file_open_policy::{
    document_preview_max_input_bytes, DOCUMENT_PREVIEW_MAX_MARKDOWN_BYTES,
};
use serde::Serialize;
use tool_runtime::fs::document::archive::{ArchiveFormat, ArchiveListing};
use tool_runtime::fs::document::convert_document_to_markdown;
use tool_runtime::fs::document::table_preview::{self, TablePreview};

/// Markdown a preview returns at most; the rest is cut at a line boundary.
pub const MAX_PREVIEW_MARKDOWN_BYTES: usize = DOCUMENT_PREVIEW_MAX_MARKDOWN_BYTES;

/// Office, ebook and delimited text extensions. ArchiveFormat recognizes archive suffixes.
pub const PREVIEW_DOCUMENT_EXTENSIONS: &[&str] = &[
    "doc", "docx", "docm", "odt", "rtf", "epub", "ppt", "pptx", "pptm", "pps", "ppsx", "ppsm",
    "pot", "odp", "xls", "xlsx", "xlsm", "xlsb", "ods", "csv", "tsv",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum DocumentPreview {
    Archive(ArchiveListing),
    Table(TablePreview),
    Markdown(MarkdownPreview),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownPreview {
    pub markdown: String,
    /// The converter's name for the format (`docx`, `pptx`, `excel`, ...).
    pub source_format: String,
    /// What a page is in this format (`slide`, `sheet`, `page`, ...).
    pub page_kind: String,
    pub page_count: usize,
    /// The Markdown was cut at [`MAX_PREVIEW_MARKDOWN_BYTES`].
    pub truncated: bool,
}

/// Whether `path` names a format [`render_document_preview`] converts.
pub fn is_preview_document_path(path: &str) -> bool {
    ArchiveFormat::from_path(path).is_some()
        || path.rsplit_once('.').is_some_and(|(_, extension)| {
            PREVIEW_DOCUMENT_EXTENSIONS
                .iter()
                .any(|supported| extension.eq_ignore_ascii_case(supported))
        })
}

/// Cheap size check callers run after `stat` and before reading bytes or
/// running document conversion.
pub fn check_document_preview_input_size(path: &str, size_bytes: u64) -> Result<(), String> {
    if !is_preview_document_path(path) {
        return Err(format!("No document preview for '{path}'"));
    }
    let limit = document_preview_max_input_bytes(path);
    if size_bytes > limit {
        return Err(format!(
            "The document is larger than {} MiB and cannot be previewed inline; open it in an external application",
            limit / (1024 * 1024)
        ));
    }
    Ok(())
}

/// Projects document bytes into Markdown, a table or an archive directory.
pub async fn render_document_preview(
    bytes: Vec<u8>,
    path: &str,
) -> Result<DocumentPreview, String> {
    check_document_preview_input_size(path, bytes.len() as u64)?;
    if let Some(format) = ArchiveFormat::from_path(path) {
        return format
            .list(bytes)
            .await
            .map(DocumentPreview::Archive)
            .map_err(|e| format!("Cannot preview this archive: {e}"));
    }
    let extension = path.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    if extension.eq_ignore_ascii_case("csv") || extension.eq_ignore_ascii_case("tsv") {
        let delimiter = if extension.eq_ignore_ascii_case("tsv") {
            b'\t'
        } else {
            b','
        };
        return tokio::task::spawn_blocking(move || table_preview::read(&bytes, delimiter))
            .await
            .map_err(|e| e.to_string())?
            .map(DocumentPreview::Table);
    }
    let converted = convert_document_to_markdown(bytes, path.to_string())
        .await
        .map_err(|error| format!("Cannot preview this document ({}): {error}", error.code()))?;
    let (markdown, truncated) = cut_markdown(&converted.markdown, MAX_PREVIEW_MARKDOWN_BYTES);
    Ok(DocumentPreview::Markdown(MarkdownPreview {
        markdown,
        source_format: converted.source_format.to_string(),
        page_kind: converted.pagination.page_kind.to_string(),
        page_count: converted.pagination.page_count,
        truncated,
    }))
}

/// The first `limit` bytes of `markdown`, ending at a line break when one is near.
fn cut_markdown(markdown: &str, limit: usize) -> (String, bool) {
    if markdown.len() <= limit {
        return (markdown.to_string(), false);
    }
    let mut end = limit;
    while !markdown.is_char_boundary(end) {
        end -= 1;
    }
    if let Some(line_end) = markdown[..end].rfind('\n') {
        end = line_end;
    }
    (markdown[..end].to_string(), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_office_formats_but_not_pdf_or_text() {
        assert!(is_preview_document_path("/repo/Report.DOCX"));
        assert!(is_preview_document_path("deck.pptx"));
        assert!(is_preview_document_path("sheet.xls"));
        assert!(!is_preview_document_path("manual.pdf"));
        assert!(!is_preview_document_path("notes.md"));
        assert!(!is_preview_document_path("docx"));
    }

    #[tokio::test]
    async fn projects_delimited_tables_as_literal_cells() {
        for (path, input) in [
            ("report.CSV", &b"name,count\n\"North, Inc.\",42\n"[..]),
            ("report.TSV", &b"name\tcount\nNorth, Inc.\t42\n"[..]),
        ] {
            let preview = render_document_preview(input.to_vec(), path).await.unwrap();
            let wire = serde_json::to_value(preview).unwrap();
            assert_eq!(wire["rows"][1], serde_json::json!(["North, Inc.", "42"]));
            assert_eq!(wire["columnCount"], 2);
            assert_eq!(wire["truncated"], false);
        }
    }

    #[test]
    fn cuts_long_markdown_at_a_line_and_char_boundary() {
        let text = "第一行\n第二行很长很长\n";
        let (cut, truncated) = cut_markdown(text, 14);
        assert!(truncated);
        assert_eq!(cut, "第一行");
        assert_eq!(cut_markdown("short", 10), ("short".to_string(), false));
    }

    #[tokio::test]
    async fn refuses_unsupported_paths_and_reports_malformed_documents() {
        assert!(render_document_preview(b"x".to_vec(), "a.txt")
            .await
            .is_err());
        let error = render_document_preview(b"not a zip".to_vec(), "broken.docx")
            .await
            .unwrap_err();
        assert!(error.starts_with("Cannot preview this document"), "{error}");
    }

    #[test]
    fn enforces_tighter_pre_stat_limit_for_spreadsheets_than_general_documents() {
        let spreadsheet_limit = document_preview_max_input_bytes("budget.xlsx");
        let docx_limit = document_preview_max_input_bytes("report.docx");
        assert!(check_document_preview_input_size("budget.xlsx", spreadsheet_limit).is_ok());
        let err = check_document_preview_input_size("budget.xlsx", spreadsheet_limit + 1)
            .expect_err("oversized spreadsheet must fail before reading bytes");
        assert!(err.contains("external application"), "{err}");
        assert!(check_document_preview_input_size("report.docx", spreadsheet_limit + 1).is_ok());
        assert!(check_document_preview_input_size("report.docx", docx_limit + 1).is_err());
    }
}
