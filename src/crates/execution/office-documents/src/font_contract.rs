//! Font input and schema facts. No host font inventory or viewer assumptions.

use crate::{OfficeError, OfficeResult};
use serde_json::{json, Value};

/// Validate only newly supplied input, never a persisted model. Legacy names
/// must remain readable even when they would not be accepted as a new choice.
pub fn validate_font_input(value: &Value, path: &str) -> OfficeResult<()> {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                let path = format!("{path}.{key}");
                if matches!(
                    key.as_str(),
                    "font"
                        | "font_name"
                        | "heading_font"
                        | "latin_font"
                        | "east_asia_font"
                        | "complex_script_font"
                ) && !value.is_null()
                {
                    let name = value.as_str().ok_or_else(|| {
                        OfficeError::invalid(format!(
                            "{path}: use one font family name as a string; omit it to inherit"
                        ))
                    })?;
                    if name.trim().is_empty() || name.chars().any(char::is_control) {
                        return Err(OfficeError::invalid(format!(
                            "{path}: font family names must be non-empty and contain no control characters; omit the field to inherit or use the guide's font reset operation"
                        )));
                    }
                } else {
                    validate_font_input(value, &path)?;
                }
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                validate_font_input(item, &format!("{path}[{index}]"))?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub(crate) fn family_schema(scope: &str) -> Value {
    json!({"type": ["string", "null"], "description": format!("{scope} Omit to inherit.")})
}

pub(crate) fn block_schema() -> Value {
    json!({
        "type": "object",
        "description": "Word block ({type, text, runs?, ...}). Font overrides belong inside runs. Call action=\"guide\" for full fields.",
        "properties": {
            "type": {"type": "string"},
            "text": {"type": "string"},
            "runs": {"type": "array", "items": {"type": "object", "additionalProperties": true}}
        },
        "additionalProperties": true
    })
}

pub(crate) fn element_schema() -> Value {
    json!({
        "type": "object",
        "description": "PPTX element ({type, x, y, w, h, text/paragraphs/runs, ...}). Call action=\"guide\" (format=\"pptx\") for full element and font fields.",
        "properties": {
            "type": {"type": "string"},
            "index": {"type": "integer", "minimum": 0},
            "x": {"type": "number"},
            "y": {"type": "number"},
            "w": {"type": "number"},
            "h": {"type": "number"},
            "text": {"type": "string"}
        },
        "additionalProperties": true
    })
}

pub(crate) fn cell_style_schema() -> Value {
    json!({
        "type": "object",
        "description": "XLSX cell style ({font_name, font_size, font_color, bold, italic, wrap, number_format, ...}). Omitted fields keep existing formatting.",
        "additionalProperties": true
    })
}

pub fn settings_schema() -> Value {
    json!({
        "type": "object",
        "description": "Create defaults: DOCX page/styles/header/footer/properties; PPTX slide_size (\"16:9\"|\"4:3\")/theme/properties; XLSX properties. Omit custom fonts unless required; call action=\"guide\" for details.",
        "properties": {
            "styles": {"type": "object", "description": "DOCX document styles.", "additionalProperties": true},
            "theme": {"type": "object", "description": "PPTX theme defaults.", "additionalProperties": true},
            "page": {"type": "object", "additionalProperties": true},
            "properties": {"type": "object", "additionalProperties": true},
            "slide_size": {"type": "string", "enum": ["16:9", "4:3"]}
        },
        "additionalProperties": true
    })
}
