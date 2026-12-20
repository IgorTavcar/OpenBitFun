//! Session model intent, legacy selection binding and concrete attempt resolution.
use super::*;
use crate::agentic::image_analysis::image_processing::ImageInputRequirement;

fn stored_model_selection(config: &SessionConfig) -> Option<ModelSelection> {
    if config.model_binding_policy != SessionModelBindingPolicy::ApprovedImmutable {
        if let Some(pool_id) = &config.model_pool_id {
            return Some(ModelSelection::Pool {
                pool_id: pool_id.clone(),
            });
        }
    }
    config
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| ModelSelection::Model {
            model_ref: id.into(),
        })
}

fn needs_legacy_model(session: &Session) -> bool {
    session.config.model_binding_policy == SessionModelBindingPolicy::Mutable
        && session.config.model_pool_id.is_none()
        && session
            .config
            .model_id
            .as_deref()
            .is_none_or(|id| id.trim().is_empty())
}

pub(crate) fn session_model_selection(
    session: &Session,
    ai: Option<&AIConfig>,
) -> OpenBitFunResult<ModelSelection> {
    if session.config.model_binding_policy == SessionModelBindingPolicy::Pool
        && session.config.model_pool_id.is_none()
    {
        return Err(OpenBitFunError::validation(
            "Pool session has no model pool selection",
        ));
    }
    if let Some(selection) = stored_model_selection(&session.config) {
        return Ok(selection);
    }
    if session.config.model_binding_policy == SessionModelBindingPolicy::ApprovedImmutable {
        return Err(OpenBitFunError::validation(
            "Approved immutable session has no concrete model id",
        ));
    }
    if session.config.model_routing.as_deref() == Some("smart")
        && session.kind != SessionKind::Subagent
    {
        return Ok(ModelSelection::Model {
            model_ref: "primary".into(),
        });
    }
    if let Some(model_ref) = get_agent_registry()
        .model_preference_for_agent(&session.agent_type, session.config.workspace_id.as_deref())?
    {
        return Ok(ModelSelection::Model { model_ref });
    }
    let ai = ai.ok_or_else(|| OpenBitFunError::config("AI configuration is unavailable"))?;
    Ok(ai
        .effective_model_selections()
        .map_err(OpenBitFunError::validation)?
        .mode)
}

/// A cold selector read projects the same selection as admission without acquiring a writer.
pub async fn read_session_model_target(
    mut session: Session,
) -> OpenBitFunResult<SessionModelTarget> {
    let needs_config =
        local_model_fallback_candidate(&session.config).is_some() || needs_legacy_model(&session);
    let ai = if needs_config {
        SessionManager::load_ai_config_for_session(&session.config).await?
    } else {
        None
    };
    if let Some(ai) = ai.as_ref() {
        if apply_unavailable_model_fallback(&mut session.config, ai).is_some() {
            session.config.reasoning_preset =
                SessionManager::normalize_session_reasoning_preset(&session, ai).await;
        }
    }
    let selection = session_model_selection(&session, ai.as_ref())?;
    if session.config.model_pool_id.is_none() && matches!(selection, ModelSelection::Pool { .. }) {
        session.config.reasoning_preset = None;
    }
    Ok(project_model_target(session, selection))
}

/// Raw projection for a child whose model selection has already been initialized.
pub fn session_model_target(session: Session) -> SessionModelTarget {
    let selection =
        stored_model_selection(&session.config).unwrap_or_else(|| ModelSelection::Model {
            model_ref: "primary".into(),
        });
    project_model_target(session, selection)
}

fn project_model_target(session: Session, selection: ModelSelection) -> SessionModelTarget {
    SessionModelTarget {
        session_id: session.session_id,
        selection,
        reasoning_preset: session.config.reasoning_preset,
        context_window_override: session.config.context_window_override,
        binding: session.config.model_pool_binding,
    }
}

pub(super) fn effective_session_model_selector(ai: &AIConfig, session: &Session) -> Option<String> {
    match session_model_selection(session, Some(ai)).ok()? {
        ModelSelection::Model { model_ref } => Some(model_ref),
        ModelSelection::Pool { .. } => None,
    }
}

impl SessionManager {
    /// Materialize an unbound legacy header before recording any new turn facts.
    /// Use the ordinary serialized model update and reject a stale admission snapshot.
    pub(crate) async fn bind_legacy_model_for_turn(
        &self,
        session: Session,
    ) -> OpenBitFunResult<Session> {
        if !needs_legacy_model(&session)
            || (session.kind != SessionKind::Subagent
                && session.config.model_routing.as_deref() == Some("smart"))
        {
            return Ok(session);
        }
        let ai = Self::load_ai_config_for_session(&session.config).await?;
        let selection = session_model_selection(&session, ai.as_ref())?;
        let facts = TurnAdmissionSessionFacts::from_session(&session);
        let (model_id, reasoning) = match &selection {
            ModelSelection::Model { model_ref } => (
                model_ref.as_str(),
                session.config.reasoning_preset.as_deref(),
            ),
            ModelSelection::Pool { .. } => ("", None),
        };
        self.update_session_selection_in_storage(
            None,
            &session.session_id,
            model_id,
            reasoning,
            None,
            None,
            true,
            Some(&selection),
            |current| {
                if facts.matches(current) {
                    Ok(())
                } else {
                    Err(OpenBitFunError::validation(
                        "Session selection changed before turn admission; retry the submission",
                    ))
                }
            },
        )
        .await
    }

    pub(crate) async fn session_title_client(
        &self,
        session: &Session,
        ai_config: &AIConfig,
        admitted: Option<(&str, &str)>,
        factory: &crate::infrastructure::ai::AIClientFactory,
    ) -> OpenBitFunResult<Arc<crate::infrastructure::ai::AIClient>> {
        match &ai_config.task_models.session_title {
            crate::service::config::types::TaskModelSelection::Fixed { model_id } => {
                factory.get_client_resolved(model_id).await
            }
            crate::service::config::types::TaskModelSelection::Inherit => {
                return self
                    .session_title_main_client(session, ai_config, admitted, factory)
                    .await;
            }
        }
        .map_err(|e| OpenBitFunError::AIClient(format!("Failed to get AI client: {}", e)))
    }

    pub(super) async fn session_title_main_client(
        &self,
        session: &Session,
        ai_config: &AIConfig,
        admitted: Option<(&str, &str)>,
        factory: &crate::infrastructure::ai::AIClientFactory,
    ) -> OpenBitFunResult<Arc<crate::infrastructure::ai::AIClient>> {
        let (model_id, fingerprint) = match admitted {
            Some((id, fingerprint)) => (id.to_owned(), fingerprint.to_owned()),
            None => {
                self.resolve_session_model_binding(
                    session,
                    ai_config,
                    None,
                    None,
                    ImageInputRequirement::None,
                )
                .await?
            }
        };
        factory
            .get_client_by_approved_binding(&model_id, &fingerprint)
            .await
            .map_err(|e| {
                OpenBitFunError::AIClient(format!("Failed to get session title model: {e}"))
            })
    }

    /// Resolve a concrete attempt using the session owner's catalog and pool router.
    pub(crate) async fn resolve_session_model_binding(
        &self,
        session: &Session,
        ai_config: &AIConfig,
        frozen_model_id: Option<&str>,
        frozen_model_binding_fingerprint: Option<&str>,
        image_requirement: ImageInputRequirement,
    ) -> OpenBitFunResult<(String, String)> {
        if matches!(
            session.config.model_binding_policy,
            SessionModelBindingPolicy::ApprovedImmutable
        ) {
            let model_id = session
                .config
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|model_id| !model_id.is_empty())
                .ok_or_else(|| {
                    OpenBitFunError::AIClient(
                        "Approved immutable session has no concrete model id".to_string(),
                    )
                })?;
            let expected_fingerprint = session
                .config
                .model_binding_fingerprint
                .as_deref()
                .ok_or_else(|| {
                    OpenBitFunError::AIClient(
                        "Approved immutable session has no model binding fingerprint".to_string(),
                    )
                })?;
            let mut matches = ai_config
                .models
                .iter()
                .filter(|model| model.enabled && model.id == model_id);
            let model = matches.next().ok_or_else(|| {
                OpenBitFunError::AIClient(format!(
                    "Approved model configuration is unavailable: {}",
                    model_id
                ))
            })?;
            if matches.next().is_some()
                || model_runtime_binding_fingerprint(model) != expected_fingerprint
            {
                return Err(OpenBitFunError::AIClient(format!(
                    "Approved model binding changed before execution: {}",
                    model_id
                )));
            }
            return Ok((model_id.to_string(), expected_fingerprint.to_string()));
        }

        let selection = if let Some(id) = frozen_model_id
            .filter(|id| !id.trim().is_empty())
            .filter(|_| session.config.model_pool_id.is_none())
        {
            ModelSelection::Model {
                model_ref: id.into(),
            }
        } else {
            session_model_selection(session, Some(ai_config))?
        };
        let configured_model_id = match selection {
            ModelSelection::Pool { pool_id } => {
                return self
                    .model_pools
                    .preview_session_pool(session, &pool_id, image_requirement)
                    .await
            }
            ModelSelection::Model { model_ref } => model_ref,
        };
        // Retained smart records still use their primary slot while release
        // routing is closed. An explicit manual choice clears this policy in
        // SessionManager; reads and execution never rewrite the saved record.
        let configured_model_id = if session.config.model_routing.as_deref() == Some("smart")
            && session.config.model_binding_policy != SessionModelBindingPolicy::ApprovedImmutable
            && session.kind != crate::agentic::core::SessionKind::Subagent
        {
            "primary".to_string()
        } else {
            configured_model_id
        };
        let model_id = Self::resolve_model_id_for_turn_selection(
            ai_config,
            &configured_model_id,
            frozen_model_id,
        )?;
        let model = ai_config
            .models
            .iter()
            .find(|model| model.enabled && model.id == model_id)
            .ok_or_else(|| {
                if frozen_model_id.is_some() {
                    OpenBitFunError::Validation(format!(
                        "Frozen dialog turn model contract is unavailable: {model_id}"
                    ))
                } else {
                    OpenBitFunError::AIClient(format!(
                        "Dialog turn model configuration is unavailable: {model_id}"
                    ))
                }
            })?;
        let model_binding_fingerprint = model_runtime_binding_fingerprint(model);
        if frozen_model_binding_fingerprint
            .is_some_and(|expected| expected != model_binding_fingerprint)
        {
            return Err(OpenBitFunError::Validation(format!(
                "Frozen dialog turn model contract changed before execution: model_id={model_id}"
            )));
        }
        Ok((model_id, model_binding_fingerprint))
    }

    pub(crate) fn resolve_model_id_for_turn_selection(
        ai_config: &AIConfig,
        configured_model_id: &str,
        frozen_model_id: Option<&str>,
    ) -> OpenBitFunResult<String> {
        if let Some(frozen_model_id) = frozen_model_id
            .map(str::trim)
            .filter(|model_id| !model_id.is_empty())
        {
            return ai_config
                .resolve_model_reference(frozen_model_id)
                .ok_or_else(|| {
                    OpenBitFunError::Validation(format!(
                        "Frozen dialog turn model contract is unavailable: {frozen_model_id}"
                    ))
                });
        }

        // A reference to one of this device's models qualified with its own
        // id reads as the plain model id.
        let configured_model_id =
            crate::service::fleet::models::local_model_ref(configured_model_id);
        let configured_model_id = configured_model_id.trim();
        let selector = if configured_model_id.is_empty() || configured_model_id == "default" {
            "primary"
        } else {
            configured_model_id
        };
        if let Some(resolved) = ai_config.resolve_model_selection(selector) {
            return Ok(resolved);
        }
        // Another device's model that this host cannot resolve now fails the
        // turn with its reason; it never silently runs the primary model.
        if let Some(error) = crate::service::fleet::models::unresolved_model_error(selector) {
            return Err(OpenBitFunError::AIClient(error));
        }
        ai_config.resolve_model_selection("primary").ok_or_else(|| {
            OpenBitFunError::AIClient(
                "Dialog turn model could not resolve a concrete primary model".to_string(),
            )
        })
    }
}
