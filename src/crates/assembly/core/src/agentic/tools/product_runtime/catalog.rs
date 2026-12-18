//! Product tool catalog, manifest, and GetToolSpec runtime owner.

use crate::agentic::agents::{get_agent_registry, AgentToolPolicyOverrides};
use crate::agentic::tools::framework::{Tool, ToolExposure, ToolResult};
use crate::agentic::tools::implementations::agent_collaboration::with_collaboration_model_policy;
use crate::agentic::tools::implementations::skills::core_skills::whiteboard_entry;
use crate::agentic::tools::registry::{get_global_tool_registry, ToolRef, ToolRegistry};
use crate::agentic::tools::tool_context_runtime::ToolUseContext;
use crate::util::types::ToolDefinition;
#[cfg(feature = "ptc-runtime")]
use openbitfun_agent_tools::{
    ptc_run_code_description_for_language, ptc_run_code_input_schema_for_language,
    render_ptc_sdk_with_options, render_ptc_tool_calling_guide_for_language, PtcToolContract,
    PTC_LANGUAGE_CONTEXT_KEY, PTC_RUN_CODE_TOOL_NAME, PTC_TOOL_PRESENTATION_CONTEXT_KEY,
    PTC_TOOL_PRESENTATION_MODE,
};
use openbitfun_agent_tools::{
    resolve_contextual_tool_manifest, resolve_contextual_visible_tools, ContextualToolManifest,
    ContextualVisibleTools, DynamicToolInfo, GetToolSpecCatalogProvider,
    GetToolSpecCatalogSnapshot, GetToolSpecDeferredToolSummary, GetToolSpecExecutionError,
    GetToolSpecRuntime, ToolCatalogRuntime, ToolCatalogSnapshotProvider, ToolManifestDefinition,
    CALL_DEFERRED_TOOL_NAME, GET_TOOL_SPEC_TOOL_NAME,
};
#[cfg(feature = "ptc-runtime")]
use openbitfun_core_types::PtcLanguage;
use openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS;
use serde::Serialize;
#[cfg(feature = "ptc-runtime")]
use serde_json::json;
use serde_json::Value;
use std::sync::Arc;

const DEFERRED_TOOL_LOADING_CONTEXT_KEY: &str = "enable_deferred_tool_loading";

/// Read-only tool catalog DTO returned by `get_all_tools_info`.
///
/// Owned by Core so both the Desktop Tauri command and the CLI Peer Host
/// `get_all_tools_info` handler return the same shape — a controller cannot
/// tell "CLI Host doesn't support catalog query" from "the runtime really has
/// no tools", and a Peer must not answer with a different DTO than Desktop.
/// Field names are snake_case to match the existing Web UI `ToolInfo` contract.
#[derive(Debug, Clone, Serialize)]
pub struct ToolInfoDto {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(default)]
    pub output_schema: Value,
    pub is_readonly: bool,
    pub is_concurrency_safe: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_info: Option<DynamicToolInfo>,
}

/// Build the catalog DTO for one tool.
///
/// Mirrors the former Desktop `build_tool_info` exactly: same description
/// fallback, same `input_schema_for_model`, same `is_concurrency_safe(None)`,
/// same `dynamic_tool_info`. Desktop now delegates here; CLI reuses the same
/// path so the two hosts never drift.
pub async fn build_tool_info(tool: &Arc<dyn Tool>) -> ToolInfoDto {
    with_collaboration_model_policy(async {
        let description = tool
            .description()
            .await
            .unwrap_or_else(|_| "No description available".to_string());
        ToolInfoDto {
            name: tool.name().to_string(),
            description,
            input_schema: tool.input_schema_for_model().await,
            output_schema: tool.output_schema(),
            is_readonly: tool.is_readonly(),
            is_concurrency_safe: tool.is_concurrency_safe(None),
            dynamic_info: tool.dynamic_tool_info(),
        }
    })
    .await
}

/// Build the catalog DTO for every tool in the global registry, in registry
/// order. This is the Core-owned implementation behind the
/// `get_all_tools_info` HostInvoke command on both Desktop and CLI Peer Hosts.
pub async fn build_all_tools_info() -> Vec<ToolInfoDto> {
    let tools = get_global_tool_registry().read().await.get_all_tools();
    let mut infos = Vec::with_capacity(tools.len());
    for tool in &tools {
        infos.push(build_tool_info(tool).await);
    }
    infos
}

#[derive(Debug, Clone)]
pub struct ResolvedToolManifest {
    pub(crate) whiteboard_skill:
        Option<openbitfun_agent_runtime::skill_agent_snapshot::SkillSnapshotEntry>,
    pub allowed_tool_names: Vec<String>,
    pub tool_definitions: Vec<ToolDefinition>,
    pub deferred_tool_names: Vec<String>,
    pub deferred_tool_summaries: Vec<GetToolSpecDeferredToolSummary>,
    #[cfg(feature = "ptc-runtime")]
    pub ptc_tool_calling_guide: Option<String>,
    #[cfg(feature = "ptc-runtime")]
    pub ptc_direct_tool_names: Vec<String>,
    pub catalog_generation: u64,
}

impl ResolvedToolManifest {
    pub fn is_ptc_mode(&self) -> bool {
        #[cfg(feature = "ptc-runtime")]
        {
            self.ptc_tool_calling_guide.is_some()
        }
        #[cfg(not(feature = "ptc-runtime"))]
        {
            false
        }
    }

    /// True when `tool_name` is directly callable by the model in this manifest
    /// (native tool definition OR direct binding inside Code Mode `RunCode`).
    pub fn exposes_direct_tool(&self, tool_name: &str) -> bool {
        #[cfg(feature = "ptc-runtime")]
        if self.ptc_tool_calling_guide.is_some() {
            return self
                .ptc_direct_tool_names
                .iter()
                .any(|name| name == tool_name);
        }
        self.tool_definitions
            .iter()
            .any(|definition| definition.name == tool_name)
    }

    /// All tool names reachable in this manifest (direct + deferred), used to
    /// compute runtime context requirements identically in native and Code Mode.
    pub fn all_visible_tool_names(&self) -> Vec<&str> {
        let mut names: Vec<&str> = Vec::new();
        #[cfg(feature = "ptc-runtime")]
        if self.ptc_tool_calling_guide.is_some() {
            names.extend(self.ptc_direct_tool_names.iter().map(String::as_str));
            names.extend(self.deferred_tool_names.iter().map(String::as_str));
            return names;
        }
        names.extend(
            self.tool_definitions
                .iter()
                .map(|definition| definition.name.as_str()),
        );
        names.extend(self.deferred_tool_names.iter().map(String::as_str));
        names
    }
}

#[derive(Clone)]
pub struct ResolvedVisibleTools {
    pub direct_tools: Vec<Arc<dyn Tool>>,
    pub deferred_tools: Vec<Arc<dyn Tool>>,
}

// Only these built-in calls have a model-facing progress field. Never reserve
// a parameter on arbitrary plugin, MCP or deferred tool schemas.
fn supports_activity_label(name: &str) -> bool {
    matches!(
        name,
        "Read"
            | "LS"
            | "Glob"
            | "Grep"
            | "Edit"
            | "Write"
            | "Delete"
            | "ExecCommand"
            | "WriteStdin"
            | "ExecControl"
            | "RunCode"
            | "WebSearch"
            | "WebFetch"
    )
}

const ACTIVITY_LABEL: &str = "activity_label";

pub(crate) fn strip_activity_label(name: &str, arguments: &mut Value) {
    if supports_activity_label(name) {
        if let Some(args) = arguments.as_object_mut() {
            args.remove(ACTIVITY_LABEL);
        }
    }
}

fn to_core_tool_definition(mut definition: ToolManifestDefinition) -> ToolDefinition {
    // Ask for the label first so it can be displayed even while a large
    // program or file payload is still streaming. Older calls omit it.
    if supports_activity_label(&definition.name) {
        let schema = &mut definition.parameters;
        schema["properties"][ACTIVITY_LABEL] = serde_json::json!({
            "type": "string",
            "description": "Write first. Name the current goal in the user's language, e.g. 'Checking sign-in redirects'. One short phrase, no commands, counts, secrets or results."
        });
        if let Some(order) = schema
            .get_mut("x-property-order")
            .and_then(Value::as_array_mut)
        {
            order.insert(0, Value::String(ACTIVITY_LABEL.into()));
        } else {
            // Providers otherwise put required fields (e.g. Write's entire
            // payload) before any optional property.
            schema["x-property-order"] = serde_json::json!([ACTIVITY_LABEL]);
        }
    }
    ToolDefinition {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
    }
}

impl From<ContextualVisibleTools<dyn Tool>> for ResolvedVisibleTools {
    fn from(value: ContextualVisibleTools<dyn Tool>) -> Self {
        Self {
            direct_tools: value.direct_tools,
            deferred_tools: value.deferred_tools,
        }
    }
}

impl From<ContextualToolManifest<dyn Tool>> for ResolvedToolManifest {
    fn from(value: ContextualToolManifest<dyn Tool>) -> Self {
        let deferred_tool_summaries = value
            .deferred_tools
            .iter()
            .map(|tool| GetToolSpecDeferredToolSummary {
                name: tool.name().to_string(),
                short_description: match tool.dynamic_tool_info() {
                    Some(info) if info.mcp.is_some() => None,
                    _ => Some(tool.short_description()),
                },
            })
            .collect();

        Self {
            whiteboard_skill: None,
            allowed_tool_names: value.allowed_tool_names,
            tool_definitions: value
                .tool_definitions
                .into_iter()
                .map(to_core_tool_definition)
                .collect(),
            deferred_tool_names: value.deferred_tool_names,
            deferred_tool_summaries,
            #[cfg(feature = "ptc-runtime")]
            ptc_tool_calling_guide: None,
            #[cfg(feature = "ptc-runtime")]
            ptc_direct_tool_names: Vec::new(),
            catalog_generation: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ProductToolCatalogProvider;

pub(crate) type ProductGetToolSpecRuntime<'a> =
    GetToolSpecRuntime<'a, dyn Tool, ToolUseContext, ProductToolCatalogProvider>;

pub(crate) type ProductToolCatalogRuntime<'a> =
    ToolCatalogRuntime<'a, dyn Tool, ToolUseContext, ProductToolCatalogProvider>;

#[async_trait::async_trait]
impl ToolCatalogSnapshotProvider<dyn Tool> for ProductToolCatalogProvider {
    async fn tool_snapshot(&self) -> Vec<ToolRef> {
        let registry = get_global_tool_registry();
        let registry = registry.read().await;
        registry.get_all_tools()
    }
}

#[async_trait::async_trait]
impl GetToolSpecCatalogProvider<dyn Tool, ToolUseContext> for ProductToolCatalogProvider {
    async fn deferred_tools_for_get_tool_spec(
        &self,
        context: Option<&ToolUseContext>,
    ) -> Result<Vec<ToolRef>, String> {
        match context {
            Some(context) => self
                .get_tool_spec_snapshot(context, &[])
                .await
                .map(|snapshot| snapshot.deferred_tools),
            None => Ok(self.default_deferred_tools().await),
        }
    }

    async fn available_tools_for_get_tool_spec(
        &self,
        context: Option<&ToolUseContext>,
    ) -> Result<Vec<ToolRef>, String> {
        match context {
            Some(context) => self
                .get_tool_spec_snapshot(context, &[])
                .await
                .map(|mut snapshot| {
                    snapshot.direct_tools.extend(snapshot.deferred_tools);
                    snapshot.direct_tools
                }),
            None => Ok(self.default_deferred_tools().await),
        }
    }

    async fn get_tool_spec_snapshot(
        &self,
        context: &ToolUseContext,
        _names: &[&str],
    ) -> Result<GetToolSpecCatalogSnapshot<dyn Tool>, String> {
        let agent_type = context
            .agent_type
            .as_deref()
            .ok_or_else(|| "GetToolSpec requires agent type context".to_string())?;
        let policy = get_agent_registry()
            .get_agent_tool_policy(agent_type, context.workspace_id())
            .await;
        let (catalog_generation, visible) =
            product_visible_snapshot(&policy.allowed_tools, &policy.exposure_overrides, context)
                .await;
        Ok(GetToolSpecCatalogSnapshot {
            catalog_generation,
            direct_tools: visible.direct_tools,
            deferred_tools: visible.deferred_tools,
        })
    }

    async fn catalog_generation(&self) -> u64 {
        let registry = get_global_tool_registry();
        let generation = registry.read().await.current_snapshot_generation();
        generation
    }
}

impl ProductToolCatalogProvider {
    fn deferred_tool_loading_enabled(context: &ToolUseContext) -> bool {
        context
            .custom_data
            .get(DEFERRED_TOOL_LOADING_CONTEXT_KEY)
            .and_then(|value| {
                value
                    .as_bool()
                    .or_else(|| value.as_str().and_then(|value| value.parse::<bool>().ok()))
            })
            .unwrap_or(true)
    }

    fn resolve_manifest_inputs(
        allowed_tools: &[String],
        exposure_overrides: &AgentToolPolicyOverrides,
        context: &ToolUseContext,
    ) -> (Vec<String>, AgentToolPolicyOverrides) {
        let mut allowed_tools = allowed_tools
            .iter()
            .filter(|tool_name| context.runtime_tool_restrictions.is_tool_allowed(tool_name))
            .cloned()
            .collect::<Vec<_>>();
        // Auto-admit FindSkill whenever Skill is allowed (for legacy/custom configs
        // that predate FindSkill), unless runtime restrictions explicitly deny it.
        if allowed_tools.iter().any(|name| name == "Skill")
            && !allowed_tools.iter().any(|name| name == "FindSkill")
            && context
                .runtime_tool_restrictions
                .is_tool_allowed("FindSkill")
        {
            allowed_tools.push("FindSkill".to_string());
        }
        if Self::deferred_tool_loading_enabled(context) {
            return (allowed_tools, exposure_overrides.clone());
        }

        let allowed_tools = allowed_tools
            .into_iter()
            .filter(|tool_name| {
                tool_name != GET_TOOL_SPEC_TOOL_NAME && tool_name != CALL_DEFERRED_TOOL_NAME
            })
            .collect::<Vec<_>>();
        let exposure_overrides = allowed_tools
            .iter()
            .map(|tool_name| (tool_name.clone(), ToolExposure::Direct))
            .collect();

        (allowed_tools, exposure_overrides)
    }

    async fn default_deferred_tools(&self) -> Vec<ToolRef> {
        let registry = get_global_tool_registry();
        let registry = registry.read().await;
        registry
            .get_all_tools()
            .into_iter()
            .filter(|tool| tool.default_exposure() == ToolExposure::Deferred)
            .collect()
    }
}

pub(crate) fn product_get_tool_spec_runtime(
    provider: &ProductToolCatalogProvider,
) -> ProductGetToolSpecRuntime<'_> {
    GetToolSpecRuntime::new(provider, GET_TOOL_SPEC_TOOL_NAME)
}

pub(crate) fn product_tool_catalog_runtime(
    provider: &ProductToolCatalogProvider,
) -> ProductToolCatalogRuntime<'_> {
    ToolCatalogRuntime::new(provider, GET_TOOL_SPEC_TOOL_NAME)
}

pub(crate) async fn resolve_product_visible_tools(
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> ContextualVisibleTools<dyn Tool> {
    product_visible_snapshot(allowed_tools, exposure_overrides, context)
        .await
        .1
}

async fn product_visible_snapshot(
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> (u64, ContextualVisibleTools<dyn Tool>) {
    let (mut allowed_tools, exposure_overrides) =
        ProductToolCatalogProvider::resolve_manifest_inputs(
            allowed_tools,
            exposure_overrides,
            context,
        );
    let (generation, tool_snapshot) =
        contextual_tool_snapshot(&get_global_tool_registry(), context).await;
    append_selected_plugin_tool_names(&mut allowed_tools, &tool_snapshot, context).await;
    let visible = resolve_contextual_visible_tools(
        &tool_snapshot,
        &allowed_tools,
        &exposure_overrides,
        context,
        GET_TOOL_SPEC_TOOL_NAME,
    )
    .await;
    (generation, visible)
}

pub(crate) async fn resolve_product_tool_manifest(
    registry: &tokio::sync::RwLock<ToolRegistry>,
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> ContextualToolManifest<dyn Tool> {
    with_collaboration_model_policy(async {
        let (mut allowed_tools, exposure_overrides) =
            ProductToolCatalogProvider::resolve_manifest_inputs(
                allowed_tools,
                exposure_overrides,
                context,
            );
        let (_, tool_snapshot) = contextual_tool_snapshot(registry, context).await;
        append_selected_plugin_tool_names(&mut allowed_tools, &tool_snapshot, context).await;
        #[cfg_attr(not(feature = "ptc-runtime"), allow(unused_mut))]
        let mut manifest = resolve_contextual_tool_manifest(
            &tool_snapshot,
            &allowed_tools,
            &exposure_overrides,
            context,
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await;

        #[cfg(feature = "ptc-runtime")]
        if context_is_ptc_mode(context) {
            // PTC keeps deferred tools out of the initial full schema. Their
            // generated SDK is attached to the prompt reminder by the resolved
            // manifest facade below.
            let language = ptc_language(context);
            manifest.tool_definitions = vec![ToolManifestDefinition::new(
                PTC_RUN_CODE_TOOL_NAME,
                ptc_run_code_description_for_language(language),
                ptc_run_code_input_schema_for_language(language),
            )];
            if !manifest
                .allowed_tool_names
                .iter()
                .any(|name| name == PTC_RUN_CODE_TOOL_NAME)
            {
                manifest
                    .allowed_tool_names
                    .push(PTC_RUN_CODE_TOOL_NAME.to_string());
            }
        }

        manifest
    })
    .await
}

#[cfg(feature = "ptc-runtime")]
fn context_is_ptc_mode(context: &ToolUseContext) -> bool {
    context
        .custom_data
        .get(PTC_TOOL_PRESENTATION_CONTEXT_KEY)
        .and_then(Value::as_str)
        .is_some_and(|mode| mode.eq_ignore_ascii_case(PTC_TOOL_PRESENTATION_MODE))
        || context
            .agent_type
            .as_deref()
            .is_some_and(|agent| agent.eq_ignore_ascii_case("PTC"))
}

#[cfg(feature = "ptc-runtime")]
fn ptc_language(context: &ToolUseContext) -> PtcLanguage {
    context
        .custom_data
        .get(PTC_LANGUAGE_CONTEXT_KEY)
        .and_then(Value::as_str)
        .map(|language| {
            if language.eq_ignore_ascii_case("python") {
                PtcLanguage::Python
            } else {
                PtcLanguage::TypeScript
            }
        })
        .unwrap_or_default()
}

#[cfg(feature = "ptc-runtime")]
async fn build_ptc_contracts(
    tools: &[ToolRef],
    deferred_tool_names: &[String],
    context: &ToolUseContext,
) -> Vec<PtcToolContract> {
    let mut contracts = Vec::with_capacity(tools.len());
    for tool in tools {
        // The deferred gateways are host implementation details. PTC programs
        // receive the same direct snapshot as native model calls and must use
        // the generated binding for a concrete tool, never the gateway itself.
        if matches!(
            tool.name(),
            GET_TOOL_SPEC_TOOL_NAME | CALL_DEFERRED_TOOL_NAME | PTC_RUN_CODE_TOOL_NAME
        ) {
            continue;
        }
        let is_deferred = deferred_tool_names.iter().any(|name| name == tool.name());
        let description = if is_deferred {
            // MCP descriptions are often long provider-authored prose. The
            // initial PTC SDK only needs to identify the binding as deferred;
            // the full description and schema arrive from getToolSpec.
            if tool
                .dynamic_tool_info()
                .is_some_and(|info| info.mcp.is_some())
            {
                String::new()
            } else {
                tool.short_description()
            }
        } else {
            tool.description_with_context(Some(context))
                .await
                .unwrap_or_else(|_| "No description available".to_string())
        };
        let output_schema = if is_deferred {
            // The full result contract is loaded by tools.getToolSpec. Keeping
            // this placeholder also prevents dynamic providers from doing
            // definition work while the initial PTC SDK is rendered.
            json!({})
        } else {
            tool.output_schema()
        };
        let output_schema = if output_schema
            .as_object()
            .is_some_and(serde_json::Map::is_empty)
        {
            // Keep tools without a stable contract callable in PTC while making
            // the fallback explicit in the generated SDK, matching the
            // provider-neutral JsonValue contract used by the reference
            // harness.
            json!({
                "anyOf": [
                    {"type": "null"},
                    {"type": "boolean"},
                    {"type": "number"},
                    {"type": "string"},
                    {"type": "array", "items": {}},
                    {"type": "object", "additionalProperties": true}
                ]
            })
        } else {
            output_schema
        };
        contracts.push(PtcToolContract {
            name: tool.name().to_string(),
            description,
            input_schema: if is_deferred {
                json!({})
            } else {
                tool.input_schema_for_model_with_context(Some(context))
                    .await
            },
            output_schema,
            is_readonly: tool.is_readonly(),
            is_concurrency_safe: tool.is_concurrency_safe(None),
            is_deferred,
        });
    }
    contracts
}

async fn append_selected_plugin_tool_names(
    allowed_tools: &mut Vec<String>,
    tool_snapshot: &[ToolRef],
    context: &ToolUseContext,
) {
    #[cfg(feature = "opencode-plugin-host")]
    if !context.is_remote() {
        for tool in tool_snapshot {
            let name = tool.name();
            if tool.dynamic_provider_id() != Some("opencode-plugin")
                || !context.runtime_tool_restrictions.is_tool_allowed(name)
                || allowed_tools.iter().any(|allowed| allowed == name)
                || !tool.is_available_in_context(Some(context)).await
            {
                continue;
            }
            allowed_tools.push(name.to_string());
        }
    }
    #[cfg(not(feature = "opencode-plugin-host"))]
    let _ = (allowed_tools, tool_snapshot, context);
}

async fn contextual_tool_snapshot(
    registry: &tokio::sync::RwLock<ToolRegistry>,
    context: &ToolUseContext,
) -> (u64, Vec<ToolRef>) {
    #[cfg(feature = "external-sources")]
    if !context.is_remote() {
        crate::external_sources::ensure_external_source_workspace_runtime(context.workspace_id())
            .await;
    }
    #[cfg(not(feature = "external-sources"))]
    let _ = context;
    // Bind the generation to the same registry read as the tool handles.
    let (generation, tools) = {
        let registry = registry.read().await;
        (
            registry.current_snapshot_generation(),
            registry.get_all_tools(),
        )
    };
    #[cfg(feature = "external-sources")]
    let tools = tools
        .into_iter()
        .filter_map(|tool| crate::external_tools::resolve_external_tool_for_context(tool, context))
        .collect();
    (generation, tools)
}

pub(crate) async fn resolve_product_resolved_visible_tools(
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> ResolvedVisibleTools {
    resolve_product_visible_tools(allowed_tools, exposure_overrides, context)
        .await
        .into()
}

pub(crate) async fn resolve_product_resolved_tool_manifest(
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> ResolvedToolManifest {
    resolved_manifest_from_registry(
        get_global_tool_registry().as_ref(),
        allowed_tools,
        exposure_overrides,
        context,
    )
    .await
}

pub(crate) async fn resolved_manifest_from_registry(
    registry: &tokio::sync::RwLock<ToolRegistry>,
    allowed_tools: &[String],
    exposure_overrides: &AgentToolPolicyOverrides,
    context: &ToolUseContext,
) -> ResolvedToolManifest {
    with_collaboration_model_policy(async {
        let contextual_manifest =
            resolve_product_tool_manifest(registry, allowed_tools, exposure_overrides, context)
                .await;
        let direct = |name: &str| {
            contextual_manifest
                .direct_tools
                .iter()
                .any(|tool| tool.name() == name)
        };
        let has_board = contextual_manifest
            .deferred_tool_names
            .iter()
            .any(|name| WHITEBOARD_SCENE_TOOLS.contains(&name.as_str()));
        let whiteboard_skill = if has_board && direct("Skill") && direct("FindSkill") {
            whiteboard_entry(context.agent_type.as_deref().unwrap_or_default()).await
        } else {
            None
        };
        let advertise_board_tools = whiteboard_skill.is_none();
        // Project discovery only. GetToolSpec, CallDeferredTool and nested PTC
        // calls must retain exactly the same admission and availability checks.
        let listed = |name: &str| advertise_board_tools || !WHITEBOARD_SCENE_TOOLS.contains(&name);
        #[cfg(feature = "ptc-runtime")]
        let (ptc_tool_calling_guide, ptc_direct_tool_names) = if context_is_ptc_mode(context) {
            let include_deferred_tool_apis =
                ProductToolCatalogProvider::deferred_tool_loading_enabled(context)
                    && !contextual_manifest.deferred_tool_names.is_empty();
            let direct_names = contextual_manifest
                .direct_tools
                .iter()
                .map(|tool| tool.name())
                .filter(|name| {
                    !matches!(
                        *name,
                        GET_TOOL_SPEC_TOOL_NAME | CALL_DEFERRED_TOOL_NAME | PTC_RUN_CODE_TOOL_NAME
                    )
                })
                .map(str::to_string)
                .collect::<Vec<_>>();
            let mut ptc_tools = contextual_manifest.direct_tools.clone();
            for tool in &contextual_manifest.deferred_tools {
                if !listed(tool.name()) {
                    continue;
                }
                if !ptc_tools
                    .iter()
                    .any(|existing| existing.name() == tool.name())
                {
                    ptc_tools.push(tool.clone());
                }
            }
            let contracts = build_ptc_contracts(
                &ptc_tools,
                &contextual_manifest.deferred_tool_names,
                context,
            )
            .await;
            let language = ptc_language(context);
            let sdk_source =
                render_ptc_sdk_with_options(&contracts, language, include_deferred_tool_apis);
            (
                Some(render_ptc_tool_calling_guide_for_language(
                    &sdk_source,
                    language,
                    include_deferred_tool_apis,
                )),
                direct_names,
            )
        } else {
            (None, Vec::new())
        };

        let mut manifest: ResolvedToolManifest = contextual_manifest.into();
        manifest.whiteboard_skill = whiteboard_skill;
        manifest
            .deferred_tool_summaries
            .retain(|summary| listed(&summary.name));
        manifest.catalog_generation = registry.read().await.current_snapshot_generation();
        #[cfg(feature = "ptc-runtime")]
        {
            manifest.ptc_tool_calling_guide = ptc_tool_calling_guide;
            manifest.ptc_direct_tool_names = ptc_direct_tool_names;
        }
        manifest
    })
    .await
}

pub(crate) async fn resolve_product_readonly_enabled_tools() -> Vec<ToolRef> {
    let provider = ProductToolCatalogProvider;
    product_tool_catalog_runtime(&provider)
        .readonly_enabled_tools()
        .await
}

#[cfg(feature = "ptc-runtime")]
pub(crate) async fn resolve_product_deferred_tool_detail(
    name: &str,
    context: &ToolUseContext,
) -> Result<openbitfun_agent_tools::GetToolSpecDetail, String> {
    with_collaboration_model_policy(
        openbitfun_agent_tools::resolve_get_tool_spec_detail_from_provider(
            &ProductToolCatalogProvider,
            name,
            context,
            GET_TOOL_SPEC_TOOL_NAME,
        ),
    )
    .await
}

pub(crate) async fn resolve_product_get_tool_spec_results(
    input: &Value,
    context: &ToolUseContext,
    get_tool_spec_tool_name: &str,
) -> Result<Vec<ToolResult>, GetToolSpecExecutionError> {
    with_collaboration_model_policy(async {
        let provider = ProductToolCatalogProvider;
        GetToolSpecRuntime::new(&provider, get_tool_spec_tool_name)
            .call_results(input, &context.loaded_deferred_tool_specs, context)
            .await
    })
    .await
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "ptc-runtime")]
    use super::build_ptc_contracts;
    use super::{
        append_selected_plugin_tool_names, resolve_product_get_tool_spec_results,
        resolve_product_readonly_enabled_tools, resolve_product_resolved_tool_manifest,
        resolve_product_resolved_visible_tools, resolve_product_tool_manifest,
        ProductToolCatalogProvider, DEFERRED_TOOL_LOADING_CONTEXT_KEY,
    };
    use crate::agentic::agents::AgentToolPolicyOverrides;
    use crate::agentic::tools::framework::{
        DynamicMcpToolInfo, DynamicToolInfo, Tool, ToolExposure, ToolResult,
    };
    use crate::agentic::tools::registry::{create_tool_registry, ToolRef};
    use crate::agentic::tools::tool_context_runtime::ToolUseContext;
    use crate::agentic::tools::ToolRuntimeRestrictions;
    #[cfg(feature = "external-sources")]
    use crate::agentic::WorkspaceBinding;
    use openbitfun_agent_tools::{
        GetToolSpecCatalogProvider, ToolCatalogSnapshotProvider, CALL_DEFERRED_TOOL_NAME,
        GET_TOOL_SPEC_TOOL_NAME, PTC_RUN_CODE_TOOL_NAME,
    };
    #[cfg(feature = "ptc-runtime")]
    use openbitfun_agent_tools::{PTC_LANGUAGE_CONTEXT_KEY, PTC_TOOL_PRESENTATION_CONTEXT_KEY};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    #[cfg(feature = "external-sources")]
    use std::path::PathBuf;
    use std::sync::Arc;

    struct DeferredMcpCatalogTool;

    struct SelectedCatalogTool {
        name: &'static str,
        provider: Option<&'static str>,
    }

    #[async_trait::async_trait]
    impl Tool for SelectedCatalogTool {
        fn name(&self) -> &str {
            self.name
        }

        async fn description(&self) -> crate::util::errors::OpenBitFunResult<String> {
            Ok(self.name.to_string())
        }

        fn short_description(&self) -> String {
            self.name.to_string()
        }

        fn input_schema(&self) -> Value {
            json!({"type": "object"})
        }

        fn dynamic_provider_id(&self) -> Option<&str> {
            self.provider
        }

        async fn call_impl(
            &self,
            _input: &Value,
            _context: &ToolUseContext,
        ) -> crate::util::errors::OpenBitFunResult<Vec<ToolResult>> {
            Ok(Vec::new())
        }
    }

    #[async_trait::async_trait]
    impl Tool for DeferredMcpCatalogTool {
        fn name(&self) -> &str {
            "mcp__github__search_repos"
        }

        async fn description(&self) -> crate::util::errors::OpenBitFunResult<String> {
            Ok("Search GitHub repositories".to_string())
        }

        fn short_description(&self) -> String {
            "Search repositories through GitHub MCP".to_string()
        }

        fn default_exposure(&self) -> ToolExposure {
            ToolExposure::Deferred
        }

        fn input_schema(&self) -> serde_json::Value {
            json!({
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string" }
                }
            })
        }

        fn dynamic_tool_info(&self) -> Option<DynamicToolInfo> {
            Some(DynamicToolInfo {
                provider_id: "github".to_string(),
                provider_kind: Some("mcp".to_string()),
                mcp: Some(DynamicMcpToolInfo {
                    server_id: "github".to_string(),
                    server_name: "GitHub".to_string(),
                    tool_name: "search_repos".to_string(),
                }),
            })
        }

        async fn call_impl(
            &self,
            _input: &serde_json::Value,
            _context: &ToolUseContext,
        ) -> crate::util::errors::OpenBitFunResult<Vec<ToolResult>> {
            Ok(Vec::new())
        }
    }

    fn tool_context(agent_type: Option<&str>) -> ToolUseContext {
        ToolUseContext {
            tool_call_id: None,
            agent_type: agent_type.map(str::to_string),
            session_id: None,
            dialog_turn_id: None,
            workspace: None,
            loaded_deferred_tool_specs: Vec::new(),
            model_client: None,
            primary_model_facts: tool_runtime::context::PrimaryModelFacts::default(),
            custom_data: HashMap::new(),
            computer_use_host: None,
            runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
            runtime_handles: openbitfun_runtime_ports::ToolRuntimeHandles::default(),
        }
    }

    fn multimodal_anthropic_tool_context(agent_type: Option<&str>) -> ToolUseContext {
        let mut context = tool_context(agent_type);
        context.primary_model_facts =
            tool_runtime::context::PrimaryModelFacts::new("model-1", "claude", "anthropic", true);
        context
    }

    #[tokio::test]
    async fn turn_manifest_reads_the_executing_registry() {
        let mut registry = crate::agentic::tools::registry::ToolRegistry::new();
        let name = "InjectedCatalogTool";
        registry.register_tool(Arc::new(SelectedCatalogTool {
            name,
            provider: None,
        }));
        let registry = tokio::sync::RwLock::new(registry);
        let allowed = vec![name.to_string()];
        let policy = AgentToolPolicyOverrides::default();
        let context = tool_context(None);
        let before =
            super::resolved_manifest_from_registry(&registry, &allowed, &policy, &context).await;
        assert!(before.tool_definitions.iter().any(|tool| tool.name == name));
        registry.write().await.unregister_tool(name).unwrap();
        let after =
            super::resolved_manifest_from_registry(&registry, &allowed, &policy, &context).await;
        assert!(!after.tool_definitions.iter().any(|tool| tool.name == name));
        assert_eq!(
            after.catalog_generation,
            registry.read().await.current_snapshot_generation()
        );
    }

    fn context_without_agent_type() -> ToolUseContext {
        tool_context(None)
    }

    #[cfg(feature = "ptc-runtime")]
    #[tokio::test]
    async fn ptc_manifest_exposes_only_run_code_and_keeps_snapshot_allowlist() {
        let mut context = tool_context(Some("Standard"));
        context.custom_data.insert(
            PTC_TOOL_PRESENTATION_CONTEXT_KEY.to_string(),
            Value::String("ptc".to_string()),
        );
        let allowed_tools = vec!["Read".to_string(), "SessionHistory".to_string()];

        let manifest = resolve_product_tool_manifest(
            super::get_global_tool_registry().as_ref(),
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;

        assert_eq!(
            manifest
                .tool_definitions
                .iter()
                .map(|definition| definition.name.as_str())
                .collect::<Vec<_>>(),
            vec![PTC_RUN_CODE_TOOL_NAME]
        );
        assert!(manifest
            .allowed_tool_names
            .iter()
            .any(|name| name == PTC_RUN_CODE_TOOL_NAME));
        assert!(manifest
            .allowed_tool_names
            .iter()
            .any(|name| name == "Read"));
        assert!(manifest
            .tool_definitions
            .iter()
            .find(|definition| definition.name == PTC_RUN_CODE_TOOL_NAME)
            .is_some_and(|definition| {
                definition.description.contains("JavaScript/TypeScript")
                    && !definition.description.contains("Generated SDK")
                    && !definition.description.contains("ToolArgsMap")
            }));
    }

    #[cfg(feature = "ptc-runtime")]
    #[tokio::test]
    async fn resolved_ptc_manifest_moves_sdk_to_tool_calling_guide() {
        let mut context = tool_context(Some("Standard"));
        context.custom_data.insert(
            PTC_TOOL_PRESENTATION_CONTEXT_KEY.to_string(),
            Value::String("ptc".to_string()),
        );
        let manifest = resolve_product_resolved_tool_manifest(
            &["Read".to_string(), "SessionHistory".to_string()],
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;

        let run_code = manifest
            .tool_definitions
            .iter()
            .find(|definition| definition.name == PTC_RUN_CODE_TOOL_NAME)
            .expect("PTC manifest should expose RunCode");
        assert!(!run_code.description.contains("declare function Read"));
        assert_eq!(run_code.parameters["x-property-order"][0], "activity_label");
        assert_eq!(run_code.parameters["required"], json!(["code"]));
        let guide = manifest
            .ptc_tool_calling_guide
            .as_deref()
            .expect("resolved PTC manifest should carry the SDK guide");
        assert!(guide.starts_with("# Tool Calling Guide (Code Mode)\n"));
        assert!(guide.contains("declare function Read"));
        assert!(guide.contains("SessionHistory"));
        assert!(manifest.exposes_direct_tool("Read"));
        assert!(!manifest.exposes_direct_tool("SessionHistory"));
    }

    #[cfg(feature = "ptc-runtime")]
    #[tokio::test]
    async fn resolved_python_ptc_manifest_uses_python_schema_and_guide() {
        let mut context = tool_context(Some("Standard"));
        context.custom_data.insert(
            PTC_TOOL_PRESENTATION_CONTEXT_KEY.to_string(),
            Value::String("ptc".to_string()),
        );
        context.custom_data.insert(
            PTC_LANGUAGE_CONTEXT_KEY.to_string(),
            Value::String("python".to_string()),
        );
        let manifest = resolve_product_resolved_tool_manifest(
            &["Read".to_string(), "SessionHistory".to_string()],
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;
        let run_code = manifest
            .tool_definitions
            .iter()
            .find(|definition| definition.name == PTC_RUN_CODE_TOOL_NAME)
            .expect("Python PTC manifest should expose RunCode");
        assert!(run_code.description.contains("Python program"));
        assert!(run_code.description.contains("Python syntax only"));
        assert_eq!(run_code.parameters["properties"]["code"]["type"], "string");
        assert_eq!(
            run_code.parameters["properties"]["code"]["description"],
            "Python source code executed inside an existing async function. Use top-level `await`; do not call `asyncio.run`."
        );
        let guide = manifest
            .ptc_tool_calling_guide
            .as_deref()
            .expect("Python PTC manifest should carry the SDK guide");
        assert!(guide.contains("Python program"));
        assert!(guide.contains("tools.get_tool_spec"));
        assert!(guide.contains("SessionHistory"));
    }

    #[cfg(feature = "ptc-runtime")]
    #[tokio::test]
    async fn ptc_sdk_uses_only_deferred_marker_for_mcp_tools() {
        let tool = Arc::new(DeferredMcpCatalogTool) as Arc<dyn Tool>;
        let contracts = build_ptc_contracts(
            &[tool],
            &["mcp__github__search_repos".to_string()],
            &tool_context(Some("Standard")),
        )
        .await;
        let sdk = openbitfun_agent_tools::render_ptc_typescript_sdk(&contracts);

        assert!(sdk.contains("// - mcp__github__search_repos\n"));
        assert!(!sdk.contains("Search repositories through GitHub MCP"));
        assert!(!sdk.contains(" (GitHub)"));
    }

    #[cfg(feature = "ptc-runtime")]
    #[tokio::test]
    async fn resolved_ptc_manifest_omits_deferred_apis_when_loading_is_disabled() {
        let mut context = tool_context(Some("Standard"));
        context.custom_data.insert(
            PTC_TOOL_PRESENTATION_CONTEXT_KEY.to_string(),
            Value::String("ptc".to_string()),
        );
        context.custom_data.insert(
            DEFERRED_TOOL_LOADING_CONTEXT_KEY.to_string(),
            Value::Bool(false),
        );
        let manifest = resolve_product_resolved_tool_manifest(
            &["Read".to_string(), "SessionHistory".to_string()],
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;

        assert!(manifest.deferred_tool_names.is_empty());
        let guide = manifest
            .ptc_tool_calling_guide
            .as_deref()
            .expect("resolved PTC manifest should carry the SDK guide");
        assert!(!guide.contains("getToolSpec(name: string)"));
        assert!(!guide.contains("callTool(name: string, args: Record<string, unknown>)"));
        assert!(!guide.contains("deferred"));
    }

    #[tokio::test]
    async fn missing_presentation_mode_keeps_native_manifest() {
        let manifest = resolve_product_tool_manifest(
            super::get_global_tool_registry().as_ref(),
            &["Read".to_string()],
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("Standard")),
        )
        .await;

        assert!(manifest
            .tool_definitions
            .iter()
            .any(|definition| definition.name == "Read"));
        assert!(!manifest
            .tool_definitions
            .iter()
            .any(|definition| definition.name == PTC_RUN_CODE_TOOL_NAME));
    }

    #[test]
    fn builtin_tools_expose_non_empty_output_schemas() {
        let registry = create_tool_registry();
        let missing = registry
            .get_all_tools()
            .into_iter()
            .filter(|tool| {
                tool.output_schema()
                    .as_object()
                    .is_some_and(serde_json::Map::is_empty)
            })
            .map(|tool| tool.name().to_string())
            .collect::<Vec<_>>();
        assert!(
            missing.is_empty(),
            "built-in tools without output schemas: {missing:?}"
        );
    }

    #[test]
    fn ptc_output_schemas_keep_assistant_fields_and_drop_internal_metadata() {
        let registry = create_tool_registry();
        let schema_for = |name: &str| {
            registry
                .get_all_tools()
                .into_iter()
                .find(|tool| tool.name() == name)
                .unwrap_or_else(|| panic!("missing built-in tool {name}"))
                .output_schema()
        };

        let read = schema_for("Read");
        assert!(read["properties"].get("content").is_some());
        assert!(read["properties"].get("next_offset").is_some());
        assert!(read["properties"].get("hit_total_char_limit").is_none());
        assert!(read["properties"].get("truncated_lines").is_some());
        assert_eq!(read["additionalProperties"], false);

        let glob = schema_for("Glob");
        assert!(glob["properties"].get("effective_pattern").is_none());
        assert!(glob["properties"].get("workspace_probe_pending").is_none());

        let grep = schema_for("Grep");
        assert!(grep["properties"].get("search_backend").is_none());
        assert!(grep["properties"].get("backend").is_none());

        let exec = schema_for("ExecCommand");
        assert!(exec["properties"].get("output").is_some());
        assert!(exec["properties"].get("exit_code").is_some());
        assert!(exec["properties"].get("chunk_id").is_none());
        assert!(exec["properties"].get("shell").is_none());
    }

    #[cfg(feature = "opencode-plugin-host")]
    #[tokio::test]
    async fn selected_plugin_tools_extend_manifest_inputs_without_unlocking_colliding_builtins() {
        let selected: Vec<ToolRef> = vec![
            Arc::new(SelectedCatalogTool {
                name: "shadowed_builtin",
                provider: None,
            }),
            Arc::new(SelectedCatalogTool {
                name: "plugin_only",
                provider: Some("opencode-plugin"),
            }),
        ];
        let mut allowed_tools = vec!["Read".to_string()];

        append_selected_plugin_tool_names(
            &mut allowed_tools,
            &selected,
            &tool_context(Some("Standard")),
        )
        .await;

        assert!(allowed_tools.iter().any(|name| name == "plugin_only"));
        assert!(!allowed_tools.iter().any(|name| name == "shadowed_builtin"));
    }

    #[cfg(feature = "external-sources")]
    #[test]
    fn remote_workspace_route_root_isolated_from_same_local_path() {
        let root = std::env::current_dir().expect("absolute test workspace root");
        let mut local = tool_context(None);
        local.workspace = Some(WorkspaceBinding::new(
            Some("local-workspace".into()),
            root.clone(),
        ));

        let session_identity =
            crate::service::remote_ssh::workspace_state::workspace_session_identity(
                root.to_string_lossy().as_ref(),
                Some("remote-connection"),
                Some("remote.example"),
            )
            .expect("remote workspace identity");
        let mut remote = tool_context(None);
        remote.workspace = Some(WorkspaceBinding::new_remote(
            None,
            PathBuf::from(&root),
            "remote-connection".to_string(),
            "Remote".to_string(),
            session_identity,
        ));

        assert_eq!(
            crate::external_tools::external_tool_route_root(
                local.workspace_id(),
                local.is_remote(),
            ),
            Some("local-workspace")
        );
        let remote_route_root = crate::external_tools::external_tool_route_root(
            remote.workspace_id(),
            remote.is_remote(),
        );
        assert_eq!(remote_route_root, Some("<unsupported-remote>"));
        assert_ne!(remote_route_root, local.workspace_id());
    }

    #[tokio::test]
    async fn product_catalog_provider_reads_global_registry_snapshot() {
        let provider = ProductToolCatalogProvider;

        let snapshot_names = provider
            .tool_snapshot()
            .await
            .into_iter()
            .map(|tool| tool.name().to_string())
            .collect::<Vec<_>>();

        let expected_builtin_names = create_tool_registry().get_tool_names();
        assert!(
            snapshot_names.starts_with(&expected_builtin_names),
            "product catalog provider must preserve global registry snapshot order"
        );
    }

    #[tokio::test]
    async fn product_catalog_provider_default_get_tool_spec_catalog_matches_registry() {
        let provider = ProductToolCatalogProvider;

        let deferred_names = provider
            .deferred_tools_for_get_tool_spec(None)
            .await
            .expect("default deferred catalog")
            .into_iter()
            .map(|tool| tool.name().to_string())
            .collect::<Vec<_>>();

        let expected_builtin_deferred_names = create_tool_registry().get_deferred_tool_names();
        assert!(
            deferred_names.starts_with(&expected_builtin_deferred_names),
            "GetToolSpec default catalog must preserve deferred registry order"
        );
    }

    #[tokio::test]
    async fn product_catalog_provider_context_requires_agent_type() {
        let provider = ProductToolCatalogProvider;

        let result = provider
            .deferred_tools_for_get_tool_spec(Some(&context_without_agent_type()))
            .await;
        let error = match result {
            Ok(_) => {
                panic!("contextual catalog without agent_type should keep existing validation")
            }
            Err(error) => error,
        };

        assert!(
            error.contains("GetToolSpec requires agent type context"),
            "unexpected validation error: {error}"
        );
    }

    #[tokio::test]
    async fn runtime_restrictions_hide_tools_from_manifest_and_get_tool_spec() {
        let allowed_tools = vec!["Read".to_string(), "SessionHistory".to_string()];
        let mut context = tool_context(Some("Claw"));
        context
            .runtime_tool_restrictions
            .denied_tool_names
            .extend(["Read".to_string(), "SessionHistory".to_string()]);

        let manifest = resolve_product_tool_manifest(
            super::get_global_tool_registry().as_ref(),
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;
        assert!(!manifest
            .allowed_tool_names
            .iter()
            .any(|name| name == "Read"));
        assert!(!manifest
            .allowed_tool_names
            .iter()
            .any(|name| name == "SessionHistory"));
        assert!(!manifest
            .deferred_tool_names
            .iter()
            .any(|name| name == "SessionHistory"));
        assert!(!manifest
            .tool_definitions
            .iter()
            .any(|definition| definition.name == "Read"));

        let deferred_names = ProductToolCatalogProvider
            .deferred_tools_for_get_tool_spec(Some(&context))
            .await
            .expect("contextual GetToolSpec catalog")
            .into_iter()
            .map(|tool| tool.name().to_string())
            .collect::<Vec<_>>();
        assert!(!deferred_names.iter().any(|name| name == "SessionHistory"));
    }

    #[tokio::test]
    async fn product_resolved_manifest_owner_matches_legacy_shape() {
        let allowed_tools = vec!["Read".to_string(), "SessionHistory".to_string()];

        let manifest = resolve_product_resolved_tool_manifest(
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("Standard")),
        )
        .await;

        assert_eq!(
            manifest.allowed_tool_names,
            vec![
                "Read".to_string(),
                "SessionHistory".to_string(),
                GET_TOOL_SPEC_TOOL_NAME.to_string(),
                "CallDeferredTool".to_string()
            ]
        );
        assert_eq!(
            manifest.deferred_tool_names,
            vec!["SessionHistory".to_string()]
        );
        assert_eq!(manifest.deferred_tool_summaries.len(), 1);
        assert_eq!(manifest.deferred_tool_summaries[0].name, "SessionHistory");
        assert!(manifest.deferred_tool_summaries[0]
            .short_description
            .as_deref()
            .is_some_and(|description| !description.is_empty()));
        assert_eq!(
            manifest
                .tool_definitions
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Read", "GetToolSpec", "CallDeferredTool"]
        );
        let gateway = manifest
            .tool_definitions
            .iter()
            .find(|tool| tool.name == "CallDeferredTool")
            .expect("deferred execution gateway definition");
        assert_eq!(gateway.parameters["required"], json!(["tool_name", "args"]));
    }

    #[tokio::test]
    async fn deferred_mcp_tool_omits_schema_from_manifest_but_keeps_get_tool_spec_detail() {
        let registry = create_tool_registry();
        let tool_snapshot = vec![
            registry
                .get_tool(GET_TOOL_SPEC_TOOL_NAME)
                .expect("GetToolSpec gateway"),
            registry
                .get_tool("CallDeferredTool")
                .expect("CallDeferredTool gateway"),
            Arc::new(DeferredMcpCatalogTool) as Arc<dyn Tool>,
        ];
        let context = tool_context(Some("Standard"));
        let manifest = openbitfun_agent_tools::resolve_contextual_tool_manifest(
            &tool_snapshot,
            &["mcp__github__search_repos".to_string()],
            &AgentToolPolicyOverrides::default(),
            &context,
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await;

        assert_eq!(
            manifest.deferred_tool_names,
            vec!["mcp__github__search_repos".to_string()]
        );
        assert_eq!(
            manifest
                .tool_definitions
                .iter()
                .map(|definition| definition.name.as_str())
                .collect::<Vec<_>>(),
            vec![GET_TOOL_SPEC_TOOL_NAME, "CallDeferredTool"]
        );

        let detail = openbitfun_agent_tools::resolve_get_tool_spec_detail(
            &manifest.deferred_tools,
            "mcp__github__search_repos",
            &context,
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await
        .expect("MCP detail remains available through GetToolSpec");
        assert_eq!(detail.description, "Search GitHub repositories");
        assert_eq!(detail.input_schema["required"], json!(["query"]));

        let resolved: super::ResolvedToolManifest = manifest.into();
        assert_eq!(resolved.deferred_tool_summaries.len(), 1);
        assert_eq!(
            resolved.deferred_tool_summaries[0].name,
            "mcp__github__search_repos"
        );
        assert_eq!(
            resolved.deferred_tool_summaries[0].short_description, None,
            "MCP descriptions must not re-enter the deferred listing"
        );
        assert_eq!(
            crate::agentic::tools::product_runtime::GetToolSpecTool::build_deferred_tools_context_section(
                &resolved.deferred_tool_summaries,
            )
            .as_deref(),
            Some("<deferred_tools>\n- mcp__github__search_repos\n</deferred_tools>")
        );
    }

    #[tokio::test]
    async fn session_whiteboard_tools_are_deferred_except_in_minimal_where_they_are_absent() {
        use crate::agentic::agents::{builtin_agent_specs, AgentCategory, RuntimeContextNeeds};
        use openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS;

        let dir = tempfile::tempdir().unwrap();
        let registry = tokio::sync::RwLock::new(create_tool_registry());
        for spec in builtin_agent_specs()
            .into_iter()
            .filter(|s| s.category == AgentCategory::Mode)
        {
            let mode = (spec.factory)();
            let mut context = tool_context(Some(mode.id()));
            context.workspace = Some(crate::agentic::WorkspaceBinding::new(
                Some("ws".into()),
                dir.path().into(),
            ));
            context.session_id = Some("session".into());
            context.custom_data.insert(
                "whiteboardContext".into(),
                json!({
                    "sessionId": "session", "workspaceId": "ws", "scope": "session"
                })
                .to_string()
                .into(),
            );
            let manifest = super::resolved_manifest_from_registry(
                &registry,
                &mode.default_tools(),
                mode.tool_exposure_overrides(),
                &context,
            )
            .await;
            let expected = mode.id() != "Minimal";
            let as_skill = matches!(mode.id(), "Standard" | "Creative" | "Claw" | "Ultimate");
            assert_eq!(
                manifest.whiteboard_skill.is_some(),
                as_skill,
                "{}",
                mode.id()
            );
            for &name in WHITEBOARD_SCENE_TOOLS {
                assert_eq!(
                    manifest
                        .deferred_tool_summaries
                        .iter()
                        .any(|t| t.name == name),
                    expected && !as_skill,
                    "{}: {name}",
                    mode.id()
                );
                assert!(!manifest.exposes_direct_tool(name), "{}: {name}", mode.id());
                assert_eq!(
                    manifest.deferred_tool_names.iter().any(|t| t == name),
                    expected,
                    "{}: {name}",
                    mode.id()
                );
            }
            assert_eq!(
                RuntimeContextNeeds::from_tool_names(manifest.all_visible_tool_names()).whiteboard,
                expected
            );
            if mode.id() == "Standard" {
                let specs = resolve_product_get_tool_spec_results(
                    &json!({"tool_name": "get_scene_content"}),
                    &context,
                    GET_TOOL_SPEC_TOOL_NAME,
                )
                .await
                .unwrap();
                assert!(
                    matches!(&specs[0], ToolResult::Result { data, .. } if data["input_schema"].is_object())
                );
                context
                    .custom_data
                    .insert(DEFERRED_TOOL_LOADING_CONTEXT_KEY.into(), json!(false));
                let direct = super::resolved_manifest_from_registry(
                    &registry,
                    &mode.default_tools(),
                    mode.tool_exposure_overrides(),
                    &context,
                )
                .await;
                assert!(direct.whiteboard_skill.is_none());
                assert!(WHITEBOARD_SCENE_TOOLS
                    .iter()
                    .all(|name| direct.exposes_direct_tool(name)));
            }
        }
    }

    #[tokio::test]
    async fn whiteboard_catalog_summaries_keep_full_descriptions_in_get_tool_spec() {
        let registry = create_tool_registry();
        let context = tool_context(Some("Standard"));
        for name in openbitfun_tool_packs::WHITEBOARD_SCENE_TOOLS
            .iter()
            .copied()
            .chain(["ProposeWhiteboardChanges"])
        {
            let tool = registry.get_tool(name).unwrap();
            let summary = tool.short_description();
            let detail =
                openbitfun_agent_tools::contextual_tool_spec(tool.as_ref(), &context).await;
            let action = summary.strip_prefix("Whiteboard: ").expect(name);
            assert!(
                !action.trim().is_empty() && !action.contains("Whiteboard:"),
                "{name}"
            );
            assert!(summary.len() < detail.description.len(), "{name}");
            if name == "edit_scene_content" {
                assert!(!summary.contains("tempId"));
                assert!(detail.description.contains("tempId"));
            }
        }
    }

    #[tokio::test]
    async fn personal_whiteboard_can_load_its_deferred_proposal_from_the_snapshot() {
        use crate::agentic::agents::{Agent, PersonalWhiteboardAgent};
        let agent = PersonalWhiteboardAgent;
        let mut context = tool_context(Some(agent.id()));
        context.runtime_tool_restrictions =
            openbitfun_agent_tools::miniapp_agent_run_tool_restrictions(
                Some(
                    &json!({"surface":"miniapp_agent","contextScope":"0123456789abcdef0123456789abcdef"}),
                ),
                Some("miniapp-agent:builtin-mind-map:run-1"),
            );
        let manifest = resolve_product_resolved_tool_manifest(
            &agent.default_tools(),
            agent.tool_exposure_overrides(),
            &context,
        )
        .await;
        assert_eq!(manifest.deferred_tool_names, ["ProposeWhiteboardChanges"]);
        for name in [GET_TOOL_SPEC_TOOL_NAME, CALL_DEFERRED_TOOL_NAME] {
            assert!(manifest.exposes_direct_tool(name));
            assert!(context.runtime_tool_restrictions.is_tool_allowed(name));
        }
        let results = resolve_product_get_tool_spec_results(
            &json!({"tool_name": "ProposeWhiteboardChanges"}),
            &context,
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await
        .unwrap();
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected a proposal schema");
        };
        assert_eq!(data["input_schema"]["required"], json!(["summary"]));
    }

    #[tokio::test]
    async fn disabled_deferred_tool_loading_exposes_builtin_and_mcp_tools_directly() {
        let registry = create_tool_registry();
        let tool_snapshot = vec![
            registry.get_tool("Read").expect("Read tool"),
            registry
                .get_tool(GET_TOOL_SPEC_TOOL_NAME)
                .expect("GetToolSpec gateway"),
            registry
                .get_tool(CALL_DEFERRED_TOOL_NAME)
                .expect("CallDeferredTool gateway"),
            registry
                .get_tool("SessionHistory")
                .expect("SessionHistory tool"),
            Arc::new(DeferredMcpCatalogTool) as Arc<dyn Tool>,
        ];
        let allowed_tools = vec![
            "Read".to_string(),
            "SessionHistory".to_string(),
            GET_TOOL_SPEC_TOOL_NAME.to_string(),
            CALL_DEFERRED_TOOL_NAME.to_string(),
            "mcp__github__search_repos".to_string(),
        ];
        let mut context = tool_context(Some("Standard"));
        context.custom_data.insert(
            DEFERRED_TOOL_LOADING_CONTEXT_KEY.to_string(),
            Value::String("false".to_string()),
        );

        let (allowed_tools, exposure_overrides) =
            ProductToolCatalogProvider::resolve_manifest_inputs(
                &allowed_tools,
                &AgentToolPolicyOverrides::default(),
                &context,
            );
        let manifest = openbitfun_agent_tools::resolve_contextual_tool_manifest(
            &tool_snapshot,
            &allowed_tools,
            &exposure_overrides,
            &context,
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await;

        assert_eq!(
            allowed_tools,
            vec![
                "Read".to_string(),
                "SessionHistory".to_string(),
                "mcp__github__search_repos".to_string(),
            ]
        );
        assert!(manifest.deferred_tool_names.is_empty());
        assert!(manifest.deferred_tools.is_empty());
        for tool_name in ["Read", "SessionHistory", "mcp__github__search_repos"] {
            assert!(
                manifest
                    .tool_definitions
                    .iter()
                    .any(|definition| definition.name == tool_name),
                "{tool_name} must be directly exposed when deferred loading is disabled"
            );
        }
        assert!(
            manifest.tool_definitions.iter().all(|definition| {
                definition.name != GET_TOOL_SPEC_TOOL_NAME
                    && definition.name != CALL_DEFERRED_TOOL_NAME
            }),
            "internal deferred gateways must be hidden when deferred loading is disabled"
        );
        let mcp_tool = manifest
            .tool_definitions
            .iter()
            .find(|definition| definition.name == "mcp__github__search_repos")
            .expect("MCP tool must be in the direct manifest");
        assert_eq!(mcp_tool.parameters["required"], json!(["query"]));
    }

    #[tokio::test]
    async fn product_resolved_visible_tools_owner_matches_registry_visibility() {
        let visible = resolve_product_resolved_visible_tools(
            &["Read".to_string(), "SessionHistory".to_string()],
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("Standard")),
        )
        .await;

        assert_eq!(
            visible
                .direct_tools
                .iter()
                .map(|tool| tool.name().to_string())
                .collect::<Vec<_>>(),
            vec![
                "Read".to_string(),
                GET_TOOL_SPEC_TOOL_NAME.to_string(),
                "CallDeferredTool".to_string(),
            ]
        );
        assert_eq!(
            visible
                .deferred_tools
                .iter()
                .map(|tool| tool.name().to_string())
                .collect::<Vec<_>>(),
            vec!["SessionHistory".to_string()]
        );
    }

    #[tokio::test]
    async fn product_catalog_facade_resolves_get_tool_spec_results_from_same_provider_owner() {
        let results = resolve_product_get_tool_spec_results(
            &json!({ "tool_name": "SessionHistory" }),
            &tool_context(Some("Claw")),
            "GetToolSpec",
        )
        .await
        .expect("SessionHistory should resolve through product GetToolSpec runtime facade");

        assert_eq!(results.len(), 1);
        let ToolResult::Result { data, .. } = &results[0] else {
            panic!("expected normal tool result");
        };

        assert_eq!(data["tool_name"], "SessionHistory");
        assert_eq!(data["input_schema"]["type"], "object");
        assert!(data["catalog_generation"].as_u64().is_some());
    }

    #[tokio::test]
    async fn get_tool_spec_batch_resolves_mcp_and_builtin_from_one_snapshot() {
        use openbitfun_agent_tools::{GetToolSpecCatalogSnapshot, GetToolSpecRuntime};
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct BatchProvider(AtomicUsize);

        #[async_trait::async_trait]
        impl GetToolSpecCatalogProvider<dyn Tool, ToolUseContext> for BatchProvider {
            async fn deferred_tools_for_get_tool_spec(
                &self,
                _: Option<&ToolUseContext>,
            ) -> Result<Vec<ToolRef>, String> {
                panic!("unexpected per-tool catalog lookup")
            }

            async fn get_tool_spec_snapshot(
                &self,
                _: &ToolUseContext,
                names: &[&str],
            ) -> Result<GetToolSpecCatalogSnapshot<dyn Tool>, String> {
                self.0.fetch_add(1, Ordering::Relaxed);
                assert_eq!(
                    names,
                    &["mcp__github__search_repos", "Missing", "SessionHistory"]
                );
                Ok(GetToolSpecCatalogSnapshot {
                    catalog_generation: 42,
                    deferred_tools: vec![
                        Arc::new(DeferredMcpCatalogTool),
                        create_tool_registry().get_tool("SessionHistory").unwrap(),
                    ],
                    direct_tools: vec![],
                })
            }
        }

        let provider = BatchProvider(AtomicUsize::new(0));
        let runtime = GetToolSpecRuntime::new(&provider, GET_TOOL_SPEC_TOOL_NAME);
        let input = json!({"tool_names": ["mcp__github__search_repos", "Missing", "SessionHistory", "Missing"]});
        let results = runtime
            .call_results(&input, &[], &tool_context(Some("Claw")))
            .await
            .unwrap();
        assert_eq!(provider.0.load(Ordering::Relaxed), 1);
        let [ToolResult::Result {
            data,
            result_for_assistant: Some(text),
            ..
        }] = results.as_slice()
        else {
            panic!("expected one result")
        };
        let items = data["results"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["input_schema"]["required"], json!(["query"]));
        assert_eq!(items[1]["status"], "unavailable");
        assert_eq!(items[2]["tool_name"], "SessionHistory");
        for i in [0, 2] {
            assert_eq!(items[i]["status"], "loaded");
            assert_eq!(items[i]["catalog_generation"], 42);
            assert!(items[i]["spec_fingerprint"].is_string());
        }
        assert_eq!(text.matches("<tool_spec name=").count(), 2);
        assert!(text.contains("Search GitHub repositories"));
    }

    #[tokio::test]
    async fn get_tool_spec_batch_uses_remote_context_and_keeps_the_manifest_stable() {
        let mut context = tool_context(Some("Claw"));
        let root = "/srv/project";
        let identity = crate::service::remote_ssh::workspace_state::workspace_session_identity(
            root,
            Some("remote-connection"),
            Some("remote.example"),
        )
        .unwrap();
        context.workspace = Some(crate::agentic::WorkspaceBinding::new_remote(
            Some("remote-workspace".into()),
            root.into(),
            "remote-connection".into(),
            "Remote".into(),
            identity,
        ));
        context
            .runtime_tool_restrictions
            .denied_tool_names
            .insert("WebFetch".into());
        let allowed = vec!["Read".into(), "SessionHistory".into(), "WebFetch".into()];
        let policy = AgentToolPolicyOverrides::default();
        let before = resolve_product_resolved_tool_manifest(&allowed, &policy, &context).await;
        let input = json!({"tool_names": ["SessionHistory", "Read", "WebFetch", "SessionHistory"]});
        let results =
            resolve_product_get_tool_spec_results(&input, &context, GET_TOOL_SPEC_TOOL_NAME)
                .await
                .unwrap();
        let [ToolResult::Result { data, .. }] = results.as_slice() else {
            panic!("expected a single batch result")
        };
        let items = &data["results"];
        assert_eq!(items.as_array().unwrap().len(), 3);
        assert_eq!(items[0]["status"], "loaded");
        assert_eq!(items[1]["status"], "already_available");
        assert_eq!(items[2]["status"], "unavailable");
        assert!(items[2].get("input_schema").is_none());

        context
            .loaded_deferred_tool_specs
            .push(serde_json::from_value(items[0].clone()).unwrap());
        let after = resolve_product_resolved_tool_manifest(&allowed, &policy, &context).await;
        assert_eq!(
            serde_json::to_value(&before.tool_definitions).unwrap(),
            serde_json::to_value(&after.tool_definitions).unwrap()
        );
        let results =
            resolve_product_get_tool_spec_results(&input, &context, GET_TOOL_SPEC_TOOL_NAME)
                .await
                .unwrap();
        let [ToolResult::Result { data, .. }] = results.as_slice() else {
            panic!("expected a single batch result")
        };
        assert_eq!(data["results"][0]["status"], "already_loaded");
    }

    #[tokio::test]
    async fn product_get_tool_spec_returns_assistant_hint_for_direct_tool() {
        let results = resolve_product_get_tool_spec_results(
            &json!({ "tool_name": "Read" }),
            &tool_context(Some("Standard")),
            "GetToolSpec",
        )
        .await
        .expect("Read is direct, so GetToolSpec should return a direct-use hint");

        assert_eq!(results.len(), 1);
        let ToolResult::Result {
            data,
            result_for_assistant,
            ..
        } = &results[0]
        else {
            panic!("expected normal tool result");
        };

        assert_eq!(data["tool_name"], "Read");
        assert_eq!(data["already_available"], true);
        assert!(
            result_for_assistant
                .as_deref()
                .unwrap_or_default()
                .contains("already fully defined in the available tool list"),
            "unexpected assistant text: {result_for_assistant:?}"
        );
    }

    #[tokio::test]
    async fn product_catalog_facade_resolves_readonly_enabled_tools_from_same_provider_owner() {
        let readonly_names = resolve_product_readonly_enabled_tools()
            .await
            .into_iter()
            .map(|tool| tool.name().to_string())
            .collect::<Vec<_>>();
        let mut expected_readonly_names = Vec::new();
        for tool in create_tool_registry().get_all_tools() {
            if tool.is_readonly() && tool.is_enabled().await {
                expected_readonly_names.push(tool.name().to_string());
            }
        }

        assert_eq!(
            readonly_names, expected_readonly_names,
            "product readonly catalog facade must preserve registry snapshot order"
        );
    }

    #[tokio::test]
    async fn activity_label_is_optional_and_only_advertised_on_owned_model_calls() {
        let manifest = resolve_product_resolved_tool_manifest(
            &[
                "Read".into(),
                "ExecCommand".into(),
                "Write".into(),
                "AskUserQuestion".into(),
            ],
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("test-agent")),
        )
        .await;
        for (name, required) in [
            ("Read", "file_path"),
            ("ExecCommand", "cmd"),
            ("Write", "payload"),
        ] {
            let schema = &manifest
                .tool_definitions
                .iter()
                .find(|tool| tool.name == name)
                .expect(name)
                .parameters;
            assert_eq!(schema["properties"]["activity_label"]["type"], "string");
            assert_eq!(schema["required"], json!([required]));
            assert_eq!(schema["x-property-order"][0], "activity_label");
        }
        let question = manifest
            .tool_definitions
            .iter()
            .find(|tool| tool.name == "AskUserQuestion")
            .expect("question");
        assert!(question.parameters["properties"]
            .get("activity_label")
            .is_none());
    }

    #[tokio::test]
    async fn product_manifest_write_schema_requires_payload() {
        let context = tool_context(Some("test-agent"));

        let manifest = resolve_product_resolved_tool_manifest(
            &["Write".to_string()],
            &AgentToolPolicyOverrides::default(),
            &context,
        )
        .await;

        let write = manifest
            .tool_definitions
            .iter()
            .find(|tool| tool.name == "Write")
            .expect("Write definition should exist");

        assert_eq!(write.parameters["required"], json!(["payload"]));
        assert!(write.parameters["properties"].get("payload").is_some());
        assert!(write.parameters["properties"].get("mode").is_none());
        assert!(write.description.contains("Read tool first"));
    }

    #[tokio::test]
    async fn product_manifest_omits_get_tool_spec_without_deferred_tools() {
        let allowed_tools = vec!["Read".to_string(), "Grep".to_string()];

        let manifest = resolve_product_resolved_tool_manifest(
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("test-agent")),
        )
        .await;

        assert!(manifest.deferred_tool_names.is_empty());
        assert_eq!(manifest.allowed_tool_names, allowed_tools);
        assert!(!manifest
            .tool_definitions
            .iter()
            .any(|tool| tool.name == GET_TOOL_SPEC_TOOL_NAME));
    }

    #[cfg(feature = "tools-image-analysis")]
    #[tokio::test]
    async fn product_manifest_keeps_view_image_for_multimodal_anthropic_context() {
        let allowed_tools = vec!["Read".to_string(), "view_image".to_string()];

        // The baseline runtime intentionally excludes optional tool groups
        // even when their implementations are compiled for a focused test.
        #[cfg(not(feature = "product-full"))]
        let registry = {
            use crate::agentic::tools::implementations::ViewImageTool;
            let mut registry = create_tool_registry();
            registry.register_tool(Arc::new(ViewImageTool::new()));
            Arc::new(tokio::sync::RwLock::new(registry))
        };
        #[cfg(feature = "product-full")]
        let registry = super::get_global_tool_registry();
        let manifest = super::resolved_manifest_from_registry(
            &registry,
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &multimodal_anthropic_tool_context(Some("test-agent")),
        )
        .await;

        assert_eq!(manifest.allowed_tool_names, allowed_tools);
        assert!(manifest
            .tool_definitions
            .iter()
            .any(|tool| tool.name == "view_image"));
    }

    #[cfg(feature = "tools-browser-web")]
    #[tokio::test]
    async fn product_manifest_snapshot_exposes_web_tools_directly() {
        use crate::agentic::tools::implementations::web::{WebFetchTool, WebSearchTool};

        let registry = create_tool_registry();
        let tool_snapshot: Vec<Arc<dyn Tool>> = vec![
            registry.get_tool("Read").expect("Read tool"),
            registry
                .get_tool("AskUserQuestion")
                .expect("AskUserQuestion tool"),
            Arc::new(WebSearchTool::new()),
            Arc::new(WebFetchTool::new()),
        ];
        let allowed_tools = vec![
            "AskUserQuestion".to_string(),
            "WebFetch".to_string(),
            "Read".to_string(),
            "WebSearch".to_string(),
        ];

        let default_manifest = openbitfun_agent_tools::resolve_contextual_tool_manifest(
            &tool_snapshot,
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("test-agent")),
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await;
        assert_eq!(
            default_manifest.deferred_tool_names,
            vec!["WebSearch".to_string(), "WebFetch".to_string()],
            "web tools should default to deferred exposure"
        );

        let mut direct_overrides = AgentToolPolicyOverrides::default();
        direct_overrides.insert("WebSearch".to_string(), ToolExposure::Direct);
        direct_overrides.insert("WebFetch".to_string(), ToolExposure::Direct);

        let manifest = openbitfun_agent_tools::resolve_contextual_tool_manifest(
            &tool_snapshot,
            &allowed_tools,
            &direct_overrides,
            &tool_context(Some("test-agent")),
            GET_TOOL_SPEC_TOOL_NAME,
        )
        .await;

        assert_eq!(
            manifest.allowed_tool_names,
            vec![
                "AskUserQuestion".to_string(),
                "WebFetch".to_string(),
                "Read".to_string(),
                "WebSearch".to_string(),
            ],
            "direct web tools must not add deferred gateways"
        );
        assert!(manifest.deferred_tool_names.is_empty());
        assert_eq!(
            manifest
                .tool_definitions
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Read", "WebFetch", "WebSearch", "AskUserQuestion"],
            "direct web definitions must follow the model-facing tool order"
        );
    }

    #[tokio::test]
    async fn product_manifest_preserves_explicit_get_tool_spec_runtime_contract() {
        let allowed_tools = vec![
            GET_TOOL_SPEC_TOOL_NAME.to_string(),
            "SessionHistory".to_string(),
        ];

        let manifest = resolve_product_resolved_tool_manifest(
            &allowed_tools,
            &AgentToolPolicyOverrides::default(),
            &tool_context(Some("test-agent")),
        )
        .await;

        assert_eq!(
            manifest.allowed_tool_names,
            vec![
                GET_TOOL_SPEC_TOOL_NAME.to_string(),
                "SessionHistory".to_string(),
                "CallDeferredTool".to_string(),
            ]
        );
        assert_eq!(
            manifest.deferred_tool_names,
            vec!["SessionHistory".to_string()]
        );
        assert_eq!(
            manifest
                .tool_definitions
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            vec!["GetToolSpec", "CallDeferredTool"],
            "explicit GetToolSpec policy must still expose each deferred gateway once"
        );
    }

    #[tokio::test]
    async fn product_manifest_expands_tool_when_agent_override_requests_it() {
        let allowed_tools = vec!["Read".to_string(), "SessionHistory".to_string()];
        let mut overrides = AgentToolPolicyOverrides::default();
        overrides.insert("SessionHistory".to_string(), ToolExposure::Direct);

        let manifest = resolve_product_resolved_tool_manifest(
            &allowed_tools,
            &overrides,
            &tool_context(Some("test-agent")),
        )
        .await;

        assert!(manifest.deferred_tool_names.is_empty());
        assert!(manifest
            .tool_definitions
            .iter()
            .any(|tool| tool.name == "SessionHistory"));
        assert!(!manifest
            .tool_definitions
            .iter()
            .any(|tool| tool.name == GET_TOOL_SPEC_TOOL_NAME));
    }
}
