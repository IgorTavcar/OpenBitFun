use serde_json::{json, Value};

pub(super) fn short_description(name: &str) -> &'static str {
    match name {
        "list_scenes" => "Whiteboard: List attached scenes.",
        "get_scene" => "Whiteboard: Read scene metadata.",
        "search_scene_content" => "Whiteboard: Find elements by text, type or frame.",
        "get_scene_content" => "Whiteboard: Inspect elements and scene state.",
        "edit_scene_content" => "Whiteboard: Add, edit, delete or reorder elements.",
        "read_freeform_format" => "Whiteboard: Read drawing conventions.",
        "read_diagram_format" => "Whiteboard: Read diagram conventions.",
        "read_presentation_format" => "Whiteboard: Read slide layout conventions.",
        "create_mermaid_diagram" => "Whiteboard: Draw or revise a Mermaid diagram.",
        "create_diagram" => "Whiteboard: Draw a diagram from nodes and edges.",
        "get_diagram" => "Whiteboard: List diagrams or inspect their source.",
        "create_sticky_notes" => "Whiteboard: Create clusters of sticky notes.",
        "transform_elements" => "Whiteboard: Move, resize, rotate, flip or copy elements.",
        "create_chart" => "Whiteboard: Plot data as an editable chart.",
        "create_table" => "Whiteboard: Create or replace a table.",
        "add_image" => "Whiteboard: Embed an image.",
        "check_scene_layout" => "Whiteboard: Detect overflow and text overlap.",
        "take_screenshot" => "Whiteboard: Preview the scene or draft.",
        "list_slides" => "Whiteboard: List slides in order.",
        "create_slide" => "Whiteboard: Create a slide frame.",
        "compose_slide" => "Whiteboard: Lay out content on one slide.",
        "compose_slides" => "Whiteboard: Build a slide deck.",
        "update_slide" => "Whiteboard: Edit slide details or order.",
        "duplicate_slide" => "Whiteboard: Copy a slide and its contents.",
        "delete_slide" => "Whiteboard: Delete slide with contents.",
        "set_slide_animations" => "Whiteboard: Sequence slide reveals.",
        _ => description(name),
    }
}

pub(super) fn description(name: &str) -> &'static str {
    match name {
        "list_scenes"=>"List the local scene attached to this conversation turn.",
        "get_scene"=>"Read metadata for the attached scene.",
        "get_scene_content"=>"Read native elements, appState and sceneVersion. Set images:true to include embedded files.",
        "search_scene_content"=>"Find full element nodes by text (including bound labels), types or frameId. Contains ignores case and separators; glob accepts * and ?.",
        "edit_scene_content"=>"Stage delete, update, add and zOrder in one operation. Add skeletons need type, numeric x/y and optional tempId. Use {id,label:{text}} to rename a module or {id,startBinding:{elementId},endBinding:{elementId}} to reconnect an arrow. Returns durable IDs. Subsequent tools see this draft.",
        "take_screenshot"=>"Return a PNG image of the attached scene or draft, optionally limited to frameId or elementIds.",
        "check_scene_layout"=>"Check frame overflow, text overflow and overlapping text and return the element IDs.",
        "create_mermaid_diagram"=>"Draw plain Mermaid locally and return diagramId. To revise, pass replaceDiagramId with either mermaid or unique find/replace edits. Embedded configuration is disabled. Apply hand-drawn styles with edit_scene_content after the final diagram update.",
        "create_diagram"=>"Generate an editable diagram from semantic nodes, edges and optional groups. Returns diagramId.",
        "get_diagram"=>"List generated diagrams or read one diagram's stored source and bounds.",
        "create_sticky_notes"=>"Create colored clusters of editable notes. Each cluster takes notes, optional title and color.",
        "transform_elements"=>"Move, scale, rotate, flip or duplicate a selection. Supply ordered operations, e.g. [{\"type\":\"move\",\"dx\":80,\"dy\":20}].",
        "create_table"=>"Create editable cells from column headers and rows or redraw a generated table by replaceTableId.",
        "create_chart"=>"Create editable chart elements from categories and series [{name,values,color?}]. Returns chartId.",
        "add_image"=>"Embed an image from a base64 data URL in the local scene. Keeps its aspect ratio when one dimension is supplied.",
        "list_slides"=>"List local slide frames, their bounds, order, notes and reveal metadata.",
        "create_slide"=>"Create a slide frame and return its ID, bounds and safe area.",
        "compose_slide"=>"Compose a slide frame from title, subtitle, body, bullets, cards or an embedded diagram, chart or table.",
        "compose_slides"=>"Compose a deck from an array of slide specifications.",
        "update_slide"=>"Update a slide frame's name, presenter notes or order.",
        "duplicate_slide"=>"Duplicate a frame and its children including bindings, notes and reveal metadata.",
        "delete_slide"=>"Stage removal of a frame and its content.",
        "set_slide_animations"=>"Store the ordered reveal steps of a frame. Each step lists elementIds on that slide and an effect.",
        "read_freeform_format"=>"Read drawing conventions. Omit topics for the whole guide. The elements section covers shapes, labels and styling.",
        "read_diagram_format"=>"Read the local diagram tool conventions and editing workflow.",
        _=>"Read local slide frame and composition conventions.",
    }
}
pub(super) fn schema(name: &str) -> Value {
    let s = json!({"type":"string"});
    let n = json!({"type":"number"});
    let i = json!({"type":"integer"});
    let b = json!({"type":"boolean"});
    let obj = json!({"type":"object"});
    let strings = json!({"type":"array","items":s});
    let objects = json!({"type":"array","items":obj});
    let mut p = json!({"sceneId":{"type":"string","description":"Attached local scene ID; defaults to this turn's scene."}});
    let props = match name {
        "get_scene_content" => json!({"images":b}),
        "search_scene_content" => {
            json!({"query":s,"types":strings,"frameId":s,"mode":{"enum":["contains","glob"]},"match":{"enum":["contains","glob"]},"includeDeleted":b})
        }
        "edit_scene_content" => {
            json!({"add":{"description":"Array of Excalidraw element skeletons with optional tempId (or its JSON string). No persisted id.","anyOf":[objects,s]},"update":{"description":"Patches keyed by persisted id. Supports text, label, geometry, styles and arrow bindings. For a sketch effect, set roughness to 2 on shapes and arrows. Use fillStyle 'hachure' on filled shapes.","type":"array","items":obj},"delete":strings,"zOrder":{"type":"array","items":{"type":"object","properties":{"id":s,"to":{"enum":["front","back","forward","backward"]}},"required":["id","to"]}}})
        }
        "take_screenshot" | "check_scene_layout" => {
            json!({"frameId":s,"elementIds":strings,"images":b})
        }
        "read_freeform_format" | "read_diagram_format" | "read_presentation_format" => {
            json!({"topics": {
                "description": "Omit to read all sections, or select one or more listed topics.",
                "type": "array",
                "items": {"type": "string", "enum": guide_topics(name).map(|(key, _)| key)}
            }})
        }
        "create_mermaid_diagram" => {
            json!({
                "mermaid": {
                    "type": "string",
                    "description": "Start with the diagram declaration, e.g. flowchart TB. YAML frontmatter (---) and %%{init:...}%%, %%{initialize:...}%% or %%{config:...}%% directives are rejected. For compact layouts, shorten labels and choose TB or LR."
                },
                "edits": {
                    "description": "With replaceDiagramId, supply these instead of mermaid. Each find must match once. The resulting source must also be free of embedded configuration.",
                    "type": "array",
                    "items": {"type":"object","properties":{"find":s,"replace":s},"required":["find","replace"]}
                },
                "replaceDiagramId":s
            })
        }
        "create_diagram" => {
            json!({"nodes":{"type":"array","items":{"type":"object","properties":{"id":s,"label":s,"kind":s},"required":["id"]}},"edges":{"type":"array","items":{"type":"object","properties":{"from":s,"to":s,"label":s},"required":["from","to"]}},"groups":objects,"direction":{"enum":["DOWN","RIGHT"]},"replaceDiagramId":s})
        }
        "get_diagram" => json!({"diagramId":s}),
        "create_sticky_notes" => {
            json!({"clusters":{"type":"array","items":{"type":"object","properties":{"title":s,"color":{"enum":["yellow","blue","green","pink","orange"]},"notes":strings},"required":["notes"]}},"notesPerRow":i,"columns":i,"noteSize":i})
        }
        "transform_elements" => {
            json!({"elementIds":strings,"groupId":s,"frameId":s,"diagramId":s,"tableId":s,"chartId":s,"operations":{"type":"array","items":{"type":"object","properties":{"type":{"enum":["move","scale","rotate","flip","duplicate"]},"dx":n,"dy":n,"degrees":n,"factor":n,"axis":{"enum":["horizontal","vertical"]},"mirrorAt":n},"required":["type"]}}})
        }
        "create_table" => {
            json!({"columns":strings,"rows":{"type":"array","items":{"type":"array","items":{}}},"replaceTableId":s,"zebra":b,"headerColor":s,"highlightRows":{"type":"array","items":i},"highlightColumn":i})
        }
        "create_chart" => {
            json!({"type":{"enum":["column","bar","line","area","pie","donut","scatter","waterfall","funnel"]},"categories":strings,"series":{"type":"array","items":{"type":"object","properties":{"name":s,"values":{"type":"array","items":n},"color":s},"required":["values"]}},"replaceChartId":s,"width":n,"height":n})
        }
        "add_image" => json!({"url":s,"dataUrl":s,"width":n,"height":n}),
        "create_slide" | "compose_slide" => {
            json!({"name":s,"width":n,"height":n,"title":s,"subtitle":s,"presenterNotes":s,"layout":s,"body":s,"bullets":strings,"items":{"type":"array"},"cards":objects,"columns":objects,"stats":objects,"steps":{"type":"array"},"quote":s,"diagram":obj,"chart":obj,"table":obj})
        }
        "compose_slides" => json!({"slides":objects,"defaults":obj}),
        "update_slide" => json!({"frameId":s,"name":s,"title":s,"presenterNotes":s,"order":i}),
        "duplicate_slide" | "delete_slide" => json!({"frameId":s}),
        "set_slide_animations" => {
            json!({"frameId":s,"steps":{"type":"array","items":{"type":"object","properties":{"elementIds":strings,"effect":{"enum":["fade","slide-up","slide-down","slide-left","slide-right"]},"withPrevious":b},"required":["elementIds"]}}})
        }
        _ => json!({}),
    };
    p.as_object_mut()
        .unwrap()
        .extend(props.as_object().unwrap().clone());
    if matches!(
        name,
        "create_mermaid_diagram"
            | "create_diagram"
            | "create_chart"
            | "create_table"
            | "create_sticky_notes"
            | "add_image"
    ) {
        for (key, v) in [("x", &n), ("y", &n), ("title", &s), ("frameId", &s)] {
            p[key] = v.clone();
        }
    }
    if name.starts_with("read_") {
        p.as_object_mut().unwrap().remove("sceneId");
    }
    if !super::readonly(name) {
        p["sceneVersion"] = i;
        if name != "compose_slides" {
            p["screenshot"] = b;
        }
    }
    json!({"type":"object","properties":p,"additionalProperties":false})
}
pub(super) fn output_schema(name: &str) -> Value {
    if name.starts_with("read_") {
        return json!({
            "type": "object",
            "properties": {
                "topics": {"type":"array", "items":{"type":"string"}},
                "sections": {"type":"object", "additionalProperties":{"type":"string"}}
            },
            "required": ["topics", "sections"]
        });
    }
    // A write returns a staged review receipt. Each generator can also return
    // its own identifiers and geometry, so keep the result open to those fields.
    let mut properties = json!({"sceneId":{"type":"string"}});
    let mut required = vec!["sceneId"];
    if super::readonly(name) {
        let list = json!({"type":"array", "items":{"type":"object"}});
        match name {
            "list_scenes" => properties["scenes"] = list,
            "get_scene" => properties["elementCount"] = json!({"type":"integer"}),
            "get_scene_content" | "search_scene_content" => properties["elements"] = list,
            "get_diagram" => {
                properties["diagrams"] = list;
                properties["diagramId"] = json!({"type":"string"});
            }
            "list_slides" => properties["slides"] = list,
            "check_scene_layout" => properties["layoutIssues"] = list,
            "take_screenshot" => properties["mimeType"] = json!({"type":"string"}),
            _ => {}
        }
    } else {
        properties["reviewId"] = json!({"type":"string"});
        properties["status"] = json!({"const":"pending_review"});
        properties["layoutStatus"] = json!({"enum":["clear", "needs_revision"]});
        properties["layoutIssues"] = json!({"type":"array", "items":{"type":"object"}});
        required.extend(["reviewId", "status"]);
    }
    json!({"type":"object", "properties":properties, "required":required})
}

fn guide_topics(name: &str) -> [(&'static str, &'static str); 3] {
    match name {
        "read_diagram_format" => [
            ("core", "Read existing labels and IDs before modifying a diagram."),
            ("diagrams", "Use create_diagram with nodes, edges and direction RIGHT or DOWN. For create_mermaid_diagram supply plain Mermaid without YAML frontmatter or configuration directives."),
            ("editing", "Use get_diagram then replaceDiagramId with a full definition or unique find/replace edits. For style changes use edit_scene_content on the current element IDs after layout."),
        ],
        "read_presentation_format" => [
            ("core", "Every slide is a frame. Child x and y are absolute canvas coordinates."),
            ("slides", "Create an empty frame with create_slide or supply title, body, bullets or cards to compose_slide. Use its returned frameId for children."),
            ("review", "Use list_slides and take_screenshot by frameId to review placement. Presenter notes and reveal steps are stored on the frame."),
        ],
        _ => [
            ("core", "Use persisted IDs for update/delete and tempId for same-call references. Labels are separate bound text elements."),
            ("elements", "Add shapes with numeric x and y, width and height. For sticky notes use type stickynote. Place rectangle labels with label:{text}. For a hand-drawn look use roughness 2 on shapes and arrows, and fillStyle 'hachure' on shapes with a backgroundColor."),
            ("arrows", "Bind arrows with startBinding and endBinding objects containing elementId. A fixedPoint pair gives the relative position on its target."),
        ],
    }
}

pub(super) fn guide(name: &str, input: &Value) -> Result<Value, String> {
    let topics = guide_topics(name);
    let requested = input["topics"].as_array();
    if requested.is_some_and(|items| items.iter().any(|v| !topics.iter().any(|(k, _)| v == k))) {
        return Err(format!(
            "Unknown guide topic. Choose from {} or omit topics for all sections.",
            topics.map(|(key, _)| key).join(", ")
        ));
    }
    Ok(
        json!({"topics":topics.map(|(k,_)|k),"sections":topics.into_iter().filter(|(k,_)|requested.is_none_or(|r|r.contains(&json!(k)))).collect::<std::collections::BTreeMap<_,_>>()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_product_domains::product_control::validate_operation_arguments;

    #[test]
    fn whiteboard_guide_schemas_match_the_sections_they_serve() {
        for name in [
            "read_freeform_format",
            "read_diagram_format",
            "read_presentation_format",
        ] {
            let schema = schema(name);
            let all = guide(name, &json!({})).unwrap();
            let topics = &schema["properties"]["topics"]["items"]["enum"];
            assert_eq!(topics, &all["topics"]);
            for topic in topics.as_array().unwrap() {
                let input = json!({"topics":[topic]});
                validate_operation_arguments(&schema, Some(&input)).unwrap();
                let filtered = guide(name, &input).unwrap();
                assert_eq!(filtered["sections"].as_object().unwrap().len(), 1);
                assert_eq!(
                    filtered["sections"][topic.as_str().unwrap()],
                    all["sections"][topic.as_str().unwrap()]
                );
            }
        }
        let schema = schema("read_freeform_format");
        let bad = json!({"topics":["style","arrows"]});
        let error = validate_operation_arguments(&schema, Some(&bad)).unwrap_err();
        assert!(
            error.contains("elements") && error.contains("arrows"),
            "{error}"
        );
        let guide = guide(
            "read_freeform_format",
            &json!({"topics":["elements","arrows"]}),
        )
        .unwrap();
        assert!(guide["sections"]["elements"]
            .as_str()
            .unwrap()
            .contains("roughness"));
    }

    #[test]
    fn whiteboard_mermaid_spec_explains_plain_source_and_styling() {
        let properties = &schema("create_mermaid_diagram")["properties"];
        let source = properties["mermaid"]["description"].as_str().unwrap();
        assert!(source.contains("%%{init") && source.contains("frontmatter"));
        assert!(description("create_mermaid_diagram").contains("edit_scene_content"));
    }
}
