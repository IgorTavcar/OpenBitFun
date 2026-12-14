//! Pure OCR matching and screenshot-coordinate projection; no OS calls.
use super::screen_ocr::OcrTextMatch;
use openbitfun_agent_tools::computer_use_host::ComputerScreenshot;

/// Normalize for substring / fuzzy matching. Strips **all** Unicode whitespace so that
/// Vision output like `"尉 怡 青"` or `"尉怡 青"` still matches query `"尉怡青"` (CJK UIs often
/// insert spaces between glyphs). Latin phrases become `"helloworld"`-style; substring checks
/// remain meaningful for short tokens.
pub(super) fn normalize_for_match(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
}

/// Levenshtein distance on Unicode scalar values (not UTF-8 bytes).
pub(super) fn levenshtein_chars(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let n = a.len();
    let m = b.len();
    if n == 0 {
        return m;
    }
    if m == 0 {
        return n;
    }
    let mut prev: Vec<usize> = (0..=m).collect();
    let mut curr = vec![0usize; m + 1];
    for (i, a_ch) in a.iter().enumerate().take(n) {
        curr[0] = i + 1;
        for j in 0..m {
            let cost = usize::from(*a_ch != b[j]);
            curr[j + 1] = (prev[j] + cost).min(prev[j + 1] + 1).min(curr[j] + 1);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[m]
}

/// Max allowed edit distance for fuzzy OCR match (Vision mis-reads one CJK glyph, etc.).
fn fuzzy_max_distance(query_len_chars: usize) -> usize {
    match query_len_chars {
        0 => 0,
        1 => 0,
        2..=4 => 1,
        5..=8 => 2,
        _ => 3,
    }
}

pub(super) fn fuzzy_text_matches_query(ocr_text: &str, query: &str) -> bool {
    let t = normalize_for_match(ocr_text);
    let q = normalize_for_match(query);
    if q.is_empty() {
        return false;
    }
    if t.contains(&q) {
        return true;
    }
    let ql = q.chars().count();
    let dist = levenshtein_chars(&t, &q);
    dist <= fuzzy_max_distance(ql)
}

#[cfg(test)]
mod ocr_match_tests {
    use super::*;

    #[test]
    fn normalize_strips_whitespace_for_cjk_substring() {
        let q = normalize_for_match("尉怡青");
        assert!(normalize_for_match("尉 怡 青").contains(&q));
        assert!(normalize_for_match(" 尉怡 青 ").contains(&q));
    }

    #[test]
    fn fuzzy_one_glyph_substitution_three_chars() {
        assert!(fuzzy_text_matches_query("卫怡青", "尉怡青"));
    }

    #[test]
    fn levenshtein_ascii() {
        assert_eq!(levenshtein_chars("cat", "cats"), 1);
    }

    fn shot() -> ComputerScreenshot {
        serde_json::from_value(serde_json::json!({
            "bytes":[], "mime_type":"image/jpeg", "image_width":1000, "image_height":800,
            "native_width":2000, "native_height":1600, "display_origin_x":-1000, "display_origin_y":0,
            "vision_scale":0.5,
            "image_content_rect":{"left":100,"top":80,"width":800,"height":640},
            "image_global_bounds":{"left":-500.0,"top":100.0,"width":400.0,"height":320.0}
        })).unwrap()
    }

    #[test]
    fn tsv_read_all_preserves_unrelated_lines_and_projects_bounds() {
        let tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n\
5\t1\t1\t1\t1\t1\t300\t240\t40\t40\t90\tSave\n\
5\t1\t1\t1\t1\t2\t350\t240\t50\t40\t80\treport\n\
5\t1\t1\t1\t2\t1\t300\t340\t100\t40\t95\tCancel\n\
5\t1\t1\t1\t3\t1\tNaN\t340\t100\t40\t95\tinvalid\n";
        let lines = tesseract_lines_from_tsv(&shot(), tsv);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "Save report");
        assert_eq!(lines[1].text, "Cancel");
        assert_eq!((lines[0].center_x, lines[0].center_y), (-375.0, 190.0));
        assert!((lines[0].confidence - 0.85).abs() < 0.001);
        assert!(tesseract_lines_from_tsv(&shot(), "").is_empty());
    }

    #[test]
    fn cropped_retina_ocr_uses_global_bounds_and_content_padding() {
        let m = image_box_to_global_match(&shot(), "Save".into(), 0.9, 300.0, 240.0, 100.0, 40.0)
            .unwrap();
        assert_eq!((m.center_x, m.center_y), (-375.0, 190.0));
        assert_eq!((m.bounds_width, m.bounds_height), (50.0, 20.0));
    }

    #[test]
    fn ranks_exact_before_fuzzy_and_rejects_blank_queries_and_invalid_hits() {
        let exact =
            image_box_to_global_match(&shot(), "保存".into(), 0.6, 300.0, 240.0, 100.0, 40.0)
                .unwrap();
        let mut fuzzy = exact.clone();
        fuzzy.text = "保有".into();
        fuzzy.confidence = 0.99;
        let mut invalid = exact.clone();
        invalid.center_x = f64::NAN;
        let out = filter_and_rank("保存", vec![fuzzy, invalid, exact]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].text, "保存");
        assert!(filter_and_rank("  ", out).is_empty());
    }

    #[test]
    fn rejects_padding_only_hits_and_invalid_mapping_but_keeps_legacy_raw_shots() {
        assert!(image_box_to_global_match(
            &shot(),
            "frame label".into(),
            0.9,
            0.0,
            0.0,
            50.0,
            40.0
        )
        .is_none());
        let mut invalid = shot();
        invalid.image_content_rect.as_mut().unwrap().width = 0;
        assert!(
            image_box_to_global_match(&invalid, "Save".into(), 0.9, 300.0, 240.0, 100.0, 40.0)
                .is_none()
        );
        let mut legacy = shot();
        legacy.image_global_bounds = None;
        let hit = image_box_to_global_match(&legacy, "Save".into(), 0.9, 300.0, 240.0, 100.0, 40.0)
            .unwrap();
        assert_eq!((hit.center_x, hit.center_y), (-375.0, 450.0));
    }

    #[test]
    fn multi_word_span_matching_computes_tight_union_bounds_for_english_and_cjk() {
        let tsv = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n\
5\t1\t1\t1\t1\t1\t200\t240\t60\t40\t90\tClick\n\
5\t1\t1\t1\t1\t2\t300\t240\t40\t40\t92\tSave\n\
5\t1\t1\t1\t1\t3\t350\t240\t50\t40\t88\treport\n\
5\t1\t1\t1\t1\t4\t420\t240\t40\t40\t90\tnow\n\
5\t1\t1\t1\t2\t1\t300\t340\t30\t40\t95\t保\n\
5\t1\t1\t1\t2\t2\t335\t340\t30\t40\t91\t存\n";
        let word_lines = tesseract_word_lines_from_tsv(tsv);
        let hits = find_line_and_span_matches(&shot(), &word_lines, "Save report");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].text, "Save report");
        // Tight union of Save (300..340) + report (350..400) => 300..400, NOT Click..now!
        assert_eq!((hits[0].center_x, hits[0].center_y), (-375.0, 190.0));
        assert_eq!((hits[0].bounds_width, hits[0].bounds_height), (50.0, 20.0));

        // CJK split across two OCR words still matches "保存" tightly.
        let cjk = find_line_and_span_matches(&shot(), &word_lines, "保存");
        assert_eq!(cjk.len(), 1);
        assert_eq!(cjk[0].text, "保 存");
    }

    #[test]
    fn utf16_substring_range_handles_spaces_case_and_surrogates() {
        assert_eq!(
            find_utf16_substring_range("Click Save Report now", "save report"),
            Some((6, 11))
        );
        // CJK with spaces between glyphs
        assert_eq!(
            find_utf16_substring_range("请点击 确 定 按钮", "确定"),
            Some((4, 3))
        );
        // Surrogate pair '😀' occupies 2 UTF-16 code units before "OK".
        assert_eq!(find_utf16_substring_range("😀 OK!", "ok"), Some((3, 2)));
        assert_eq!(find_utf16_substring_range("abc", "xyz"), None);
    }
}

fn rank_matches(mut matches: Vec<OcrTextMatch>, query: &str) -> Vec<OcrTextMatch> {
    let normalized_query = normalize_for_match(query);
    matches.sort_by(|a, b| compare_match(a, b, &normalized_query));
    matches
}

fn compare_match(a: &OcrTextMatch, b: &OcrTextMatch, normalized_query: &str) -> std::cmp::Ordering {
    let sa = match_score(a, normalized_query);
    let sb = match_score(b, normalized_query);
    sb.cmp(&sa)
        .then_with(|| {
            b.confidence
                .partial_cmp(&a.confidence)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| {
            let da = normalized_len_delta(&a.text, normalized_query);
            let db = normalized_len_delta(&b.text, normalized_query);
            da.cmp(&db)
        })
}

fn match_score(m: &OcrTextMatch, normalized_query: &str) -> i32 {
    let text = normalize_for_match(&m.text);
    if text == normalized_query {
        4
    } else if text.starts_with(normalized_query) {
        3
    } else if text.contains(normalized_query) {
        2
    } else {
        1
    }
}

fn normalized_len_delta(text: &str, normalized_query: &str) -> usize {
    let l = normalize_for_match(text).chars().count();
    let q = normalized_query.chars().count();
    l.abs_diff(q)
}

pub(super) fn filter_and_rank(query: &str, raw_matches: Vec<OcrTextMatch>) -> Vec<OcrTextMatch> {
    let normalized_query = normalize_for_match(query);
    if normalized_query.is_empty() {
        return Vec::new();
    }
    let filtered = raw_matches
        .into_iter()
        .filter(|m| {
            let t = normalize_for_match(&m.text);
            m.confidence.is_finite()
                && (0.0..=1.0).contains(&m.confidence)
                && [
                    m.center_x,
                    m.center_y,
                    m.bounds_left,
                    m.bounds_top,
                    m.bounds_width,
                    m.bounds_height,
                ]
                .iter()
                .all(|v| v.is_finite())
                && m.bounds_width > 0.0
                && m.bounds_height > 0.0
                && !t.is_empty()
                && (t.contains(&normalized_query) || fuzzy_text_matches_query(&m.text, query))
        })
        .collect::<Vec<_>>();
    rank_matches(filtered, query)
}

pub(super) fn image_content_rect_or_full(shot: &ComputerScreenshot) -> (u32, u32, u32, u32) {
    if let Some(rect) = &shot.image_content_rect {
        (rect.left, rect.top, rect.width, rect.height)
    } else {
        (0, 0, shot.image_width, shot.image_height)
    }
}

/// Map a rectangle in **full JPEG pixel space** (top-left origin) to global pointer coordinates.
/// Uses `image_content_rect`: only the inner content area maps linearly to `native_width` × `native_height`.
pub(super) fn image_box_to_global_match(
    shot: &ComputerScreenshot,
    text: String,
    confidence: f32,
    local_left: f64,
    local_top: f64,
    width: f64,
    height: f64,
) -> Option<OcrTextMatch> {
    let (cl, ct, cw, ch) = image_content_rect_or_full(shot);
    if cw == 0
        || ch == 0
        || cl.checked_add(cw)? > shot.image_width
        || ct.checked_add(ch)? > shot.image_height
        || ![local_left, local_top, width, height]
            .iter()
            .all(|v| v.is_finite())
        || width <= 0.0
        || height <= 0.0
    {
        return None;
    }
    let cw = cw as f64;
    let ch = ch as f64;
    let cl = cl as f64;
    let ct = ct as f64;
    let left = local_left.max(cl);
    let top = local_top.max(ct);
    let right = (local_left + width).min(cl + cw);
    let bottom = (local_top + height).min(ct + ch);
    if right <= left || bottom <= top {
        return None;
    }
    let rel_x = left - cl;
    let rel_y = top - ct;
    // Modern captures carry the authoritative pointer-space crop bounds.
    // Keep the historical origin/span interpretation for older raw OCR shots.
    let (ox, oy, nw, nh) = shot
        .image_global_bounds
        .as_ref()
        .map(|b| (b.left, b.top, b.width, b.height))
        .unwrap_or((
            shot.display_origin_x as f64,
            shot.display_origin_y as f64,
            shot.native_width as f64,
            shot.native_height as f64,
        ));
    if ![ox, oy, nw, nh].iter().all(|v| v.is_finite()) || nw <= 0.0 || nh <= 0.0 {
        return None;
    }
    let global_left = ox + (rel_x / cw) * nw;
    let global_top = oy + (rel_y / ch) * nh;
    let global_width = ((right - left) / cw) * nw;
    let global_height = ((bottom - top) / ch) * nh;
    let center_x = global_left + global_width / 2.0;
    let center_y = global_top + global_height / 2.0;
    Some(OcrTextMatch {
        text,
        confidence,
        center_x,
        center_y,
        bounds_left: global_left,
        bounds_top: global_top,
        bounds_width: global_width,
        bounds_height: global_height,
    })
}

/// One recognized word in **image pixel** space (top-left origin), used by
/// Windows WinRT OCR and Linux Tesseract TSV to support both single-word and
/// contiguous multi-word phrase matching with tight union bounding boxes.
#[derive(Debug, Clone)]
pub(super) struct OcrWordBox {
    pub text: String,
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
    pub confidence: f32,
}

/// Find the tightest UTF-16 `(location, length)` range matching `query` inside
/// `text`, stripping whitespace and matching case-insensitively so CJK UIs
/// with interspersed spaces (e.g. `"保 存"`) still map accurately to the phrase
/// span inside a wider recognized line.
pub(super) fn find_utf16_substring_range(text: &str, query: &str) -> Option<(usize, usize)> {
    let q_norm = normalize_for_match(query);
    if q_norm.is_empty() {
        return None;
    }
    let mut norm_chars = String::with_capacity(text.len());
    // For each char in `norm_chars`, record its original UTF-16 (start, end) offsets.
    let mut utf16_spans: Vec<(usize, usize)> = Vec::new();
    let mut utf16_pos = 0usize;
    for ch in text.chars() {
        let len16 = ch.len_utf16();
        let start16 = utf16_pos;
        let end16 = utf16_pos + len16;
        utf16_pos = end16;
        if ch.is_whitespace() {
            continue;
        }
        for lower in ch.to_lowercase() {
            norm_chars.push(lower);
            utf16_spans.push((start16, end16));
        }
    }
    let byte_idx = norm_chars.find(&q_norm)?;
    let start_char = norm_chars[..byte_idx].chars().count();
    let q_chars = q_norm.chars().count();
    if q_chars == 0 || start_char + q_chars > utf16_spans.len() {
        return None;
    }
    let loc = utf16_spans[start_char].0;
    let end = utf16_spans[start_char + q_chars - 1].1;
    (end > loc).then_some((loc, end - loc))
}

/// Match `query` against lines of OCR word boxes (single words, contiguous
/// multi-word spans with tight union bounding boxes, and full-line fuzzy
/// fallbacks), then project and rank matches identically across platforms.
pub(super) fn find_line_and_span_matches(
    shot: &ComputerScreenshot,
    lines: &[Vec<OcrWordBox>],
    query: &str,
) -> Vec<OcrTextMatch> {
    let nq = normalize_for_match(query);
    if nq.is_empty() {
        return Vec::new();
    }
    let q_words = query.split_whitespace().count().max(1);
    let max_span = (q_words + 4).clamp(6, 16);
    let mut candidates = Vec::new();

    for words in lines {
        if words.is_empty() {
            continue;
        }
        let mut exact_sub_hits = Vec::new();
        let mut fuzzy_hits = Vec::new();
        // Scan shortest spans first so tight phrases win over bloated supersets.
        let n = words.len();
        for span_len in 1..=n.min(max_span) {
            for start in 0..=(n - span_len) {
                let slice = &words[start..start + span_len];
                let joined = join_words(slice);
                let nt = normalize_for_match(&joined);
                if nt.is_empty() {
                    continue;
                }
                let is_sub = nt.contains(&nq);
                if is_sub {
                    // Avoid emitting a bloated span when a strict inner sub-span
                    // already contains the query (e.g. "Click Save report now" when
                    // "Save report" already matched).
                    if span_len > 1 {
                        let without_first = normalize_for_match(&join_words(&slice[1..]));
                        let without_last = normalize_for_match(&join_words(&slice[..span_len - 1]));
                        if without_first.contains(&nq) || without_last.contains(&nq) {
                            continue;
                        }
                    }
                    if let Some(hit) = word_slice_to_match(shot, slice, joined) {
                        exact_sub_hits.push(hit);
                    }
                } else if span_len == 1 && fuzzy_text_matches_query(&joined, query) {
                    if let Some(hit) = word_slice_to_match(shot, slice, joined) {
                        fuzzy_hits.push(hit);
                    }
                }
            }
        }
        if !exact_sub_hits.is_empty() {
            candidates.extend(exact_sub_hits);
        } else if !fuzzy_hits.is_empty() {
            candidates.extend(fuzzy_hits);
        } else if words.len() > 1 {
            // Full-line fuzzy fallback when no tight span matched.
            let joined = join_words(words);
            if fuzzy_text_matches_query(&joined, query) {
                if let Some(hit) = word_slice_to_match(shot, words, joined) {
                    candidates.push(hit);
                }
            }
        }
    }

    filter_and_rank(query, candidates)
}

fn join_words(words: &[OcrWordBox]) -> String {
    words
        .iter()
        .map(|w| w.text.trim())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn word_slice_to_match(
    shot: &ComputerScreenshot,
    words: &[OcrWordBox],
    text: String,
) -> Option<OcrTextMatch> {
    if words.is_empty() || text.trim().is_empty() {
        return None;
    }
    let mut left = f64::INFINITY;
    let mut top = f64::INFINITY;
    let mut right = f64::NEG_INFINITY;
    let mut bottom = f64::NEG_INFINITY;
    let mut conf_sum = 0.0f64;
    for w in words {
        if ![w.left, w.top, w.width, w.height]
            .iter()
            .all(|v| v.is_finite())
            || w.width <= 0.0
            || w.height <= 0.0
            || !w.confidence.is_finite()
        {
            return None;
        }
        left = left.min(w.left);
        top = top.min(w.top);
        right = right.max(w.left + w.width);
        bottom = bottom.max(w.top + w.height);
        conf_sum += f64::from(w.confidence.clamp(0.0, 1.0));
    }
    image_box_to_global_match(
        shot,
        text,
        (conf_sum / words.len() as f64) as f32,
        left,
        top,
        right - left,
        bottom - top,
    )
}

/// Parse Tesseract TSV level-5 word rows grouped by `(page, block, par, line)`
/// in reading order, usable for both full-line reading and multi-word span search
/// in a single OCR pass.
#[cfg(any(target_os = "linux", test))]
pub(super) fn tesseract_word_lines_from_tsv(tsv: &str) -> Vec<Vec<OcrWordBox>> {
    use std::collections::BTreeMap;
    let mut lines: BTreeMap<[u32; 4], Vec<OcrWordBox>> = BTreeMap::new();
    for row in tsv.lines() {
        let fields: Vec<&str> = row.splitn(12, '\t').collect();
        if fields.len() != 12 || fields[0] != "5" || fields[11].trim().is_empty() {
            continue;
        }
        let parsed: Option<Vec<f64>> = fields[6..11]
            .iter()
            .map(|field| field.parse::<f64>().ok())
            .collect();
        let Some(values) = parsed else {
            continue;
        };
        let (left, top, width, height, confidence) =
            (values[0], values[1], values[2], values[3], values[4]);
        if !values.iter().all(|value| value.is_finite())
            || width <= 0.0
            || height <= 0.0
            || !(0.0..=100.0).contains(&confidence)
        {
            continue;
        }
        let identity: Option<Vec<u32>> = fields[1..5]
            .iter()
            .map(|field| field.parse().ok())
            .collect();
        let Some(identity) = identity else {
            continue;
        };
        lines
            .entry([identity[0], identity[1], identity[2], identity[3]])
            .or_default()
            .push(OcrWordBox {
                text: fields[11].trim().to_owned(),
                left,
                top,
                width,
                height,
                confidence: (confidence / 100.0) as f32,
            });
    }
    lines.into_values().collect()
}

/// Tesseract TSV word rows include page/block/paragraph/line identity. Group
/// those words into complete lines without re-running OCR for each rectangle.
#[cfg(any(target_os = "linux", test))]
pub(super) fn tesseract_lines_from_tsv(shot: &ComputerScreenshot, tsv: &str) -> Vec<OcrTextMatch> {
    let mut output: Vec<_> = tesseract_word_lines_from_tsv(tsv)
        .into_iter()
        .filter_map(|words| {
            let joined = join_words(&words);
            word_slice_to_match(shot, &words, joined)
        })
        .collect();
    output.sort_by(|a, b| {
        a.bounds_top
            .total_cmp(&b.bounds_top)
            .then_with(|| a.bounds_left.total_cmp(&b.bounds_left))
    });
    output
}
