use crate::agentic::memories::workspace::memory_summary_file;
use log::{debug, info, warn};
use std::path::Path;

const MEMORY_SUMMARY_TOKEN_LIMIT: usize = 2_500;
const APPROX_BYTES_PER_TOKEN: usize = 4;

pub(crate) async fn build_memory_read_path_reminder(memory_root: &Path) -> Option<String> {
    let memory_summary_path = memory_summary_file(memory_root);
    debug!(
        "Memory read-path reminder loading summary: memory_root={}, summary_path={}",
        memory_root.display(),
        memory_summary_path.display()
    );
    match tokio::fs::read_to_string(&memory_summary_path).await {
        Ok(summary) => {
            let summary = summary.trim();
            if summary.is_empty() {
                info!(
                    "Memory read-path reminder skipped because summary is empty: path={}",
                    memory_summary_path.display()
                );
                None
            } else {
                let memory_summary = truncate_memory_summary(summary);
                let reminder = render_memory_read_path_reminder(memory_root, &memory_summary);
                info!(
                    "Memory read-path reminder built: memory_root={}, summary_bytes={}, injected_summary_bytes={}, reminder_bytes={}",
                    memory_root.display(),
                    summary.len(),
                    memory_summary.len(),
                    reminder.len()
                );
                Some(reminder)
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            info!(
                "Memory read-path reminder skipped because summary file is missing: path={}",
                memory_summary_path.display()
            );
            None
        }
        Err(error) => {
            warn!(
                "Failed to read memory summary: path={} error={}",
                memory_summary_path.display(),
                error
            );
            None
        }
    }
}

fn truncate_memory_summary(summary: &str) -> String {
    truncate_head_tokens(summary.trim(), MEMORY_SUMMARY_TOKEN_LIMIT)
}

fn truncate_head_tokens(text: &str, token_limit: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    if approx_token_count(text) <= token_limit {
        return text.to_string();
    }

    let mut used_weight: usize = 0;
    let limit_weight = token_limit.saturating_mul(4);
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let weight = approx_char_quarter_tokens(ch);
        if used_weight.saturating_add(weight) > limit_weight {
            break;
        }
        used_weight += weight;
        end = idx + ch.len_utf8();
    }
    let omitted_tokens = approx_token_count(&text[end..]);
    format!(
        "{}\n\n[Memory summary truncated: approximately {} tokens omitted]",
        &text[..end],
        omitted_tokens
    )
}

fn approx_char_quarter_tokens(ch: char) -> usize {
    if ch.is_ascii() {
        // ~4 ASCII chars per token => 1 quarter-token per ASCII char.
        1
    } else if matches!(
        ch as u32,
        0x3000..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7AF | 0xFF00..=0xFFEF
    ) {
        // CJK characters average ~1-1.5 tokens each => 4 quarter-tokens.
        4
    } else {
        // Other non-ASCII UTF-8 characters average ~0.5 token each.
        2
    }
}

fn approx_token_count(text: &str) -> usize {
    let quarter_tokens: usize = text.chars().map(approx_char_quarter_tokens).sum();
    quarter_tokens.div_ceil(APPROX_BYTES_PER_TOKEN)
}

fn render_memory_read_path_reminder(memory_root: &Path, memory_summary: &str) -> String {
    format!(
        r#"## Memory

Local OpenBitFun memory folder (`{base_path}`):
- `memory_summary.md` is injected below; do not re-read it.
- {base_path}/MEMORY.md is the searchable registry for deeper context; `{base_path}/rollout_summaries/` holds per-rollout snippets referenced by `MEMORY.md`.
- `{base_path}/extensions/ad_hoc/notes/` stores user-requested memory updates (`YYYY-MM-DDTHH-MM-SS-<slug>.md`, lowercase ASCII/digits/hyphens; query current time via `Cron` `action="get_time"` or shell if needed). Use the normal Write tool when the user explicitly asks to remember/update memory; never edit `MEMORY.md` or `memory_summary.md` directly.

Use memory when the request touches prior work, repo modules, or user preferences; skip for clearly self-contained requests. When deeper lookup is needed, search `MEMORY.md` via local file/search tools (authorized for `{base_path}` only) and read at most 1–2 matching rollout summaries.

If you read any memory file beyond `MEMORY_SUMMARY`, append one final `<openbitfun-mem-citation>` block (not inside PR messages or generated artifacts):
<openbitfun-mem-citation>
<citation_entries>
MEMORY.md:10-12|note=[short reason]
</citation_entries>
<rollout_ids>
rollout-or-session-id
</rollout_ids>
</openbitfun-mem-citation>

========= MEMORY_SUMMARY BEGINS =========
{memory_summary}
========= MEMORY_SUMMARY ENDS ========="#,
        base_path = memory_root.display(),
        memory_summary = memory_summary.trim()
    )
}

#[cfg(test)]
mod tests {
    use super::{build_memory_read_path_reminder, MEMORY_SUMMARY_TOKEN_LIMIT};

    #[tokio::test]
    async fn memory_read_path_wraps_summary_with_usage_instructions() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        tokio::fs::create_dir_all(&memory_root).await.unwrap();
        tokio::fs::write(
            crate::agentic::memories::workspace::memory_summary_file(&memory_root),
            "Memory summary body",
        )
        .await
        .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("memory summary should load");

        assert!(reminder.contains("## Memory"));
        assert!(reminder.contains("MEMORY.md is the searchable registry"));
        assert!(reminder.contains("extensions/ad_hoc/notes"));
        assert!(reminder.contains("Use the normal Write tool"));
        assert!(reminder.contains("<openbitfun-mem-citation>"));
        assert!(reminder.contains("Memory summary body"));
        assert!(reminder.contains(&memory_root.display().to_string()));
    }

    #[tokio::test]
    async fn memory_read_path_truncates_large_summary() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        tokio::fs::create_dir_all(&memory_root).await.unwrap();
        let large_summary = "a".repeat(MEMORY_SUMMARY_TOKEN_LIMIT * 4 + 128);
        tokio::fs::write(
            crate::agentic::memories::workspace::memory_summary_file(&memory_root),
            format!("{large_summary}\nSHOULD_NOT_APPEAR"),
        )
        .await
        .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("memory summary should load");

        assert!(reminder.contains("[Memory summary truncated: approximately"));
        assert!(!reminder.contains("SHOULD_NOT_APPEAR"));
    }
}
