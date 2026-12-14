//! Portable, cross-platform incremental AX tree diffing (`ax-tree-diff-v1`).
//!
//! Inspired by DeepSeek Harness's `AXTreeDifference.swift`, adapted to work
//! identically across macOS AX, Windows UIA, and Linux AT-SPI without holding
//! OS-specific element handles in the diff engine:
//! - Preserves stable `[id]` addresses for surviving nodes across `show_diff`
//!   observations and returns a `display_id -> native_dense_idx` map so the
//!   host resolves every displayed `node_idx` safely without index drift.
//! - Uses `O(N log N)` Longest Increasing Subsequence (LIS) per parent group
//!   (scanning backwards for deterministic adjacent-swap tie breaking) to emit
//!   minimal `~` (updated), `+` (inserted, omitting anchors on contiguous
//!   subtrees), `>` (moved), and compressed `Removed element IDs:` patches.
//! - Automatically falls back to the full tree when options/scope differ, when
//!   either snapshot is truncated or has unreadable elements, or when the diff
//!   is not shorter than the full tree.

use openbitfun_agent_tools::computer_use::{AppStateReadOptions, AppStateSnapshot, AxNode};
use std::collections::{HashMap, HashSet};

/// Projection options that must match between consecutive observations to emit
/// an incremental diff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct AxTreeDiffOptionsKey {
    pub max_depth: u32,
    pub max_elements: Option<u32>,
    pub focus_window_only: bool,
    pub include_menus: bool,
    pub details: bool,
}

impl From<&AppStateReadOptions> for AxTreeDiffOptionsKey {
    fn from(opts: &AppStateReadOptions) -> Self {
        Self {
            max_depth: opts.max_depth,
            max_elements: opts.max_elements,
            focus_window_only: opts.focus_window_only,
            include_menus: opts.include_menus,
            details: opts.details,
        }
    }
}

#[derive(Debug, Clone)]
struct AxDiffLine {
    /// Published stable node ID (`[id]` in `tree_text` and `AxNode.idx`).
    id: u32,
    /// Native dense index from the observation that produced this line (only
    /// meaningful within the same observation; ignored across observations).
    native_idx: u32,
    /// Published stable ID of the nearest rendered ancestor (`None` for roots).
    parent_id: Option<u32>,
    /// Rendered indentation depth (number of 2-space indent levels).
    depth: usize,
    /// Rendered line body after `<indent>[<idx>] `.
    body: String,
    role: String,
    subrole: Option<String>,
    identifier: Option<String>,
    title: Option<String>,
    description: Option<String>,
    help: Option<String>,
    focused: bool,
    frame_global: Option<(f64, f64, f64, f64)>,
}

impl AxDiffLine {
    fn rendered(&self, anchor: &str) -> String {
        let indent = "  ".repeat(self.depth);
        format!("{indent}[{}{anchor}] {}", self.id, self.body)
    }

    fn strong_key(
        &self,
    ) -> (
        &str,
        Option<&str>,
        Option<&str>,
        Option<&str>,
        Option<&str>,
        Option<&str>,
    ) {
        (
            self.role.as_str(),
            self.subrole.as_deref(),
            self.identifier.as_deref(),
            self.title.as_deref(),
            self.description.as_deref(),
            self.help.as_deref(),
        )
    }
}

/// Baseline stored between observations of the same control scope and process.
#[derive(Debug, Clone)]
pub(crate) struct AxTreeBaseline {
    pid: i32,
    options: AxTreeDiffOptionsKey,
    observation_id: Option<String>,
    lines: Vec<AxDiffLine>,
    max_id: u32,
}

/// Outcome of applying incremental diffing to a freshly captured snapshot.
#[derive(Debug)]
pub(crate) struct AxTreeDiffOutcome {
    /// Baseline to store for the next observation (`None` when the current
    /// snapshot is truncated or has unreadable elements and must not serve as
    /// a diff baseline).
    pub next_baseline: Option<AxTreeBaseline>,
    /// Optional `display_stable_id -> native_dense_idx` lookup table when
    /// stable IDs were remapped for a diff. `None` means dense identity mapping.
    pub display_to_native: Option<HashMap<u32, u32>>,
}

/// Observe a freshly captured [`AppStateSnapshot`] against an optional prior
/// [`AxTreeBaseline`].
///
/// - When `show_diff` is `false`, `snapshot` is left intact as a full tree
///   (dense native IDs) and stored as the baseline for a future `show_diff` call
///   unless it is truncated or contains unreadable elements.
/// - When `show_diff` is `true` and a compatible baseline exists, computes the
///   LIS structural diff. If the diff is strictly shorter than the full tree
///   (or reports no change), mutates `snapshot` in place with stable IDs and
///   returns `display_to_native` for host-side `node_idx` resolution.
pub(crate) fn apply_ax_tree_diff(
    pid: i32,
    options: &AppStateReadOptions,
    previous: Option<&AxTreeBaseline>,
    snapshot: &mut AppStateSnapshot,
) -> AxTreeDiffOutcome {
    let options_key = AxTreeDiffOptionsKey::from(options);

    // Truncated or partially unreadable snapshots must never serve as diff
    // baselines or emit diffs against a baseline (exact dsh-cua rule).
    if snapshot.truncated || snapshot.has_unreadable_elements {
        snapshot.tree_diff_applied = false;
        snapshot.previous_observation_id = None;
        return AxTreeDiffOutcome {
            next_baseline: None,
            display_to_native: None,
        };
    }

    let (parsed_lines, trailing_notes) = parse_rendered_lines(&snapshot.tree_text, &snapshot.nodes);
    if parsed_lines.is_empty() {
        snapshot.tree_diff_applied = false;
        snapshot.previous_observation_id = None;
        return AxTreeDiffOutcome {
            next_baseline: None,
            display_to_native: None,
        };
    }

    let fresh_max_id = parsed_lines.iter().map(|l| l.id).max().unwrap_or(0);
    let fresh_baseline = AxTreeBaseline {
        pid,
        options: options_key,
        observation_id: snapshot.observation_id.clone(),
        lines: parsed_lines.clone(),
        max_id: fresh_max_id,
    };

    if !options.show_diff {
        snapshot.tree_diff_applied = false;
        snapshot.previous_observation_id = None;
        return AxTreeDiffOutcome {
            next_baseline: Some(fresh_baseline),
            display_to_native: None,
        };
    }

    let Some(prev) = previous.filter(|b| b.pid == pid && b.options == options_key) else {
        snapshot.tree_diff_applied = false;
        snapshot.previous_observation_id = None;
        return AxTreeDiffOutcome {
            next_baseline: Some(fresh_baseline),
            display_to_native: None,
        };
    };

    // Match current rendered lines to baseline lines.
    let matched_old_idx = match_lines(&prev.lines, &parsed_lines);

    // Assign stable IDs: matched lines inherit baseline ID; unmatched get fresh monotonic IDs.
    let mut next_id = prev.max_id.saturating_add(1);
    let mut new_lines = parsed_lines;
    let mut native_to_stable: HashMap<u32, u32> = HashMap::with_capacity(new_lines.len());
    for (i, line) in new_lines.iter_mut().enumerate() {
        let stable_id = match matched_old_idx[i] {
            Some(old_i) => prev.lines[old_i].id,
            None => {
                let id = next_id;
                next_id = next_id.saturating_add(1);
                id
            }
        };
        line.id = stable_id;
        native_to_stable.insert(line.native_idx, stable_id);
    }
    // Rewrite rendered parent IDs to stable IDs.
    for line in &mut new_lines {
        line.parent_id = line
            .parent_id
            .and_then(|native_p| native_to_stable.get(&native_p).copied());
    }

    // Compute longest retained sibling subsequence per parent group (O(N log N) LIS).
    let retained_ids = compute_retained_ids(&prev.lines, &new_lines);

    // Build patch lines in preorder.
    let prev_by_id: HashMap<u32, &AxDiffLine> = prev.lines.iter().map(|l| (l.id, l)).collect();
    let mut changes: Vec<String> = Vec::new();
    let mut last_child: HashMap<Option<u32>, u32> = HashMap::new();
    let mut insertion_path: Vec<(usize, u32)> = Vec::new();
    let mut surviving_ids: HashSet<u32> = HashSet::with_capacity(new_lines.len());

    for line in &new_lines {
        surviving_ids.insert(line.id);
        let before = prev_by_id.get(&line.id).copied();
        let prev_sibling = last_child.insert(line.parent_id, line.id);

        if !retained_ids.contains(&line.id) {
            let anchor = match prev_sibling {
                Some(sib) => format!(">{sib}"),
                None => match line.parent_id {
                    Some(pid_stable) => format!("^{pid_stable}"),
                    None => "^root".to_string(),
                },
            };

            if before.is_none() {
                while insertion_path.last().is_some_and(|(d, _)| *d > line.depth) {
                    insertion_path.pop();
                }
                let last = insertion_path.last().copied();
                let follows_sibling =
                    last.is_some_and(|(d, id)| d == line.depth && Some(id) == prev_sibling);
                let starts_children = last.is_some_and(|(d, id)| {
                    d + 1 == line.depth && Some(id) == line.parent_id && prev_sibling.is_none()
                });
                let continuation = follows_sibling || starts_children;
                if !continuation {
                    insertion_path.clear();
                } else if follows_sibling {
                    insertion_path.pop();
                }
                let anchor_str = if continuation { "" } else { anchor.as_str() };
                changes.push(format!("+{}", line.rendered(anchor_str)));
                insertion_path.push((line.depth, line.id));
            } else {
                changes.push(format!(">[{}]{anchor}", line.id));
                insertion_path.clear();
            }
        }

        if let Some(prev_line) = before {
            if prev_line.body != line.body {
                changes.push(format!("~{}", line.rendered("")));
                insertion_path.clear();
            }
        }
    }

    let mut deleted: Vec<u32> = prev
        .lines
        .iter()
        .filter(|l| !surviving_ids.contains(&l.id))
        .map(|l| l.id)
        .collect();
    deleted.sort_unstable();

    let target_suffix = snapshot
        .window_title
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .map(|t| format!(" for Window: {:?}", t))
        .unwrap_or_default();

    let no_changes = deleted.is_empty() && changes.is_empty();
    let mut delta = if no_changes {
        format!("There has been no change in the accessibility tree{target_suffix}.")
    } else {
        let mut out = Vec::with_capacity(changes.len() + 2);
        out.push(format!(
            "The following is a diff from the previous accessibility tree{target_suffix}."
        ));
        out.extend(changes);
        if !deleted.is_empty() {
            out.push(format!(
                "Removed element IDs: {}",
                format_id_ranges(&deleted)
            ));
        }
        out.join("\n")
    };

    if let Some(focused) = new_lines.iter().find(|l| l.focused) {
        delta.push_str(&format!(
            "\nThe focused UI element is [{}] {}",
            focused.id, focused.body
        ));
    }

    if !trailing_notes.is_empty() {
        delta.push('\n');
        delta.push_str(&trailing_notes.join("\n"));
    }

    // Automatic full-tree fallback if the diff is not smaller than the full
    // tree (except the no-change case, which is always compact and informative).
    if !no_changes && delta.len() >= snapshot.tree_text.len() {
        snapshot.tree_diff_applied = false;
        snapshot.previous_observation_id = None;
        return AxTreeDiffOutcome {
            next_baseline: Some(fresh_baseline),
            display_to_native: None,
        };
    }

    // Map any unrendered (compacted) nodes in `snapshot.nodes` to unique IDs
    // so `snapshot.nodes` remains completely self-consistent and every live
    // `display_id` resolves cleanly back to its native dense index.
    let mut display_to_native: HashMap<u32, u32> = HashMap::with_capacity(snapshot.nodes.len());
    for (&native_idx, &stable_id) in &native_to_stable {
        display_to_native.insert(stable_id, native_idx);
    }
    for node in &snapshot.nodes {
        if !native_to_stable.contains_key(&node.idx) {
            let id = next_id;
            next_id = next_id.saturating_add(1);
            native_to_stable.insert(node.idx, id);
            display_to_native.insert(id, node.idx);
        }
    }

    for node in &mut snapshot.nodes {
        if let Some(&stable_id) = native_to_stable.get(&node.idx) {
            node.idx = stable_id;
        }
        node.parent_idx = node
            .parent_idx
            .and_then(|p| native_to_stable.get(&p).copied());
    }

    snapshot.tree_text = delta;
    snapshot.tree_diff_applied = true;
    snapshot.previous_observation_id = prev.observation_id.clone();

    let max_id = new_lines
        .iter()
        .map(|l| l.id)
        .max()
        .unwrap_or(prev.max_id)
        .max(next_id.saturating_sub(1));

    let next_baseline = AxTreeBaseline {
        pid,
        options: options_key,
        observation_id: snapshot.observation_id.clone(),
        lines: new_lines,
        max_id,
    };

    AxTreeDiffOutcome {
        next_baseline: Some(next_baseline),
        display_to_native: Some(display_to_native),
    }
}

/// Parse `<indent>[<idx>] <body>` lines from `tree_text` and enrich each with
/// structural metadata from `nodes`. Any `[note] ...` lines are returned
/// separately so they remain visible on diff outputs.
fn parse_rendered_lines(tree_text: &str, nodes: &[AxNode]) -> (Vec<AxDiffLine>, Vec<String>) {
    let nodes_by_idx: HashMap<u32, &AxNode> = nodes.iter().map(|n| (n.idx, n)).collect();
    let mut lines = Vec::new();
    let mut notes = Vec::new();
    // Stack of (depth, native_idx) for reconstructing rendered parent links.
    let mut parent_stack: Vec<(usize, u32)> = Vec::new();

    for raw in tree_text.lines() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("[note]") {
            notes.push(trimmed.to_string());
            continue;
        }
        let Some((depth, idx, body)) = parse_node_line(raw) else {
            continue;
        };
        while parent_stack.last().is_some_and(|(d, _)| *d >= depth) {
            parent_stack.pop();
        }
        let parent_native = parent_stack.last().map(|(_, p)| *p);
        parent_stack.push((depth, idx));

        let node = nodes_by_idx.get(&idx).copied();
        lines.push(AxDiffLine {
            id: idx,
            native_idx: idx,
            parent_id: parent_native,
            depth,
            body: body.to_string(),
            role: node.map(|n| n.role.clone()).unwrap_or_default(),
            subrole: node.and_then(|n| n.subrole.clone()),
            identifier: node.and_then(|n| n.identifier.clone()),
            title: node.and_then(|n| n.title.clone()),
            description: node.and_then(|n| n.description.clone()),
            help: node.and_then(|n| n.help.clone()),
            focused: node.is_some_and(|n| n.focused),
            frame_global: node.and_then(|n| n.frame_global),
        });
    }

    (lines, notes)
}

fn parse_node_line(raw: &str) -> Option<(usize, u32, &str)> {
    let bytes = raw.as_bytes();
    let mut pos = 0usize;
    let mut spaces = 0usize;
    while pos < bytes.len() {
        match bytes[pos] {
            b' ' => {
                spaces += 1;
                pos += 1;
            }
            b'\t' => {
                spaces += 2;
                pos += 1;
            }
            _ => break,
        }
    }
    let rest = &raw[pos..];
    let after_open = rest.strip_prefix('[')?;
    let close = after_open.find(']')?;
    let idx: u32 = after_open[..close].parse().ok()?;
    let body = after_open[close + 1..].trim_start();
    Some((spaces / 2, idx, body))
}

/// Match lines in `after` to lines in `before`, returning `Some(old_index)` for
/// each surviving line in `after` and `None` for newly inserted lines.
fn match_lines(before: &[AxDiffLine], after: &[AxDiffLine]) -> Vec<Option<usize>> {
    let mut matched: Vec<Option<usize>> = vec![None; after.len()];
    let mut used_old: Vec<bool> = vec![false; before.len()];

    // Pass 1: Unique `(role, identifier)` matches anywhere in the tree.
    // This detects cross-parent moves cleanly.
    let mut old_by_ident: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    for (i, line) in before.iter().enumerate() {
        if let Some(ident) = line.identifier.as_deref().filter(|s| !s.is_empty()) {
            old_by_ident
                .entry((line.role.as_str(), ident))
                .or_default()
                .push(i);
        }
    }
    let mut new_by_ident: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
    for (j, line) in after.iter().enumerate() {
        if let Some(ident) = line.identifier.as_deref().filter(|s| !s.is_empty()) {
            new_by_ident
                .entry((line.role.as_str(), ident))
                .or_default()
                .push(j);
        }
    }
    for (key, new_indices) in &new_by_ident {
        if new_indices.len() == 1 {
            if let Some(old_indices) = old_by_ident.get(key) {
                if old_indices.len() == 1 {
                    let old_i = old_indices[0];
                    let new_j = new_indices[0];
                    matched[new_j] = Some(old_i);
                    used_old[old_i] = true;
                }
            }
        }
    }

    // Group baseline children by their published parent ID.
    let mut old_children_by_parent: HashMap<Option<u32>, Vec<usize>> = HashMap::new();
    for (i, line) in before.iter().enumerate() {
        old_children_by_parent
            .entry(line.parent_id)
            .or_default()
            .push(i);
    }

    // Group current children by their rendered native parent index, preserving
    // preorder so parent matches are established before visiting their children.
    let mut new_children_by_parent: HashMap<Option<u32>, Vec<usize>> = HashMap::new();
    let mut parent_order: Vec<Option<u32>> = Vec::new();
    let mut seen_parents: HashSet<Option<u32>> = HashSet::new();
    for (j, line) in after.iter().enumerate() {
        if seen_parents.insert(line.parent_id) {
            parent_order.push(line.parent_id);
        }
        new_children_by_parent
            .entry(line.parent_id)
            .or_default()
            .push(j);
    }

    // Map `after` native_idx -> `after` array index so we can look up matched parent.
    let new_idx_to_pos: HashMap<u32, usize> = after
        .iter()
        .enumerate()
        .map(|(j, l)| (l.native_idx, j))
        .collect();

    for new_parent_native in parent_order {
        // Resolve the corresponding baseline parent stable ID.
        let old_parent_id: Option<Option<u32>> = match new_parent_native {
            None => Some(None),
            Some(native_p) => new_idx_to_pos
                .get(&native_p)
                .and_then(|&p_pos| matched[p_pos])
                .map(|old_p_pos| Some(before[old_p_pos].id)),
        };
        let Some(old_parent_key) = old_parent_id else {
            continue;
        };
        let Some(old_sibs) = old_children_by_parent.get(&old_parent_key) else {
            continue;
        };
        let new_sibs = &new_children_by_parent[&new_parent_native];

        // Pass 2: Match unmatched siblings with identical strong structural key
        // `(role, subrole, identifier, title, description, help)` in order.
        let mut old_buckets: HashMap<_, Vec<usize>> = HashMap::new();
        for &old_i in old_sibs {
            if !used_old[old_i] {
                old_buckets
                    .entry(before[old_i].strong_key())
                    .or_default()
                    .push(old_i);
            }
        }
        let mut bucket_cursor: HashMap<_, usize> = HashMap::new();
        for &new_j in new_sibs {
            if matched[new_j].is_some() {
                continue;
            }
            let key = after[new_j].strong_key();
            if let Some(candidates) = old_buckets.get(&key) {
                let cursor = bucket_cursor.entry(key).or_insert(0);
                if *cursor < candidates.len() {
                    let old_i = candidates[*cursor];
                    *cursor += 1;
                    matched[new_j] = Some(old_i);
                    used_old[old_i] = true;
                }
            }
        }

        // Pass 3: Match in-place updates (e.g. a label or text field value
        // changed while its parent, role/subrole, and slot/geometry stayed).
        let remaining_old: Vec<(usize, usize)> = old_sibs
            .iter()
            .enumerate()
            .filter(|(_, &oi)| !used_old[oi])
            .map(|(slot, &oi)| (slot, oi))
            .collect();
        let remaining_new: Vec<(usize, usize)> = new_sibs
            .iter()
            .enumerate()
            .filter(|(_, &nj)| matched[nj].is_none())
            .map(|(slot, &nj)| (slot, nj))
            .collect();

        if !remaining_old.is_empty() && !remaining_new.is_empty() {
            for (new_slot, new_j) in &remaining_new {
                let new_line = &after[*new_j];
                // Prefer exact sibling slot + same (role, subrole), or same
                // (role, subrole) with overlapping frame / sole candidate.
                let same_role_candidates: Vec<(usize, usize)> = remaining_old
                    .iter()
                    .copied()
                    .filter(|(_, oi)| {
                        !used_old[*oi]
                            && before[*oi].role == new_line.role
                            && before[*oi].subrole == new_line.subrole
                    })
                    .collect();
                let picked = same_role_candidates
                    .iter()
                    .copied()
                    .find(|(old_slot, _)| old_slot == new_slot)
                    .or_else(|| {
                        same_role_candidates.iter().copied().find(|(_, oi)| {
                            frames_close(before[*oi].frame_global, new_line.frame_global)
                        })
                    })
                    .or_else(|| {
                        if same_role_candidates.len() == 1
                            && remaining_new
                                .iter()
                                .filter(|(_, nj)| {
                                    after[*nj].role == new_line.role
                                        && after[*nj].subrole == new_line.subrole
                                })
                                .count()
                                == 1
                        {
                            Some(same_role_candidates[0])
                        } else {
                            None
                        }
                    });
                if let Some((_, old_i)) = picked {
                    matched[*new_j] = Some(old_i);
                    used_old[old_i] = true;
                }
            }
        }
    }

    matched
}

fn frames_close(a: Option<(f64, f64, f64, f64)>, b: Option<(f64, f64, f64, f64)>) -> bool {
    match (a, b) {
        (Some((ax, ay, aw, ah)), Some((bx, by, bw, bh))) => {
            (ax - bx).abs() <= 4.0
                && (ay - by).abs() <= 4.0
                && (aw - bw).abs() <= 8.0
                && (ah - bh).abs() <= 8.0
        }
        _ => false,
    }
}

/// Retain a longest ordered subsequence of each parent's surviving children
/// (O(N log N) LIS, exact port of `AXTreeDifference.swift::matches`).
fn compute_retained_ids(before: &[AxDiffLine], after: &[AxDiffLine]) -> HashSet<u32> {
    let old_pos: HashMap<u32, (usize, Option<u32>)> = before
        .iter()
        .enumerate()
        .map(|(offset, line)| (line.id, (offset, line.parent_id)))
        .collect();

    let mut by_parent: HashMap<Option<u32>, Vec<&AxDiffLine>> = HashMap::new();
    for line in after {
        by_parent.entry(line.parent_id).or_default().push(line);
    }

    let mut retained = HashSet::new();
    for siblings in by_parent.values() {
        let mut tails: Vec<(isize, usize)> = Vec::new();
        let mut predecessor: Vec<Option<usize>> = vec![None; siblings.len()];

        // Traverse backwards with negated old offset so an adjacent swap keeps
        // the first element in the new order stationary.
        for i in (0..siblings.len()).rev() {
            let line = siblings[i];
            let Some(&(offset, old_parent)) = old_pos.get(&line.id) else {
                continue;
            };
            if old_parent != line.parent_id {
                continue;
            }
            let position = -(offset as isize);
            let mut lo = 0usize;
            let mut hi = tails.len();
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                if tails[mid].0 < position {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            if lo > 0 {
                predecessor[i] = Some(tails[lo - 1].1);
            }
            if lo == tails.len() {
                tails.push((position, i));
            } else {
                tails[lo] = (position, i);
            }
        }

        let mut cur = tails.last().map(|&(_, idx)| idx);
        while let Some(idx) = cur {
            retained.insert(siblings[idx].id);
            cur = predecessor[idx];
        }
    }

    retained
}

fn format_id_ranges(sorted: &[u32]) -> String {
    let mut parts = Vec::new();
    let mut i = 0;
    while i < sorted.len() {
        let first = sorted[i];
        while i + 1 < sorted.len() && sorted[i + 1] == sorted[i].saturating_add(1) {
            i += 1;
        }
        if first == sorted[i] {
            parts.push(first.to_string());
        } else {
            parts.push(format!("{first}-{}", sorted[i]));
        }
        i += 1;
    }
    parts.join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_agent_tools::computer_use::AppInfo;

    fn node(idx: u32, parent: Option<u32>, role: &str, title: Option<&str>) -> AxNode {
        AxNode {
            idx,
            parent_idx: parent,
            role: role.to_string(),
            title: title.map(str::to_string),
            value: None,
            description: None,
            identifier: None,
            enabled: true,
            focused: false,
            selected: None,
            frame_global: None,
            actions: Vec::new(),
            role_description: None,
            subrole: None,
            help: None,
            url: None,
            expanded: None,
        }
    }

    fn snap(obs_id: &str, nodes: Vec<AxNode>, tree_text: &str) -> AppStateSnapshot {
        AppStateSnapshot {
            observation_id: Some(obs_id.to_string()),
            app: AppInfo {
                name: "Demo".to_string(),
                bundle_id: None,
                pid: Some(42),
                running: true,
                last_used_ms: None,
                launch_count: 0,
            },
            window_title: Some("Main".to_string()),
            tree_text: tree_text.to_string(),
            nodes,
            digest: "d".to_string(),
            captured_at_ms: 1,
            screenshot: None,
            loop_warning: None,
            truncated: false,
            has_unreadable_elements: false,
            tree_diff_applied: false,
            previous_observation_id: None,
            external_activity_notice: None,
        }
    }

    fn base_snapshot() -> AppStateSnapshot {
        let mut search = node(3, Some(1), "AXTextField", Some("Search"));
        search.value = Some("".into());
        search.focused = true;
        let nodes = vec![
            node(0, None, "AXApplication", Some("Demo")),
            node(1, Some(0), "AXWindow", Some("Main")),
            node(2, Some(1), "AXButton", Some("Compose")),
            search,
            node(4, Some(1), "AXButton", Some("Send")),
            node(5, Some(1), "AXButton", Some("Archive")),
            node(6, Some(1), "AXButton", Some("Delete")),
            node(7, Some(1), "AXButton", Some("Refresh")),
        ];
        let text = "\
[0] AXApplication title=\"Demo\"
  [1] AXWindow title=\"Main\"
    [2] AXButton title=\"Compose\"
    [3] AXTextField title=\"Search\" value=\"\" [focused]
    [4] AXButton title=\"Send\"
    [5] AXButton title=\"Archive\"
    [6] AXButton title=\"Delete\"
    [7] AXButton title=\"Refresh\"
";
        snap("obs_1", nodes, text)
    }

    #[test]
    fn unchanged_tree_emits_compact_no_change_notice_with_focus() {
        let opts_full = AppStateReadOptions::default();
        let mut first = base_snapshot();
        let out1 = apply_ax_tree_diff(42, &opts_full, None, &mut first);
        assert!(!first.tree_diff_applied);
        assert!(out1.display_to_native.is_none());
        let baseline = out1.next_baseline.expect("baseline saved");

        let opts_diff = AppStateReadOptions {
            show_diff: true,
            ..Default::default()
        };
        let mut second = base_snapshot();
        second.observation_id = Some("obs_2".into());
        let out2 = apply_ax_tree_diff(42, &opts_diff, Some(&baseline), &mut second);
        assert!(second.tree_diff_applied);
        assert_eq!(second.previous_observation_id.as_deref(), Some("obs_1"));
        assert!(second.tree_text.contains("There has been no change"));
        assert!(second.tree_text.contains("focused UI element is [3]"));
        assert!(out2.display_to_native.is_some());
    }

    #[test]
    fn insertion_before_siblings_preserves_stable_ids_and_maps_to_native_indices() {
        let opts_full = AppStateReadOptions::default();
        let mut first = base_snapshot();
        let baseline = apply_ax_tree_diff(42, &opts_full, None, &mut first)
            .next_baseline
            .unwrap();

        // Insert a banner BEFORE Compose (native indices shift by +1 for Compose..Refresh!).
        let mut search = node(4, Some(1), "AXTextField", Some("Search"));
        search.value = Some("hello".into());
        search.focused = true;
        let nodes = vec![
            node(0, None, "AXApplication", Some("Demo")),
            node(1, Some(0), "AXWindow", Some("Main")),
            node(2, Some(1), "AXStaticText", Some("Draft saved")),
            node(3, Some(1), "AXButton", Some("Compose")),
            search,
            node(5, Some(1), "AXButton", Some("Send")),
            node(6, Some(1), "AXButton", Some("Archive")),
            node(7, Some(1), "AXButton", Some("Delete")),
            node(8, Some(1), "AXButton", Some("Refresh")),
        ];
        let text = "\
[0] AXApplication title=\"Demo\"
  [1] AXWindow title=\"Main\"
    [2] AXStaticText title=\"Draft saved\"
    [3] AXButton title=\"Compose\"
    [4] AXTextField title=\"Search\" value=\"hello\" [focused]
    [5] AXButton title=\"Send\"
    [6] AXButton title=\"Archive\"
    [7] AXButton title=\"Delete\"
    [8] AXButton title=\"Refresh\"
";
        let mut second = snap("obs_2", nodes, text);
        let opts_diff = AppStateReadOptions {
            show_diff: true,
            ..Default::default()
        };
        let out2 = apply_ax_tree_diff(42, &opts_diff, Some(&baseline), &mut second);
        assert!(second.tree_diff_applied, "tree: {}", second.tree_text);
        // Banner got fresh monotonic ID 8 anchored at ^1, Search stayed ID 3 and showed ~ update!
        assert!(
            second
                .tree_text
                .contains("+    [8^1] AXStaticText title=\"Draft saved\""),
            "unexpected diff:\n{}",
            second.tree_text
        );
        assert!(
            second
                .tree_text
                .contains("~    [3] AXTextField title=\"Search\" value=\"hello\" [focused]"),
            "unexpected diff:\n{}",
            second.tree_text
        );
        // Send kept stable ID 4, and display_to_native[4] resolves to native dense index 5!
        let map = out2.display_to_native.expect("id map");
        assert_eq!(map.get(&4), Some(&5), "Send must map to native idx 5");
        assert_eq!(map.get(&8), Some(&2), "New banner must map to native idx 2");
        assert_eq!(map.get(&3), Some(&4), "Search must map to native idx 4");
        assert!(second
            .nodes
            .iter()
            .any(|n| n.idx == 4 && n.title.as_deref() == Some("Send")));
    }

    #[test]
    fn deletion_compresses_id_ranges_and_cross_parent_move_emits_move_op() {
        let mut n2 = node(2, Some(1), "AXButton", Some("Card"));
        n2.identifier = Some("card-1".into());
        let first_nodes = vec![
            node(0, None, "AXApplication", Some("Board")),
            node(1, Some(0), "AXGroup", Some("Todo")),
            n2,
            node(3, Some(1), "AXButton", Some("Old A")),
            node(4, Some(1), "AXButton", Some("Old B")),
            node(5, Some(1), "AXButton", Some("Old C")),
            node(6, Some(0), "AXGroup", Some("Done")),
            node(7, Some(6), "AXButton", Some("Shipped")),
        ];
        let first_text = "\
[0] AXApplication title=\"Board\"
  [1] AXGroup title=\"Todo\"
    [2] AXButton title=\"Card\" id=\"card-1\"
    [3] AXButton title=\"Old A\"
    [4] AXButton title=\"Old B\"
    [5] AXButton title=\"Old C\"
  [6] AXGroup title=\"Done\"
    [7] AXButton title=\"Shipped\"
";
        let mut first = snap("obs_1", first_nodes, first_text);
        let baseline = apply_ax_tree_diff(42, &AppStateReadOptions::default(), None, &mut first)
            .next_baseline
            .unwrap();

        // Move card-1 into Done after Shipped, and delete Old A, B, C (IDs 3-5).
        let mut moved = node(4, Some(2), "AXButton", Some("Card"));
        moved.identifier = Some("card-1".into());
        let second_nodes = vec![
            node(0, None, "AXApplication", Some("Board")),
            node(1, Some(0), "AXGroup", Some("Todo")),
            node(2, Some(0), "AXGroup", Some("Done")),
            node(3, Some(2), "AXButton", Some("Shipped")),
            moved,
        ];
        let second_text = "\
[0] AXApplication title=\"Board\"
  [1] AXGroup title=\"Todo\"
  [2] AXGroup title=\"Done\"
    [3] AXButton title=\"Shipped\"
    [4] AXButton title=\"Card\" id=\"card-1\"
";
        let mut second = snap("obs_2", second_nodes, second_text);
        let opts_diff = AppStateReadOptions {
            show_diff: true,
            ..Default::default()
        };
        let out = apply_ax_tree_diff(42, &opts_diff, Some(&baseline), &mut second);
        assert!(second.tree_diff_applied);
        assert!(
            second.tree_text.contains(">[2]>7"),
            "expected move op:\n{}",
            second.tree_text
        );
        assert!(
            second.tree_text.contains("Removed element IDs: 3-5"),
            "expected range compression:\n{}",
            second.tree_text
        );
        let map = out.display_to_native.unwrap();
        assert_eq!(map.get(&2), Some(&4));
        assert_eq!(map.get(&3), None, "removed ID must not remain resolvable");
    }

    #[test]
    fn truncated_or_unreadable_snapshots_skip_diff_and_clear_baseline() {
        let mut first = base_snapshot();
        let baseline = apply_ax_tree_diff(42, &AppStateReadOptions::default(), None, &mut first)
            .next_baseline
            .unwrap();

        let mut second = base_snapshot();
        second.truncated = true;
        let opts_diff = AppStateReadOptions {
            show_diff: true,
            ..Default::default()
        };
        let out = apply_ax_tree_diff(42, &opts_diff, Some(&baseline), &mut second);
        assert!(!second.tree_diff_applied);
        assert!(out.next_baseline.is_none());
        assert!(out.display_to_native.is_none());
    }

    #[test]
    fn contiguous_inserted_subtree_omits_redundant_anchors() {
        let mut first = base_snapshot();
        let baseline = apply_ax_tree_diff(42, &AppStateReadOptions::default(), None, &mut first)
            .next_baseline
            .unwrap();

        // Append a new dialog group with two child buttons.
        let mut nodes = base_snapshot().nodes;
        nodes.push(node(8, Some(1), "AXGroup", Some("Dialog")));
        nodes.push(node(9, Some(8), "AXButton", Some("OK")));
        nodes.push(node(10, Some(8), "AXButton", Some("Cancel")));
        let text = format!(
            "{}    [8] AXGroup title=\"Dialog\"\n      [9] AXButton title=\"OK\"\n      [10] AXButton title=\"Cancel\"\n",
            base_snapshot().tree_text
        );
        let mut second = snap("obs_2", nodes, &text);
        let opts_diff = AppStateReadOptions {
            show_diff: true,
            ..Default::default()
        };
        apply_ax_tree_diff(42, &opts_diff, Some(&baseline), &mut second);
        assert!(second.tree_diff_applied);
        assert!(
            second
                .tree_text
                .contains("+    [8>7] AXGroup title=\"Dialog\""),
            "dialog anchored after 7:\n{}",
            second.tree_text
        );
        assert!(
            second
                .tree_text
                .contains("+      [9] AXButton title=\"OK\""),
            "first child omits ^8:\n{}",
            second.tree_text
        );
        assert!(
            second
                .tree_text
                .contains("+      [10] AXButton title=\"Cancel\""),
            "second child omits >9:\n{}",
            second.tree_text
        );
    }

    #[test]
    fn format_id_ranges_compresses_runs() {
        assert_eq!(format_id_ranges(&[1, 2, 3, 4, 7, 9, 10]), "1-4, 7, 9-10");
        assert_eq!(format_id_ranges(&[5]), "5");
        assert_eq!(format_id_ranges(&[]), "");
    }
}
