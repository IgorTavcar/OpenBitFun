use super::{ImageGenerationError, ImageGenerationErrorKind};
use obf_agent_core::types::ai::image_provider_default_endpoint;
use reqwest::{RequestBuilder, Url};
use serde::Serialize;

pub struct ImageProviderTarget<'a> {
    pub id: &'a str,
    pub endpoint: Option<&'a str>,
    pub client_id: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Protocol {
    Seedream,
    Zhipu,
    Xai,
    Recraft,
    Together,
    SiliconFlow,
    Gemini,
    Imagen,
    MiniMax,
    Tencent,
    Ideogram,
    OpenRouter,
    Flux,
    Kling,
    Baidu,
    Fal,
    Replicate,
    Leonardo,
    Azure,
    Adobe,
    StableImage,
    Unavailable,
}

#[derive(Serialize)]
pub struct ImageProviderPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub endpoint_required: bool,
    pub model_required: bool,
    pub model_example: &'static str,
    pub client_id_required: bool,
    pub access_token_required: bool,
    pub fields: &'static [&'static str],
    pub available: bool,
}

pub(super) struct Provider {
    pub preset: ImageProviderPreset,
    pub endpoint: &'static str,
    pub protocol: Protocol,
}

macro_rules! provider {
    ($id:literal, $label:literal, $protocol:ident, $example:literal, [$($field:literal),* $(,)?]) => {{
        let endpoint = image_provider_default_endpoint($id);
        Provider {
            preset: ImageProviderPreset {
                id: $id,
                label: $label,
                endpoint_required: endpoint.is_empty() && !matches!(Protocol::$protocol, Protocol::Unavailable),
                model_required: !$example.is_empty() || matches!(Protocol::$protocol, Protocol::Leonardo),
                model_example: $example,
                client_id_required: matches!(Protocol::$protocol, Protocol::Adobe),
                access_token_required: matches!(Protocol::$protocol, Protocol::Imagen),
                fields: &[$($field),*],
                available: !matches!(Protocol::$protocol, Protocol::Unavailable),
            },
            endpoint,
            protocol: Protocol::$protocol,
        }
    }};
}

static PROVIDERS: &[Provider] = &[
    provider!(
        "siliconflow",
        "SiliconFlow",
        SiliconFlow,
        "OpenMOSS-Team/MOSS-Image",
        [
            "size",
            "seed",
            "negative_prompt",
            "num_inference_steps",
            "guidance_scale"
        ]
    ),
    provider!(
        "seedream",
        "Volcengine Ark · Seedream",
        Seedream,
        "doubao-seedream-4-5-251128",
        ["size"]
    ),
    provider!(
        "zhipu",
        "Zhipu BigModel · GLM-Image",
        Zhipu,
        "glm-image",
        ["size"]
    ),
    provider!(
        "xai",
        "xAI · Grok Imagine",
        Xai,
        "grok-imagine-image-2.0",
        ["aspect_ratio", "resolution", "n"]
    ),
    provider!("recraft", "Recraft", Recraft, "recraftv4", ["size", "n"]),
    provider!(
        "together",
        "Together AI",
        Together,
        "black-forest-labs/FLUX.1-schnell",
        [
            "size",
            "n",
            "seed",
            "negative_prompt",
            "num_inference_steps",
            "guidance_scale"
        ]
    ),
    provider!(
        "gemini",
        "Google · Gemini",
        Gemini,
        "gemini-nano-banana-2.1",
        ["aspect_ratio", "resolution"]
    ),
    provider!(
        "imagen",
        "Google Cloud · Vertex Imagen",
        Imagen,
        "",
        ["aspect_ratio", "n"]
    ),
    provider!(
        "minimax",
        "MiniMax",
        MiniMax,
        "image-01",
        ["aspect_ratio", "n"]
    ),
    provider!(
        "tencent",
        "Tencent TokenHub · Hy-Image",
        Tencent,
        "hy-image-v3.5-preview",
        ["size", "seed"]
    ),
    provider!("ideogram", "Ideogram", Ideogram, "auto", ["aspect_ratio"]),
    provider!(
        "openrouter",
        "OpenRouter",
        OpenRouter,
        "bytedance-seed/seedream-4.5",
        ["aspect_ratio", "resolution", "seed"]
    ),
    provider!(
        "flux",
        "Black Forest Labs · FLUX",
        Flux,
        "flux-2-pro",
        ["size", "seed"]
    ),
    provider!(
        "kling",
        "Kling AI",
        Kling,
        "",
        ["aspect_ratio", "resolution", "n"]
    ),
    provider!(
        "baidu",
        "Baidu Qianfan",
        Baidu,
        "",
        ["aspect_ratio", "resolution", "negative_prompt", "n"]
    ),
    provider!("fal", "fal", Fal, "fal-ai/flux/dev", ["size", "seed", "n"]),
    provider!(
        "replicate",
        "Replicate",
        Replicate,
        "black-forest-labs/flux-schnell",
        ["aspect_ratio", "seed"]
    ),
    provider!(
        "leonardo",
        "Leonardo.Ai",
        Leonardo,
        "7b592283-e8a7-4c5a-9ba6-d18c31f258b9",
        ["size", "n"]
    ),
    provider!(
        "azure",
        "Microsoft Foundry · Azure OpenAI",
        Azure,
        "gpt-image-1",
        ["size", "n", "quality", "background", "output_format"]
    ),
    provider!("adobe", "Adobe Firefly", Adobe, "", ["size"]),
    provider!(
        "stability",
        "Stability AI",
        StableImage,
        "",
        ["aspect_ratio", "seed", "negative_prompt", "output_format"]
    ),
    provider!(
        "comfy",
        "Comfy · Stable Image",
        StableImage,
        "",
        ["aspect_ratio", "seed", "negative_prompt", "output_format"]
    ),
    provider!("midjourney", "Midjourney", Unavailable, "", []),
];

pub fn image_provider_presets() -> Vec<&'static ImageProviderPreset> {
    PROVIDERS.iter().map(|entry| &entry.preset).collect()
}

pub(super) fn provider(id: &str) -> Result<&'static Provider, ImageGenerationError> {
    PROVIDERS
        .iter()
        .find(|entry| entry.preset.id == id && entry.preset.available)
        .ok_or_else(|| ImageGenerationError::config(format!("Unsupported image provider '{id}'")))
}

pub(super) fn parse_url(raw: &str) -> Result<Url, ImageGenerationError> {
    Url::parse(raw)
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "https" | "http")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| {
            ImageGenerationError::config(
                "An image endpoint must be an HTTP(S) URL without credentials or a fragment",
            )
        })
}

pub(super) fn endpoint(
    provider: &Provider,
    override_url: Option<&str>,
    model: &str,
) -> Result<Url, ImageGenerationError> {
    if let Some(raw) = override_url
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let mut url = parse_url(raw)?;
        if provider.protocol == Protocol::Imagen
            && !(url.scheme() == "https"
                && url.host_str().is_some_and(|host| {
                    host == "aiplatform.googleapis.com"
                        || host.ends_with("-aiplatform.googleapis.com")
                })
                && url.path().ends_with(":predict"))
        {
            return Err(ImageGenerationError::config(
                "Enter the HTTPS Vertex AI Imagen :predict endpoint",
            ));
        }
        if provider.protocol == Protocol::Azure
            && matches!(url.path().trim_end_matches('/'), "" | "/openai/v1")
        {
            url.set_path("/openai/v1/images/generations");
        }
        return Ok(url);
    }
    if provider.endpoint.is_empty() {
        return Err(ImageGenerationError::config(
            "This provider requires its deployment endpoint",
        ));
    }
    if provider.endpoint.contains("{model}")
        && !model.split('/').all(|part| {
            !part.is_empty()
                && !matches!(part, "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return Err(ImageGenerationError::config(
            "Model ID contains invalid URL path segments",
        ));
    }
    parse_url(&provider.endpoint.replace("{model}", model))
}

pub(super) fn authorization(
    protocol: Protocol,
    builder: RequestBuilder,
    key: &str,
    client_id: Option<&str>,
) -> Result<RequestBuilder, ImageGenerationError> {
    let builder = match protocol {
        Protocol::Flux => builder.header("x-key", key),
        Protocol::Gemini => builder
            .header("x-goog-api-key", key)
            .header("Api-Revision", "2026-05-20"),
        Protocol::Ideogram | Protocol::Azure => builder.header("api-key", key),
        Protocol::Fal => builder.header("Authorization", format!("Key {key}")),
        Protocol::Adobe => builder
            .header(
                "x-api-key",
                client_id.ok_or_else(|| {
                    ImageGenerationError::new(
                        ImageGenerationErrorKind::Config,
                        "Adobe Firefly requires a client ID",
                    )
                })?,
            )
            .bearer_auth(key),
        _ => builder.bearer_auth(key),
    };
    Ok(builder)
}
