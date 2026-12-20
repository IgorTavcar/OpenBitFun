//! Resolution of the configured image generation service.
//!
//! The image service is selected in settings and is independent of the session's
//! text model: a session never decides which image provider is called. This
//! module is the single place that turns the persisted `media` section into a
//! callable adapter target.

use crate::service::config::get_global_config_service;
use crate::service::config::types::{AIConfig as ServiceAIConfig, ImageServiceConfig, MediaConfig};
#[cfg(test)]
use crate::service::config::types::{AuthConfig, SubscriptionProvider};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use openbitfun_ai_adapters::client::image_generation::{
    generate, GeneratedImage, ImageGenerationError, ImageGenerationErrorKind,
    ImageGenerationRequest, ImageGenerationTarget, ImageProviderTarget,
};
pub use openbitfun_ai_adapters::client::image_generation::{
    image_provider_presets, ImageProviderPreset,
};
use openbitfun_core_types::ProxyConfig;

/// One resolved service plus the transport settings it inherits.
#[derive(Debug, Clone)]
pub struct ResolvedImageService {
    pub service: ImageServiceConfig,
    pub proxy: Option<ProxyConfig>,
}

fn no_service_error() -> OpenBitFunError {
    OpenBitFunError::tool(
        "No image generation service is configured. Add one in Settings > Models > Image generation."
            .to_string(),
    )
}

fn validate_image_service(service: &ImageServiceConfig) -> OpenBitFunResult<()> {
    if service.uses_retired_subscription() {
        return Err(OpenBitFunError::tool(
            openbitfun_core_types::ai::UNSUPPORTED_MODEL_AUTH,
        ));
    }
    Ok(())
}

/// Pure resolution so the selection rules are testable without global config.
pub fn resolve_from_media(
    media: &MediaConfig,
    proxy: Option<ProxyConfig>,
    requested: Option<&str>,
) -> OpenBitFunResult<ResolvedImageService> {
    let service = match requested.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => media.enabled_image_service(id).ok_or_else(|| {
            OpenBitFunError::tool(format!(
                "Image generation service '{id}' is not configured or is disabled."
            ))
        })?,
        None => media.effective_image_service().ok_or_else(|| {
            if media.image_services.iter().any(|service| service.enabled && !service.uses_retired_subscription()) {
                OpenBitFunError::tool("Multiple image generation services are enabled but no default is selected. Set one in Settings > Models > Image generation.")
            } else {
                no_service_error()
            }
        })?,
    };

    validate_image_service(service)?;
    Ok(ResolvedImageService {
        service: service.clone(),
        proxy,
    })
}

/// Resolve the service the `generate_image` tool should call.
pub async fn resolve_image_service(
    requested: Option<&str>,
) -> OpenBitFunResult<ResolvedImageService> {
    let config_service = get_global_config_service().await?;
    let media: MediaConfig = config_service
        .get_config(Some("media"))
        .await
        .map_err(|err| {
            OpenBitFunError::service(format!("Failed to read image generation config: {err}"))
        })?;

    // Media services inherit the global proxy; a per-service proxy is not a
    // separate user-facing setting.
    resolve_from_media(&media, configured_proxy().await, requested)
}

/// Whether any usable image service exists. Used to keep the tool out of the
/// model's tool list when generation would only be able to fail.
pub async fn has_enabled_image_service() -> bool {
    let Ok(config_service) = get_global_config_service().await else {
        return false;
    };
    config_service
        .get_config::<MediaConfig>(Some("media"))
        .await
        .map(|media| {
            media
                .image_services
                .iter()
                .any(|service| service.enabled && !service.uses_retired_subscription())
        })
        .unwrap_or(false)
}

/// Convert a resolved service into an adapter target for one call.
pub fn adapter_target(service: &ResolvedImageService) -> ImageGenerationTarget<'_> {
    service_target(&service.service, service.proxy.clone())
}

fn service_target(
    service: &ImageServiceConfig,
    proxy: Option<ProxyConfig>,
) -> ImageGenerationTarget<'_> {
    ImageGenerationTarget {
        dialect: service.dialect,
        base_url: &service.base_url,
        request_url: service.request_url.as_deref(),
        model: &service.model_name,
        api_key: &service.api_key,
        custom_headers: service.custom_headers.as_ref(),
        custom_headers_mode: service.custom_headers_mode.as_deref(),
        skip_ssl_verify: service.skip_ssl_verify,
        num_inference_steps: service.params.num_inference_steps,
        guidance_scale: service.params.guidance_scale,
        provider: service
            .provider
            .as_ref()
            .map(|provider| ImageProviderTarget {
                id: &provider.id,
                endpoint: provider.endpoint.as_deref(),
                client_id: provider.client_id.as_deref(),
            }),
        proxy,
    }
}

/// Request built from a service's persisted defaults and an explicit prompt.
///
/// A settings test always asks for a single image so a check cannot quietly bill
/// for the configured `n`.
pub fn request_with_defaults(service: &ImageServiceConfig, prompt: &str) -> ImageGenerationRequest {
    let params = &service.params;
    ImageGenerationRequest {
        prompt: prompt.to_string(),
        negative_prompt: params.negative_prompt.clone(),
        size: params.size.clone(),
        n: Some(1),
        quality: params.quality.clone(),
        background: params.background.clone(),
        output_format: params.output_format.clone(),
        watermark: params.watermark,
        prompt_extend: params.prompt_extend,
        seed: params.seed,
        aspect_ratio: params.aspect_ratio.clone(),
        resolution: params.resolution.clone(),
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct TestImageGenerationServiceRequest {
    pub service: ImageServiceConfig,
    pub prompt: Option<String>,
}

pub async fn test_service_request(
    request: TestImageGenerationServiceRequest,
) -> ImageServiceTestOutcome {
    const DEFAULT_PROMPT: &str =
        "A cute minimalist mascot icon with a rounded-rectangle body, two small friendly oval eyes, and a short top antenna ending in a round joystick knob. Use a playful, harmonious color palette selected randomly for each generation, with no fixed colors. Centered composition, clean uncluttered background, polished product illustration.";
    let prompt = request
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
        .unwrap_or(DEFAULT_PROMPT);
    test_service(&request.service, prompt).await
}

/// Outcome of one settings-page connectivity check.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ImageServiceTestOutcome {
    pub success: bool,
    pub elapsed_ms: u64,
    /// [`ImageGenerationErrorKind::wire_name`] when the call failed.
    pub error_kind: Option<String>,
    pub message: Option<String>,
    pub mime: Option<String>,
    pub image_base64: Option<String>,
}

impl ImageServiceTestOutcome {
    fn failure(elapsed_ms: u64, error: &ImageGenerationError) -> Self {
        Self {
            success: false,
            elapsed_ms,
            error_kind: Some(error.kind.wire_name().to_string()),
            message: Some(error.message.clone()),
            mime: None,
            image_base64: None,
        }
    }
}

/// Generate one real image with an unsaved service draft.
///
/// This bills the user's provider, so the caller must present it as a real
/// generation rather than a free probe.
pub async fn test_service(service: &ImageServiceConfig, prompt: &str) -> ImageServiceTestOutcome {
    let started = std::time::Instant::now();
    if let Err(error) = validate_image_service(service) {
        return ImageServiceTestOutcome {
            success: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            error_kind: Some(ImageGenerationErrorKind::Config.wire_name().to_string()),
            message: Some(error.to_string()),
            mime: None,
            image_base64: None,
        };
    }

    let proxy = configured_proxy().await;
    let target = service_target(service, proxy);
    let request = request_with_defaults(service, prompt);

    match generate(&target, request).await {
        Ok(response) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            match response.images.into_iter().next() {
                Some(image) => success_outcome(elapsed_ms, image),
                None => ImageServiceTestOutcome::failure(
                    elapsed_ms,
                    &ImageGenerationError {
                        kind: ImageGenerationErrorKind::EmptyResult,
                        message: "The provider returned no image".to_string(),
                    },
                ),
            }
        }
        Err(error) => {
            ImageServiceTestOutcome::failure(started.elapsed().as_millis() as u64, &error)
        }
    }
}

fn success_outcome(elapsed_ms: u64, image: GeneratedImage) -> ImageServiceTestOutcome {
    let base64 = image.base64();
    ImageServiceTestOutcome {
        success: true,
        elapsed_ms,
        error_kind: None,
        message: None,
        mime: Some(image.mime),
        image_base64: Some(base64),
    }
}

/// Global HTTP proxy inherited by media services, when one is configured.
async fn configured_proxy() -> Option<ProxyConfig> {
    let config_service = get_global_config_service().await.ok()?;
    let ai = config_service
        .get_config::<ServiceAIConfig>(Some("ai"))
        .await
        .ok()?;
    ai.proxy.enabled.then_some(ai.proxy)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::config::types::{ImageDialect, ImageGenerationParams};

    fn service(id: &str, enabled: bool) -> ImageServiceConfig {
        ImageServiceConfig {
            id: id.to_string(),
            name: id.to_string(),
            dialect: ImageDialect::OpenAiImages,
            base_url: "https://api.openai.com/v1".to_string(),
            model_name: "gpt-image-1".to_string(),
            api_key: "sk-test".to_string(),
            enabled,
            params: ImageGenerationParams::default(),
            ..ImageServiceConfig::default()
        }
    }

    fn media(services: Vec<ImageServiceConfig>, default: Option<&str>) -> MediaConfig {
        MediaConfig {
            image_services: services,
            default_image_service: default.map(str::to_string),
        }
    }

    #[test]
    fn explicit_request_wins_over_the_default() {
        let media = media(
            vec![service("svc-a", true), service("svc-b", true)],
            Some("svc-a"),
        );

        let resolved = resolve_from_media(&media, None, Some("svc-b")).unwrap();

        assert_eq!(resolved.service.id, "svc-b");
    }

    #[test]
    fn legacy_codex_login_is_refused_without_mutating_storage() {
        let mut saved = service("legacy", true);
        saved.auth = AuthConfig::Subscription {
            provider: SubscriptionProvider::Codex,
            plan: None,
            account_id: None,
        };
        saved.request_url = Some("https://api.openai.com/v1/images/generations".to_string());
        let media: MediaConfig = serde_json::from_value(serde_json::json!({
            "image_services": [saved], "default_image_service": "legacy"
        }))
        .unwrap();
        let snapshot = serde_json::to_value(&media).unwrap();
        assert!(resolve_from_media(&media, None, None)
            .unwrap_err()
            .to_string()
            .contains("No image generation service"));
        assert!(resolve_from_media(&media, None, Some("legacy"))
            .unwrap_err()
            .to_string()
            .contains("unsupported authentication method"));
        assert_eq!(serde_json::to_value(&media).unwrap(), snapshot);
        let mut mixed = media;
        mixed.image_services.push(service("api", true));
        assert_eq!(
            resolve_from_media(&mixed, None, None).unwrap().service.id,
            "api"
        );
        let settings = mixed.into_api_settings();
        assert_eq!(settings.image_services.len(), 1);
        assert_eq!(settings.default_image_service, None);
    }

    #[tokio::test]
    async fn account_pools_fail_explicitly_before_using_inline_api_credentials() {
        let mut saved = service("pool", true);
        saved.auth = AuthConfig::SubscriptionPool {
            provider: SubscriptionProvider::Codex,
            accounts: vec!["account-a".to_string()],
            revision: 1,
        };
        let error = validate_image_service(&saved).unwrap_err();
        assert!(error
            .to_string()
            .contains("unsupported authentication method"));
    }

    #[test]
    fn explicit_request_must_be_enabled() {
        let media = media(vec![service("svc-a", false)], None);

        let error = resolve_from_media(&media, None, Some("svc-a")).unwrap_err();

        assert!(error.to_string().contains("not configured or is disabled"));
    }

    #[test]
    fn default_service_is_used_when_no_request_names_one() {
        let media = media(
            vec![service("svc-a", true), service("svc-b", true)],
            Some("svc-b"),
        );

        assert_eq!(
            resolve_from_media(&media, None, None).unwrap().service.id,
            "svc-b"
        );
    }

    #[test]
    fn a_single_enabled_service_needs_no_default() {
        let media = media(vec![service("svc-a", true), service("svc-b", false)], None);

        assert_eq!(
            resolve_from_media(&media, None, None).unwrap().service.id,
            "svc-a"
        );
    }

    #[test]
    fn ambiguous_services_without_a_default_are_reported() {
        let media = media(vec![service("svc-a", true), service("svc-b", true)], None);

        let error = resolve_from_media(&media, None, None).unwrap_err();

        assert!(error.to_string().contains("no default is selected"));
    }

    #[test]
    fn no_services_reports_the_settings_entry_point() {
        let error = resolve_from_media(&media(Vec::new(), None), None, None).unwrap_err();

        assert!(error
            .to_string()
            .contains("Settings > Models > Image generation"));
    }

    #[test]
    fn adapter_target_carries_the_service_fields() {
        let mut config = service("svc-a", true);
        config.custom_headers_mode = Some("replace".to_string());
        let resolved = ResolvedImageService {
            service: config,
            proxy: None,
        };

        let target = adapter_target(&resolved);

        assert_eq!(target.model, "gpt-image-1");
        assert_eq!(target.custom_headers_mode, Some("replace"));
        assert_eq!(target.dialect, ImageDialect::OpenAiImages);
        assert_eq!(target.api_key, "sk-test");
    }
}
