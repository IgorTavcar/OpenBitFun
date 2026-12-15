//! Shared OBP projection for file-search results and progress batches.
use crate::infrastructure::{FileSearchResult, FileSearchResultGroup, SearchMatchType};

fn serialize_search_result(result: &FileSearchResult) -> serde_json::Value {
    serde_json::json!({
        "path": result.path,
        "name": result.name,
        "isDirectory": result.is_directory,
        "matchType": match result.match_type {
            SearchMatchType::FileName => "fileName",
            SearchMatchType::Content => "content",
        },
        "lineNumber": result.line_number,
        "matchedContent": result.matched_content,
        "previewBefore": result.preview_before,
        "previewInside": result.preview_inside,
        "previewAfter": result.preview_after,
    })
}

pub fn serialize_search_results(results: Vec<FileSearchResult>) -> Vec<serde_json::Value> {
    results
        .into_iter()
        .map(|result| serialize_search_result(&result))
        .collect::<Vec<_>>()
}

fn serialize_search_result_group(result: &FileSearchResultGroup) -> serde_json::Value {
    serde_json::json!({
        "path": result.path,
        "name": result.name,
        "isDirectory": result.is_directory,
        "fileNameMatch": result.file_name_match.as_ref().map(serialize_search_result),
        "contentMatches": result.content_matches.iter().map(serialize_search_result).collect::<Vec<_>>(),
    })
}

pub fn serialize_search_result_groups(
    results: Vec<FileSearchResultGroup>,
) -> Vec<serde_json::Value> {
    results
        .iter()
        .map(serialize_search_result_group)
        .collect::<Vec<_>>()
}

pub fn count_search_result_groups(results: &[FileSearchResult]) -> usize {
    let mut paths = std::collections::HashSet::new();
    for result in results {
        paths.insert(result.path.as_str());
    }
    paths.len()
}

pub fn group_search_results(results: Vec<FileSearchResult>) -> Vec<FileSearchResultGroup> {
    let mut grouped = Vec::<FileSearchResultGroup>::new();
    let mut positions = std::collections::HashMap::<String, usize>::new();

    for result in results {
        let path = result.path.clone();
        let position = if let Some(position) = positions.get(&path).copied() {
            position
        } else {
            let position = grouped.len();
            positions.insert(path.clone(), position);
            grouped.push(FileSearchResultGroup {
                path,
                name: result.name.clone(),
                is_directory: result.is_directory,
                file_name_match: None,
                content_matches: Vec::new(),
            });
            position
        };
        let group = &mut grouped[position];

        match result.match_type {
            SearchMatchType::FileName => group.file_name_match = Some(result),
            SearchMatchType::Content => group.content_matches.push(result),
        }
    }

    grouped
}
