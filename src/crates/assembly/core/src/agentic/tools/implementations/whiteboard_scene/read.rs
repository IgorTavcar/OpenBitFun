//! Structural reads need only the attached snapshot, even on a host without a renderer.
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use regex::RegexBuilder;
use serde_json::{json, Value};
use std::collections::HashMap;

fn compact(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_whitespace() && !matches!(c, '-' | '_' | '.' | ',' | ':' | ';' | '/' | '\\')
        })
        .collect()
}

pub(super) fn read(
    name: &str,
    id: &str,
    scene: &Value,
    input: &Value,
) -> OpenBitFunResult<Option<Value>> {
    if !matches!(
        name,
        "list_scenes" | "get_scene" | "get_scene_content" | "search_scene_content"
    ) {
        return Ok(None);
    }
    let elements = scene["elements"]
        .as_array()
        .ok_or_else(|| OpenBitFunError::tool("Expected a whiteboard element array"))?;
    let visible: Vec<_> = elements.iter().filter(|e| e["isDeleted"] != true).collect();
    let version = scene["openbitfunDraftVersion"]
        .as_u64()
        .unwrap_or_else(|| visible.iter().filter_map(|e| e["version"].as_u64()).sum());
    let mut data = match name {
        "list_scenes" => json!({"scenes":[{"sceneId":id}]}),
        "get_scene" => json!({"elementCount":visible.len(),"sceneVersion":version}),
        "get_scene_content" => {
            let mut data = json!({"elements":visible,"appState":scene.get("appState").cloned().unwrap_or_else(||json!({})),"sceneVersion":version});
            if input["images"] == true {
                data["files"] = scene.get("files").cloned().unwrap_or_else(|| json!({}));
            }
            data
        }
        _ => {
            let mut candidates = elements
                .iter()
                .filter(|el| input["includeDeleted"] == true || el["isDeleted"] != true)
                .collect::<Vec<_>>();
            if input["includeDeleted"] == true {
                candidates.extend(scene["openbitfunDeleted"].as_array().into_iter().flatten());
            }
            let labels: HashMap<_, _> = candidates
                .iter()
                .filter(|el| el["type"] == "text")
                .filter_map(|el| Some((el["containerId"].as_str()?, *el)))
                .collect();
            let query = input["query"].as_str().unwrap_or("").to_lowercase();
            let normalized = compact(&query);
            let glob = if input
                .get("match")
                .or(input.get("mode"))
                .is_some_and(|m| m == "glob")
            {
                let mut pattern = String::from("^");
                for c in query.chars() {
                    match c {
                        '*' => pattern.push_str(".*"),
                        '?' => pattern.push('.'),
                        _ => pattern.push_str(&regex::escape(&c.to_string())),
                    }
                }
                pattern.push('$');
                Some(
                    RegexBuilder::new(&pattern)
                        .case_insensitive(true)
                        .dot_matches_new_line(true)
                        .size_limit(1 << 20)
                        .build()
                        .map_err(|_| OpenBitFunError::tool("Narrow the glob pattern"))?,
                )
            } else {
                None
            };
            let matches = |text: &str| match &glob {
                Some(pattern) => pattern.is_match(text),
                None => {
                    let lower = text.to_lowercase();
                    lower.contains(&query)
                        || (!normalized.is_empty() && compact(&lower).contains(&normalized))
                }
            };
            let found = candidates
                .into_iter()
                .filter(|el| {
                    if input.get("frameId").is_some_and(|f| f != &el["frameId"])
                        || input["types"].as_array().is_some_and(|types| {
                            !types.contains(&el["type"])
                                && !(el["customData"]["stickyNote"] == true
                                    && types.iter().any(|s| s == "stickynote"))
                        })
                    {
                        return false;
                    }
                    let label = el["id"].as_str().and_then(|id| labels.get(id));
                    query.is_empty()
                        || [
                            el["text"].as_str(),
                            el["originalText"].as_str(),
                            el["name"].as_str(),
                            label.and_then(|e| e["text"].as_str()),
                        ]
                        .into_iter()
                        .flatten()
                        .any(matches)
                })
                .collect::<Vec<_>>();
            json!({"elements":found,"sceneVersion":version})
        }
    };
    data["sceneId"] = json!(id);
    Ok(Some(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalized_and_glob_search_return_real_nodes_in_scope() {
        let scene = json!({"elements":[{"id":"a","type":"rectangle","frameId":"f","boundElements":[{"id":"label","type":"text"}],"version":3},{"id":"label","type":"text","text":"Auth Flow","containerId":"a","version":1}]});
        for query in [
            json!({"query":"auth-flow"}),
            json!({"query":"a* fl?w","mode":"glob"}),
        ] {
            let mut input = query;
            input["types"] = json!(["rectangle"]);
            input["frameId"] = json!("f");
            let result = read("search_scene_content", "s", &scene, &input)
                .unwrap()
                .unwrap();
            assert_eq!(result["elements"], json!([scene["elements"][0]]));
            assert_eq!(result["sceneVersion"], 4);
        }
    }
}
