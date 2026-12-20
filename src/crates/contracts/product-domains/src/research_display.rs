//! Display projection of the built-in research protocol, independent of hosts.
//!
//! Model context and persisted records keep the original protocol. Readers get
//! ordinary prose and subquestion titles. Citation registration, phase and
//! verdict metadata belong to the research record, not the answer body.

const MARKERS: [&str; 4] = ["PHASE:", "SUBQ:", "CITATION:", "VERDICT:"];
const PHASES: [&str; 9] = [
    "phase-0-orient",
    "phase-1-specialists",
    "phase-2-citations",
    "phase-3-debate-r1",
    "phase-3-debate-r2",
    "phase-4-factcheck",
    "phase-5-arbitration",
    "phase-6-report",
    "complete",
];

/// Incremental projection. Ordinary prose is released immediately; only a
/// possible marker or fence header waits for its line to finish.
#[derive(Debug, Default)]
pub struct ResearchTextProjection {
    pending: String,
    passthrough: bool,
    fence: Option<(u8, usize)>,
}

impl ResearchTextProjection {
    pub fn push_str(&mut self, chunk: &str) -> String {
        let mut out = String::new();
        for part in chunk.split_inclusive('\n') {
            let ended = part.ends_with('\n');
            if self.passthrough {
                out.push_str(part);
            } else {
                self.pending.push_str(part);
                if ended {
                    out.push_str(&self.drain_line(false));
                } else if !self.may_be_special_line() {
                    out.push_str(&std::mem::take(&mut self.pending));
                    self.passthrough = true;
                }
            }
            if ended {
                self.passthrough = false;
            }
        }
        out
    }

    /// Flush at stream completion. A
    /// truncated protocol line stays out of the display; its original bytes
    /// remain in the model response and persisted record.
    pub fn flush(&mut self) -> String {
        let out = self.drain_line(true);
        self.passthrough = false;
        out
    }

    /// A thinking/tool event can occur between fragments of one marker. Only
    /// finish a complete line here; keep incomplete syntax until more text or
    /// the actual end of the stream.
    pub fn flush_boundary(&mut self) -> String {
        if self.fence.is_some() || !self.pending.trim_end().ends_with("]]") {
            return String::new();
        }
        self.drain_line(false)
    }

    fn may_be_special_line(&self) -> bool {
        let Some(line) = unindented(&self.pending) else {
            return false;
        };
        let fence = line.starts_with('`') || line.starts_with('~');
        if self.fence.is_some() {
            return fence;
        }
        fence || marker_prefix(line)
    }

    fn drain_line(&mut self, final_line: bool) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let raw = std::mem::take(&mut self.pending);
        let line = raw.trim_end_matches(['\r', '\n']);
        let mut out = String::new();
        if let Some((character, count, tail)) = fence_header(line) {
            match self.fence {
                Some((open, length))
                    if open == character && count >= length && tail.trim().is_empty() =>
                {
                    self.fence = None;
                }
                None => self.fence = Some((character, count)),
                _ => {}
            }
        } else if self.fence.is_none() {
            if let Some(line) = unindented(line) {
                if let Some(projected) = project_marker(line.trim_end()) {
                    return projected;
                }
                if final_line && line.len() > 2 && marker_prefix(line) && !line.contains("]]") {
                    return out;
                }
            }
        }
        out.push_str(&raw);
        out
    }
}

pub fn research_display_markdown(text: &str) -> String {
    if !text.contains("[[") {
        return text.to_owned();
    }
    let mut projection = ResearchTextProjection::default();
    let mut out = projection.push_str(text);
    out.push_str(&projection.flush());
    out
}

fn unindented(line: &str) -> Option<&str> {
    let indent = line.bytes().take_while(|byte| *byte == b' ').count();
    (indent <= 3).then(|| &line[indent..])
}

fn marker_prefix(line: &str) -> bool {
    if line == "[" {
        return true;
    }
    let Some(tail) = line.strip_prefix("[[") else {
        return false;
    };
    MARKERS
        .iter()
        .any(|name| name.starts_with(tail) || tail.starts_with(name))
}

fn fence_header(line: &str) -> Option<(u8, usize, &str)> {
    let line = unindented(line)?;
    let character = *line.as_bytes().first()?;
    if !matches!(character, b'`' | b'~') {
        return None;
    }
    let count = line.bytes().take_while(|byte| *byte == character).count();
    (count >= 3).then(|| (character, count, &line[count..]))
}

fn project_marker(line: &str) -> Option<String> {
    let (kind, payload) = line
        .strip_prefix("[[")?
        .strip_suffix("]]")?
        .split_once(':')?;
    let parts: Vec<_> = payload.split('|').map(str::trim).collect();
    let mut text = String::new();
    match kind {
        "PHASE" if PHASES.contains(&payload) => {}
        "CITATION" if parts.len() == 4 => {
            let number = parts[0].strip_prefix("cit_")?;
            if number.is_empty()
                || !number.bytes().all(|byte| byte.is_ascii_digit())
                || !["high", "medium", "low"].contains(&parts[1])
                || !["true", "false"].contains(&parts[2])
                || !web_url(parts[3])
            {
                return None;
            }
        }
        "SUBQ" if parts.len() >= 3 && parts.iter().all(|part| !part.is_empty()) => {
            let title = parts[1..parts.len() - 1].join("|");
            let title = title
                .replace('\\', "\\\\")
                .replace('*', "\\*")
                .replace('[', "\\[")
                .replace(']', "\\]");
            text = format!("\n\n- **{title}**\n");
        }
        "VERDICT" if parts.len() == 3 && !parts[0].is_empty() => {
            let confidence = parts[2].parse::<f64>().ok()?;
            if !["DECIDED", "CONTESTED", "GAP", "TENTATIVE"].contains(&parts[1])
                || !(0.0..=1.0).contains(&confidence)
            {
                return None;
            }
        }
        _ => return None,
    }
    Some(text)
}

fn web_url(url: &str) -> bool {
    let Some(rest) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
    else {
        return false;
    };
    !rest.is_empty()
        && !rest.starts_with('/')
        && !url
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOURCE: &str =
        "[[CITATION:cit_001|high|false|https://proceedings.mlr.press/v119/guu20a.html]]";

    #[test]
    fn hides_the_reported_citation_batch_instead_of_rendering_a_number_index() {
        let mut raw =
            format!("{SOURCE}\n[[CITATION:cit_002|medium|true|https://example.org/paper]]\n");
        for index in 3..=33 {
            raw.push_str(&format!(
                "[[CITATION:cit_{index:03}|high|false|https://example.org/paper-{index}]]\n"
            ));
        }
        raw.push_str("\n[[PHASE:phase-3-debate-r1]]\n");
        let shown = research_display_markdown(&raw);
        assert_eq!(shown.trim(), "");
        assert_eq!(raw.matches("[[CITATION:").count(), 33);
    }

    #[test]
    fn every_utf8_split_has_the_same_projection_as_history() {
        let raw = format!("正在登记来源\n{SOURCE}\n[[SUBQ:q1|研究问题|root]]\n[[VERDICT:q1|DECIDED|0.85]]\n````text\n{SOURCE}\n```\n````\n继续研究");
        let expected = research_display_markdown(&raw);
        for split in (0..=raw.len()).filter(|index| raw.is_char_boundary(*index)) {
            let mut projector = ResearchTextProjection::default();
            let mut shown = projector.push_str(&raw[..split]);
            shown.push_str(&projector.push_str(&raw[split..]));
            shown.push_str(&projector.flush());
            assert_eq!(shown, expected, "split at {split}");
        }
        let mut projector = ResearchTextProjection::default();
        let mut shown = String::new();
        for character in raw.chars() {
            shown.push_str(&projector.push_str(&character.to_string()));
        }
        shown.push_str(&projector.flush());
        assert_eq!(shown, expected);
    }

    #[test]
    fn releases_prose_immediately_and_holds_split_markers() {
        let mut projector = ResearchTextProjection::default();
        assert_eq!(
            projector.push_str("normal streaming prose"),
            "normal streaming prose"
        );
        assert_eq!(projector.push_str("\n[[CITA"), "\n");
        assert_eq!(projector.flush_boundary(), "");
        assert_eq!(
            projector.push_str("TION:cit_001|high|false|https://example.org"),
            ""
        );
        assert!(!projector.push_str("]]\n").contains("CITATION"));
        assert!(!projector.flush().contains("CITATION"));
    }

    #[test]
    fn preserves_examples_code_unknown_markers_and_invalid_payloads() {
        for raw in [
            format!("```text\n{SOURCE}\n```\n"),
            format!("~~~~md\n{SOURCE}\n~~~\n{SOURCE}\n~~~~\n"),
            format!("    {SOURCE}\n"),
            format!("Example: {SOURCE}\n"),
            "[[CITATION:cit_001|high|false|javascript:alert(1)]]\n".into(),
            "[[PHASE:future-phase]]\n".into(),
            "[[VERDICT:q1|DECIDED|NaN]]\n".into(),
            "[".into(),
            "[[".into(),
        ] {
            assert_eq!(research_display_markdown(&raw), raw);
        }
    }

    #[test]
    fn flushes_complete_markers_without_a_newline_and_hides_interrupted_ones() {
        assert_eq!(research_display_markdown(SOURCE), "");
        assert_eq!(research_display_markdown("[[CITATION:cit_001|high|"), "");
        assert_eq!(research_display_markdown("[[PHASE:phase-3-"), "");
        assert_eq!(
            research_display_markdown("[[other syntax"),
            "[[other syntax"
        );
    }

    #[test]
    fn preserves_prose_and_authored_links_around_hidden_metadata() {
        let raw = format!("来源已登记\n{SOURCE}\n研究结论见[原文](https://example.org/paper)，引用 [1](https://example.org/source)\n");
        assert_eq!(research_display_markdown(&raw), "来源已登记\n研究结论见[原文](https://example.org/paper)，引用 [1](https://example.org/source)\n");
    }
}
