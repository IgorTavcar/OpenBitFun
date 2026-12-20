//! AI client factory - centrally manages client instances for all models
//!
//! Responsibilities:
//! 1. Create and cache AI clients on demand
//! 2. Manage agent model configuration
//! 3. Invalidate cache when configuration changes
//! 4. Provide global singleton access

use crate::infrastructure::ai::reasoning_catalog::{
    apply_default_reasoning_preset, apply_selected_reasoning_preset,
    load_models_dev_reasoning_catalog, project_model_reasoning_catalog,
    resolve_default_reasoning_preset,
};
use crate::infrastructure::ai::{build_stream_options_for_model, AIClient};
use crate::service::config::types::{model_runtime_binding_fingerprint, AIModelConfig};
use crate::service::config::{get_global_config_service, ConfigService};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::types::AIConfig;
use anyhow::{anyhow, Result};
use log::{debug, info, warn};
use openbitfun_ai_adapters::resolve_required_model_selector;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock, RwLock};

pub struct AIClientFactory {
    config_service: Arc<ConfigService>,
    client_cache: RwLock<HashMap<String, CachedAIClient>>,
}

struct CachedAIClient {
    configuration_fingerprint: String,
    default_reasoning_preset: Option<openbitfun_core_types::ReasoningPresetDescriptor>,
    client: Arc<AIClient>,
}

struct ApprovedModelRequest {
    config_service: Arc<ConfigService>,
    model_id: String,
    fingerprint: String,
    static_key_digest: [u8; 32],
}

impl std::fmt::Debug for ApprovedModelRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ApprovedModelRequest")
            .field("model_id", &self.model_id)
            .finish_non_exhaustive()
    }
}

impl openbitfun_ai_adapters::client::ModelRequestAuthorization for ApprovedModelRequest {
    fn validate(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            let validated = async {
                let global = self.config_service.get_config(None).await?;
                let current = configured_model_in_service(&self.config_service, &global, &self.model_id, Some(&self.fingerprint)).await?;
                if <[u8; 32]>::from(Sha256::digest(current.api_key.as_bytes())) != self.static_key_digest {
                    return Err(anyhow!("The configured API key changed while this request was waiting; retry with the current model configuration"));
                }
                Ok(())
            }.await;
            validated.map_err(|error: anyhow::Error| {
                let mut detail = openbitfun_core_types::errors::AiProviderError::classified(
                    format!("Local model authorization failed: {error}"),
                    openbitfun_core_types::errors::ErrorCategory::InvalidRequest,
                );
                detail.provider_code = Some("local_model_authorization_unavailable".into());
                anyhow::Error::new(detail)
            })
        })
    }
}

async fn configured_model_in_service(
    config_service: &ConfigService,
    global_config: &crate::service::config::GlobalConfig,
    model_id: &str,
    expected_configuration_fingerprint: Option<&str>,
) -> Result<AIModelConfig> {
    let normalized_model_id = model_id.trim();
    if normalized_model_id.is_empty() {
        return Err(anyhow!("Model configuration id is empty"));
    }
    let model = if let Some(model) = config_service
        .get_runtime_ai_model(normalized_model_id)
        .await
    {
        model
    } else {
        let mut matching = global_config
            .ai
            .models
            .iter()
            .filter(|model| model.id == normalized_model_id);
        let model = matching
            .next()
            .cloned()
            .ok_or_else(|| anyhow!("Model configuration not found: {normalized_model_id}"))?;
        if matching.next().is_some() {
            return Err(anyhow!(
                "Multiple model configurations use the same ID: {normalized_model_id}"
            ));
        }
        model
    };
    model.validate_api_auth().map_err(anyhow::Error::msg)?;
    if global_config.media.is_image_service_model(&model) {
        return Err(anyhow!(
            openbitfun_config_contracts::settings_mutations::model_providers::IMAGE_SERVICE_MODEL_REASON
        ));
    }
    if !model.enabled {
        return Err(anyhow!(
            "Model '{}' (id={}) is currently disabled; enable it in settings or pick another model",
            model.name,
            model.id
        ));
    }
    if expected_configuration_fingerprint
        .is_some_and(|expected| expected != model_runtime_binding_fingerprint(&model))
    {
        return Err(anyhow!(
            "Approved model binding changed for configuration id: {normalized_model_id}"
        ));
    }
    Ok(model)
}

/// Apply the supplied draft's model default without resolving a saved model ID
/// or changing the client's authentication, transport or session preset.
pub async fn apply_model_default_reasoning(
    client: AIClient,
    model_config: &AIModelConfig,
    proxy: &openbitfun_core_types::ai::ProxyConfig,
) -> AIClient {
    if model_config
        .reasoning
        .as_ref()
        .and_then(|config| config.default_preset.as_ref())
        .is_none()
    {
        return client;
    }
    let models_dev = load_models_dev_reasoning_catalog().await;
    let projection =
        project_model_reasoning_catalog(model_config, models_dev.catalog.as_deref(), proxy).await;
    apply_default_reasoning_preset(client, &projection)
}

impl AIClientFactory {
    pub(crate) async fn validate_channel_snapshot(&self, members: &[AIModelConfig]) -> Result<()> {
        let effective = self.config_service.get_effective_ai_config().await?;
        for model in members {
            let current = effective
                .models
                .iter()
                .filter(|current| current.id == model.id)
                .collect::<Vec<_>>();
            if current.len() != 1
                || model_runtime_binding_fingerprint(current[0])
                    != model_runtime_binding_fingerprint(model)
            {
                return Err(anyhow!("Approved channel binding changed: {}", model.id));
            }
        }
        Ok(())
    }

    pub(crate) async fn prepare_native_routed_model_client(
        self: &Arc<Self>,
        model_id: &str,
        fingerprint: &str,
        reasoning_preset: Option<&str>,
        lineage: Option<&str>,
        temperature: Option<f64>,
    ) -> Result<(
        super::channel_client_source::PreparedChannel,
        Option<Arc<super::channel_client_source::ChannelClientSource>>,
    )> {
        let global: crate::service::config::GlobalConfig =
            self.config_service.get_config(None).await?;
        let model = self
            .configured_model(&global, model_id, Some(fingerprint))
            .await?;
        if model.channel_routing.is_none() {
            let prepared = self
                .prepare_native_model_candidate(
                    model_id,
                    fingerprint,
                    reasoning_preset,
                    temperature,
                    None,
                )
                .await?;
            return Ok((prepared, None));
        }
        let effective = self.config_service.get_effective_ai_config().await?;
        let members = openbitfun_config_contracts::channel_routing::channel_members(
            &model,
            &effective.models,
        )
        .map_err(anyhow::Error::msg)?
        .into_iter()
        .cloned()
        .collect();
        let source = Arc::new(super::channel_client_source::ChannelClientSource::new(
            self.clone(),
            members,
            reasoning_preset.map(str::to_string),
            temperature,
            openbitfun_services_core::routing_state::RoutingStateStore::new(
                self.config_service
                    .user_data_dir()
                    .await
                    .join("model-channel-routing"),
            ),
        ));
        let prepared = source
            .resolve(&[], None, lineage, None)
            .await?
            .ok_or_else(|| anyhow!("No eligible channel in the configured route"))?;
        Ok((prepared, Some(source)))
    }

    fn new(config_service: Arc<ConfigService>) -> Self {
        Self {
            config_service,
            client_cache: RwLock::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(config_service: Arc<ConfigService>) -> Self {
        Self::new(config_service)
    }

    pub async fn get_client_by_id(&self, model_id: &str) -> Result<Arc<AIClient>> {
        self.get_or_create_client(model_id, None).await
    }

    /// Resolve the fixed model configured for Git commit-message generation.
    pub async fn get_git_commit_task_client(&self) -> Result<Arc<AIClient>> {
        let global_config: crate::service::config::GlobalConfig =
            self.config_service.get_config(None).await?;
        let model_id = global_config
            .ai
            .task_models
            .git_commit
            .fixed_model_id()
            .ok_or_else(|| anyhow!("Git commit task model cannot inherit a session model"))?;
        self.get_client_resolved(model_id).await
    }

    /// Resolves an immutable concrete model id only when its current runtime
    /// identity still matches the user-approved binding.
    pub async fn get_client_by_approved_binding(
        &self,
        model_id: &str,
        configuration_fingerprint: &str,
    ) -> Result<Arc<AIClient>> {
        self.get_or_create_client(model_id, Some(configuration_fingerprint))
            .await
    }

    /// Resolve an approved base client and apply one session preset without
    /// inserting the derived client into the factory cache.
    pub async fn get_client_by_approved_binding_with_reasoning_preset(
        &self,
        model_id: &str,
        configuration_fingerprint: &str,
        reasoning_preset: Option<&str>,
    ) -> Result<Arc<AIClient>> {
        let client = self
            .get_client_by_approved_binding(model_id, configuration_fingerprint)
            .await?;
        self.apply_session_reasoning_preset(model_id, client, reasoning_preset)
            .await
    }

    /// Get a client (supports resolving primary/fast)
    pub async fn get_client_resolved(&self, model_id: &str) -> Result<Arc<AIClient>> {
        let resolved_model_id = self.resolve_model_id(model_id).await?;
        self.get_or_create_client(&resolved_model_id, None).await
    }

    /// Resolve a base client and apply one session preset without caching the
    /// derived client. An unknown preset fails closed to the model default.
    pub async fn get_client_resolved_with_reasoning_preset(
        &self,
        model_id: &str,
        reasoning_preset: Option<&str>,
    ) -> Result<Arc<AIClient>> {
        let resolved_model_id = self.resolve_model_id(model_id).await?;
        let client = self.get_or_create_client(&resolved_model_id, None).await?;
        self.apply_session_reasoning_preset(&resolved_model_id, client, reasoning_preset)
            .await
    }

    /// Resolve a model selector such as `primary` or `fast` to its canonical
    /// configured model ID.
    pub async fn resolve_model_id(&self, model_id: &str) -> Result<String> {
        let ai_config = self.config_service.ai_config_with_runtime_models().await?;
        let resolved = resolve_required_model_selector(
            model_id,
            |selector| ai_config.resolve_model_selection(selector),
            |model_ref| ai_config.resolve_model_reference(model_ref),
        )
        .map_err(|error| anyhow!(error.to_string()))?;
        if let Some(model) = ai_config.models.iter().find(|model| model.id == resolved) {
            model.validate_api_auth().map_err(anyhow::Error::msg)?;
        }
        Ok(resolved)
    }

    pub(crate) async fn apply_session_reasoning_preset(
        &self,
        model_id: &str,
        client: Arc<AIClient>,
        reasoning_preset: Option<&str>,
    ) -> Result<Arc<AIClient>> {
        let Some(reasoning_preset) = reasoning_preset
            .map(str::trim)
            .filter(|preset| !preset.is_empty())
        else {
            return Ok(client);
        };
        let ai_config = self.config_service.get_effective_ai_config().await?;
        let model = ai_config
            .models
            .iter()
            .find(|model| model.id == model_id)
            .ok_or_else(|| anyhow!("Model configuration not found: {}", model_id))?;
        let models_dev = load_models_dev_reasoning_catalog().await;
        let projection =
            project_model_reasoning_catalog(model, models_dev.catalog.as_deref(), &ai_config.proxy)
                .await;
        let Some(client) = apply_selected_reasoning_preset(&client, &projection, reasoning_preset)
        else {
            warn!(
                "Session reasoning preset is not available for the resolved model; falling back to model default: model_id={}, preset_id={}",
                model_id, reasoning_preset
            );
            return Ok(client);
        };

        Ok(Arc::new(client))
    }

    pub fn invalidate_cache(&self) {
        let mut cache = match self.client_cache.write() {
            Ok(cache) => cache,
            Err(poisoned) => {
                warn!("AI client cache write lock poisoned during invalidate_cache, recovering");
                poisoned.into_inner()
            }
        };
        let count = cache.len();
        cache.clear();
        info!("AI client cache cleared (removed {} clients)", count);
    }

    pub fn get_cache_size(&self) -> usize {
        let cache = match self.client_cache.read() {
            Ok(cache) => cache,
            Err(poisoned) => {
                warn!("AI client cache read lock poisoned during get_cache_size, recovering");
                poisoned.into_inner()
            }
        };
        cache.len()
    }

    pub fn invalidate_model(&self, model_id: &str) {
        let mut cache = match self.client_cache.write() {
            Ok(cache) => cache,
            Err(poisoned) => {
                warn!("AI client cache write lock poisoned during invalidate_model, recovering");
                poisoned.into_inner()
            }
        };
        let before = cache.len();
        cache.remove(model_id);
        if cache.len() != before {
            debug!("Client cache cleared for model: {}", model_id);
        }
    }

    pub(crate) async fn prepare_native_model_client(
        self: &Arc<Self>,
        model_id: &str,
        fingerprint: &str,
        reasoning_preset: Option<&str>,
        _lineage: Option<&str>,
        temperature: Option<f64>,
    ) -> Result<(
        Arc<AIClient>,
        Option<Arc<dyn super::account_client_source::AccountClientSource>>,
    )> {
        let prepared = self
            .prepare_native_model_candidate(
                model_id,
                fingerprint,
                reasoning_preset,
                temperature,
                None,
            )
            .await?;
        Ok((prepared.client, prepared.account_source))
    }

    pub(crate) async fn prepare_native_model_candidate(
        self: &Arc<Self>,
        model_id: &str,
        fingerprint: &str,
        reasoning_preset: Option<&str>,
        temperature: Option<f64>,
        required: Option<&openbitfun_core_types::ModelAccountOrigin>,
    ) -> Result<super::channel_client_source::PreparedChannel> {
        if required.is_some() {
            return Err(super::channel_client_source::ChannelReplayRequirement(
                "The original subscription account is unavailable for this history",
            )
            .into());
        }
        let client = self
            .get_client_by_approved_binding_with_reasoning_preset(
                model_id,
                fingerprint,
                reasoning_preset,
            )
            .await?;
        let client = if let Some(temperature) = temperature {
            let mut derived = (*client).clone();
            derived.config.temperature = Some(temperature);
            Arc::new(derived)
        } else {
            client
        };
        Ok(super::channel_client_source::PreparedChannel {
            model_id: model_id.into(),
            client,
            account_source: None,
            origin: None,
            credential_revision: None,
        })
    }

    async fn configured_model(
        &self,
        global_config: &crate::service::config::GlobalConfig,
        model_id: &str,
        expected_configuration_fingerprint: Option<&str>,
    ) -> Result<AIModelConfig> {
        configured_model_in_service(
            &self.config_service,
            global_config,
            model_id,
            expected_configuration_fingerprint,
        )
        .await
    }

    async fn get_or_create_client(
        &self,
        model_id: &str,
        expected_configuration_fingerprint: Option<&str>,
    ) -> Result<Arc<AIClient>> {
        let global_config: crate::service::config::GlobalConfig =
            self.config_service.get_config(None).await?;
        let normalized_model_id = model_id.trim().to_string();
        if normalized_model_id.is_empty() {
            return Err(anyhow!("Model configuration id is empty"));
        }
        debug!("Creating new AI client: model_id={}", normalized_model_id);
        let model_config = self
            .configured_model(
                &global_config,
                &normalized_model_id,
                expected_configuration_fingerprint,
            )
            .await?;
        let configuration_fingerprint = model_runtime_binding_fingerprint(&model_config);
        let stream_options = build_stream_options_for_model(&global_config.ai, Some(&model_config));

        let default_reasoning_preset = if model_config
            .reasoning
            .as_ref()
            .is_some_and(|config| config.default_preset.is_some())
        {
            let models_dev = load_models_dev_reasoning_catalog().await;
            let projection = project_model_reasoning_catalog(
                &model_config,
                models_dev.catalog.as_deref(),
                &global_config.ai.proxy,
            )
            .await;
            resolve_default_reasoning_preset(&projection).cloned()
        } else {
            None
        };
        {
            let cache = match self.client_cache.read() {
                Ok(cache) => cache,
                Err(poisoned) => {
                    warn!(
                        "AI client cache read lock poisoned during get_or_create_client, recovering"
                    );
                    poisoned.into_inner()
                }
            };
            if let Some(cached) = cache.get(&normalized_model_id) {
                if cached.client.config.api_key == model_config.api_key
                    && cached.configuration_fingerprint == configuration_fingerprint
                    && cached.default_reasoning_preset == default_reasoning_preset
                    && cached.client.stream_idle_timeout() == stream_options.idle_timeout
                    && cached.client.stream_ttft_timeout() == stream_options.ttft_timeout
                {
                    return Ok(cached.client.clone());
                }
            }
        }

        let ai_config = AIConfig::try_from(model_config.clone())
            .map_err(|e| anyhow!("AI configuration conversion failed: {}", e))?;
        let proxy_config = if global_config.ai.proxy.enabled {
            Some(global_config.ai.proxy.clone())
        } else {
            None
        };
        let mut client =
            AIClient::new_with_runtime_options(ai_config, proxy_config, stream_options);
        if let Some(preset) = default_reasoning_preset.as_ref() {
            client = client.with_model_reasoning_preset(preset);
        }
        let client = client.with_request_authorization(Arc::new(ApprovedModelRequest {
            config_service: self.config_service.clone(),
            model_id: model_config.id.clone(),
            fingerprint: configuration_fingerprint.clone(),
            static_key_digest: Sha256::digest(model_config.api_key.as_bytes()).into(),
        }));
        let client = Arc::new(client);

        {
            let mut cache = match self.client_cache.write() {
                Ok(cache) => cache,
                Err(poisoned) => {
                    warn!(
                        "AI client cache write lock poisoned during get_or_create_client, recovering"
                    );
                    poisoned.into_inner()
                }
            };
            cache.insert(
                normalized_model_id,
                CachedAIClient {
                    configuration_fingerprint,
                    default_reasoning_preset,
                    client: client.clone(),
                },
            );
        }

        debug!(
            "AI client created: model_id={}, name={}",
            model_config.id, model_config.name
        );

        Ok(client)
    }
}

#[cfg(test)]
#[path = "client_factory/connection_tests.rs"]
mod connection_tests;

static GLOBAL_AI_CLIENT_FACTORY: OnceLock<Arc<tokio::sync::RwLock<Option<Arc<AIClientFactory>>>>> =
    OnceLock::new();

impl AIClientFactory {
    /// Initialize the global AIClientFactory singleton
    pub async fn initialize_global() -> OpenBitFunResult<()> {
        if Self::is_global_initialized() {
            return Ok(());
        }

        info!("Initializing global AIClientFactory...");

        let config_service = get_global_config_service().await.map_err(|e| {
            OpenBitFunError::service(format!("Failed to get global config service: {}", e))
        })?;

        let factory = Arc::new(AIClientFactory::new(config_service));
        let wrapper = Arc::new(tokio::sync::RwLock::new(Some(factory)));

        GLOBAL_AI_CLIENT_FACTORY.set(wrapper).map_err(|_| {
            OpenBitFunError::service("Failed to initialize global AIClientFactory".to_string())
        })?;

        info!("Global AIClientFactory initialized");
        Ok(())
    }

    /// Get the global AIClientFactory instance
    pub async fn get_global() -> OpenBitFunResult<Arc<AIClientFactory>> {
        let wrapper = GLOBAL_AI_CLIENT_FACTORY.get().ok_or_else(|| {
            OpenBitFunError::service(
                "Global AIClientFactory not initialized. Call initialize_global() first."
                    .to_string(),
            )
        })?;

        let guard = wrapper.read().await;
        guard
            .as_ref()
            .ok_or_else(|| OpenBitFunError::service("Global AIClientFactory is None".to_string()))
            .map(Arc::clone)
    }

    pub fn is_global_initialized() -> bool {
        GLOBAL_AI_CLIENT_FACTORY.get().is_some()
    }

    /// Update the global AIClientFactory instance (used for config reload)
    pub async fn update_global(new_factory: Arc<AIClientFactory>) -> OpenBitFunResult<()> {
        let wrapper = GLOBAL_AI_CLIENT_FACTORY.get().ok_or_else(|| {
            OpenBitFunError::service("Global AIClientFactory not initialized".to_string())
        })?;

        {
            let mut guard = wrapper.write().await;
            *guard = Some(new_factory);
        }

        debug!("Global AIClientFactory updated");
        Ok(())
    }
}

pub async fn get_global_ai_client_factory() -> OpenBitFunResult<Arc<AIClientFactory>> {
    AIClientFactory::get_global().await
}

pub async fn initialize_global_ai_client_factory() -> OpenBitFunResult<()> {
    AIClientFactory::initialize_global().await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::AIClientFactory;
    use crate::infrastructure::PathManager;
    use crate::service::config::types::{
        model_runtime_binding_fingerprint, AIModelConfig, GlobalConfig,
    };
    use crate::service::config::{ConfigManagerSettings, ConfigService};
    use openbitfun_ai_adapters::{
        classify_model_selector, resolve_required_model_selector, ModelSelectorKind,
    };

    fn build_model(id: &str, name: &str, model_name: &str) -> AIModelConfig {
        AIModelConfig {
            id: id.to_string(),
            name: name.to_string(),
            model_name: model_name.to_string(),
            provider: "anthropic".to_string(),
            enabled: true,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn cached_client_refreshes_stream_timeouts_and_rotated_keys_without_reapproval() {
        let dir = tempfile::tempdir().unwrap();
        let config = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    dir.path().join("host"),
                ))),
                auto_save: false,
                backup_count: 0,
            })
            .await
            .unwrap(),
        );
        let mut model = AIModelConfig {
            id: "key-rotation".into(),
            name: "Key rotation".into(),
            provider: "openai".into(),
            model_name: "model".into(),
            enabled: true,
            base_url: "https://fixture.invalid".into(),
            api_key: "synthetic-old".into(),
            ..Default::default()
        };
        config
            .install_runtime_ai_model(model.clone())
            .await
            .unwrap();
        let factory = AIClientFactory::new_for_test(config.clone());
        let fingerprint = model_runtime_binding_fingerprint(&model);
        let old = factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await
            .unwrap();
        config
            .set_config("ai.stream_idle_timeout_secs", 73)
            .await
            .unwrap();
        let refreshed = factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await
            .unwrap();
        assert_eq!(
            refreshed.stream_idle_timeout(),
            Some(std::time::Duration::from_secs(73))
        );
        assert!(!Arc::ptr_eq(&old, &refreshed));
        assert!(Arc::ptr_eq(
            &refreshed,
            &factory
                .get_client_by_approved_binding(&model.id, &fingerprint)
                .await
                .unwrap()
        ));
        model.api_key = "synthetic-new".into();
        assert_eq!(model_runtime_binding_fingerprint(&model), fingerprint);
        config
            .install_runtime_ai_model(model.clone())
            .await
            .unwrap();
        let new = factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await
            .unwrap();
        assert_eq!(old.config.api_key, "synthetic-old");
        assert_eq!(new.config.api_key, "synthetic-new");
        assert!(!Arc::ptr_eq(&old, &new));
        assert_ne!(
            old.channel_replay_fingerprint(),
            new.channel_replay_fingerprint()
        );
    }

    #[tokio::test]
    async fn prepared_key_client_cannot_send_after_live_key_disable_or_binding_changes() {
        for change in ["key", "disable", "endpoint"] {
            let dir = tempfile::tempdir().unwrap();
            let config = Arc::new(
                ConfigService::with_settings(ConfigManagerSettings {
                    path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                        dir.path().join("host"),
                    ))),
                    auto_save: false,
                    backup_count: 0,
                })
                .await
                .unwrap(),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/chat/completions", listener.local_addr().unwrap());
            let mut model = AIModelConfig {
                id: "live-guard".into(),
                name: "Live guard".into(),
                provider: "openai".into(),
                model_name: "fixture".into(),
                enabled: true,
                base_url: url.clone(),
                request_url: Some(url),
                api_key: "synthetic-original".into(),
                ..Default::default()
            };
            config
                .install_runtime_ai_model(model.clone())
                .await
                .unwrap();
            let factory = AIClientFactory::new_for_test(config.clone());
            let client = factory
                .get_client_by_approved_binding(
                    &model.id,
                    &model_runtime_binding_fingerprint(&model),
                )
                .await
                .unwrap();
            match change {
                "key" => model.api_key = "synthetic-replacement".into(),
                "disable" => model.enabled = false,
                _ => model.base_url = "https://changed.invalid".into(),
            }
            config.install_runtime_ai_model(model).await.unwrap();
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(1),
                client.send_message_stream_once(
                    vec![openbitfun_core_types::Message::user("Continue".into())],
                    None,
                    None,
                ),
            )
            .await
            .expect("live guard must reject without waiting for a provider response");
            let error = result.err().expect("a stale prepared client must not send");
            let detail = error
                .downcast_ref::<openbitfun_core_types::errors::AiProviderError>()
                .unwrap();
            assert_eq!(
                detail.category,
                openbitfun_core_types::errors::ErrorCategory::InvalidRequest
            );
            assert!(
                detail.provider.is_none() && detail.http_status.is_none(),
                "local config rejection must not look like provider failure"
            );
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(20), listener.accept())
                    .await
                    .is_err(),
                "no provider connection may open after revocation"
            );
        }
    }

    #[tokio::test]
    async fn image_service_conflict_blocks_existing_bindings_and_prepared_clients() {
        use crate::service::config::types::{ImageServiceConfig, MediaConfig};
        use openbitfun_config_contracts::settings_mutations::model_providers::IMAGE_SERVICE_MODEL_REASON;
        let dir = tempfile::tempdir().unwrap();
        let config = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    dir.path().join("image-service-model"),
                ))),
                auto_save: true,
                backup_count: 0,
            })
            .await
            .unwrap(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let model = AIModelConfig {
            id: "saved-image-model".into(),
            name: "Saved model".into(),
            provider: "openai".into(),
            model_name: "fixture".into(),
            enabled: true,
            base_url: base_url.clone(),
            api_key: "synthetic-key".into(),
            ..Default::default()
        };
        config.set_config("ai.models", vec![&model]).await.unwrap();
        config
            .set_config("ai.default_models.primary", &model.id)
            .await
            .unwrap();

        let factory = AIClientFactory::new_for_test(config.clone());
        let stored: Vec<AIModelConfig> = config.get_config(Some("ai.models")).await.unwrap();
        let fingerprint = model_runtime_binding_fingerprint(&stored[0]);
        let prepared = factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await
            .unwrap();

        let mut media = MediaConfig {
            image_services: vec![ImageServiceConfig {
                id: "fixture-images".into(),
                model_name: model.model_name.clone(),
                api_key: "synthetic-key".into(),
                base_url,
                enabled: true,
                ..Default::default()
            }],
            ..Default::default()
        };
        config.set_config("media", &media).await.unwrap();
        let effective = config.get_effective_ai_config().await.unwrap();
        assert!(effective.resolve_model_selection(&model.id).is_none());
        assert!(effective.resolve_model_selection("primary").is_none());
        assert!(factory.get_client_resolved("primary").await.is_err());
        let bound = factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await;
        assert_eq!(bound.unwrap_err().to_string(), IMAGE_SERVICE_MODEL_REASON);

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            prepared.send_message_stream_once(
                vec![openbitfun_core_types::Message::user("Continue".into())],
                None,
                None,
            ),
        )
        .await
        .unwrap();
        assert!(result
            .err()
            .unwrap()
            .to_string()
            .contains(IMAGE_SERVICE_MODEL_REASON));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(20), listener.accept())
                .await
                .is_err()
        );

        media.image_services[0].enabled = false;
        config.set_config("media", &media).await.unwrap();
        assert!(factory.get_client_resolved("primary").await.is_ok());
        assert!(factory
            .get_client_by_approved_binding(&model.id, &fingerprint)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn runtime_model_is_available_to_ai_client_factory() {
        let dir = tempfile::tempdir().expect("temporary config directory");
        let config = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    dir.path().join("runtime-client"),
                ))),
                auto_save: true,
                backup_count: 0,
            })
            .await
            .expect("test ConfigService"),
        );
        let mut model = build_model("sdk:openai:fixture", "SDK fixture", "fixture-model");
        model.provider = "openai".to_string();
        model.base_url = "http://127.0.0.1:43123/v1".to_string();
        model.api_key = "fixture-secret".to_string();
        config.install_runtime_ai_model(model).await.unwrap();

        AIClientFactory::new(config)
            .get_client_by_id("sdk:openai:fixture")
            .await
            .expect("runtime model should resolve through the AI client factory");
    }

    #[tokio::test]
    async fn unsupported_channel_guard_rejects_primary_without_selecting_another_model() {
        use openbitfun_config_contracts::protected_account_models::{
            protect_account_models, ACCOUNT_MODEL_GUARD_KEY,
        };
        let dir = tempfile::tempdir().unwrap();
        let config = Arc::new(
            ConfigService::with_settings(ConfigManagerSettings {
                path_manager: Some(Arc::new(PathManager::with_user_root_for_tests(
                    dir.path().join("guard-client"),
                ))),
                auto_save: true,
                backup_count: 0,
            })
            .await
            .unwrap(),
        );
        let mut protected = build_model("guarded", "Guarded", "fixture-model");
        protected.channel_routing = Some(Default::default());
        let mut value = serde_json::json!({"ai":{"models":[protected]}});
        protect_account_models(&mut value);
        value["ai"]["models"][0]["metadata"][ACCOUNT_MODEL_GUARD_KEY]["version"] =
            serde_json::json!(99);
        let protected: AIModelConfig =
            serde_json::from_value(value["ai"]["models"][0].clone()).unwrap();
        config
            .set_config(
                "ai.models",
                vec![
                    protected,
                    build_model("legacy-other", "Other", "fixture-model"),
                ],
            )
            .await
            .unwrap();
        config
            .set_config("ai.default_models.primary", "guarded")
            .await
            .unwrap();
        let effective = config.get_effective_ai_config().await.unwrap();
        assert!(effective.resolve_model_selection("primary").is_none());
        let factory = AIClientFactory::new(config.clone());
        let error = factory.get_client_resolved("primary").await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("saved model binding could not be restored"),
            "{error}"
        );
        config
            .set_config("ai.default_models.fast", "guarded")
            .await
            .unwrap();
        config
            .set_config("ai.default_models.primary", "legacy-other")
            .await
            .unwrap();
        assert_eq!(
            factory.resolve_model_id("primary").await.unwrap(),
            "legacy-other"
        );
        assert!(factory
            .resolve_model_id("fast")
            .await
            .unwrap_err()
            .to_string()
            .contains("saved model binding could not be restored"));
    }

    #[test]
    fn resolve_model_reference_requires_a_config_id() {
        let mut config = GlobalConfig::default();
        config.ai.models = vec![build_model(
            "model-123",
            "Primary Chat",
            "claude-sonnet-4.5",
        )];

        assert_eq!(
            config.ai.resolve_model_reference("model-123"),
            Some("model-123".to_string())
        );
        assert_eq!(config.ai.resolve_model_reference("Primary Chat"), None);
        assert_eq!(config.ai.resolve_model_reference("claude-sonnet-4.5"), None);

        config.ai.models.push(build_model(
            "model-123",
            "Duplicate Config",
            "claude-sonnet-4.5-duplicate",
        ));
        assert_eq!(config.ai.resolve_model_reference("model-123"), None);
    }

    #[test]
    fn concrete_reserved_model_ids_remain_exact_config_references() {
        let mut config = GlobalConfig::default();
        config.ai.models = ["inherit", "primary", "fast", "default"]
            .into_iter()
            .map(|id| build_model(id, id, &format!("runtime-{id}")))
            .collect();

        for id in ["inherit", "primary", "fast", "default"] {
            assert_eq!(
                config.ai.resolve_model_reference(id),
                Some(id.to_string()),
                "approved concrete ids must bypass selector classification"
            );
        }
    }

    #[test]
    fn runtime_binding_fingerprint_tracks_identity_but_not_secret_rotation() {
        let mut model = build_model("model-123", "Provider", "runtime-model");
        model.base_url = "https://models.example/v1".to_string();
        model.api_key = "secret-one".to_string();
        let first = model_runtime_binding_fingerprint(&model);

        model.api_key = "secret-two".to_string();
        assert_eq!(model_runtime_binding_fingerprint(&model), first);

        model.base_url = "https://models.example/v2".to_string();
        assert_ne!(model_runtime_binding_fingerprint(&model), first);
    }

    #[test]
    fn default_and_empty_selectors_normalize_to_primary_for_client_lookup() {
        assert_eq!(
            classify_model_selector(" default "),
            ModelSelectorKind::Primary
        );
        assert_eq!(classify_model_selector(""), ModelSelectorKind::Primary);
        assert_eq!(
            classify_model_selector("model-primary"),
            ModelSelectorKind::Explicit("model-primary".to_string())
        );
    }

    #[test]
    fn resolve_fast_selection_falls_back_to_primary_when_fast_missing() {
        let mut config = GlobalConfig::default();
        config.ai.models = vec![build_model(
            "model-primary",
            "Primary Chat",
            "claude-sonnet-4.5",
        )];
        config.ai.default_models.primary = Some("model-primary".to_string());

        assert_eq!(
            resolve_required_model_selector(
                "fast",
                |selector| config.ai.resolve_model_selection(selector),
                |model_ref| config.ai.resolve_model_reference(model_ref),
            )
            .expect("fast should fall back to primary"),
            "model-primary"
        );
    }

    #[test]
    fn resolve_fast_selection_falls_back_to_primary_when_fast_is_stale() {
        let mut config = GlobalConfig::default();
        config.ai.models = vec![build_model(
            "model-primary",
            "Primary Chat",
            "claude-sonnet-4.5",
        )];
        config.ai.default_models.primary = Some("model-primary".to_string());
        config.ai.default_models.fast = Some("deleted-fast-model".to_string());

        assert_eq!(
            resolve_required_model_selector(
                "fast",
                |selector| config.ai.resolve_model_selection(selector),
                |model_ref| config.ai.resolve_model_reference(model_ref),
            )
            .expect("stale fast should fall back to primary"),
            "model-primary"
        );
    }
}
