//! Configured skill sources, discovery and installation on the workspace owner.
use super::{SkillData, SkillLocation, SkillRegistry};
use crate::infrastructure::get_path_manager_arc;
use crate::service::config::types::{SkillMarketConfig, SkillMarketSource};
use crate::service::config::ConfigService;
use crate::service::runtime::RuntimeManager;
use crate::service::workspace::{WorkspaceInfo, WorkspaceKind};
use crate::util::process_manager;
use openbitfun_services_integrations::skillhub::{self, SkillHubClient};
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::OnceLock;
use tokio::sync::RwLock;
use tokio::task::JoinSet;
use tokio::time::{timeout, Duration};

const SKILLS_SEARCH_API_BASE: &str = "https://skills.sh";
const DEFAULT_MARKET_QUERY: &str = "skill";
const DEFAULT_MARKET_LIMIT: u32 = 12;
const MAX_MARKET_LIMIT: u32 = 500;
const MAX_OUTPUT_PREVIEW_CHARS: usize = 2000;
const MARKET_DESC_FETCH_TIMEOUT_SECS: u64 = 4;
const MARKET_DESC_FETCH_CONCURRENCY: usize = 6;
const MARKET_DESC_MAX_LEN: usize = 220;

static MARKET_DESCRIPTION_CACHE: OnceLock<RwLock<HashMap<String, String>>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketListRequest {
    pub query: Option<String>,
    pub limit: Option<u32>,
    #[serde(default)]
    pub include_diagnostics: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketSearchRequest {
    pub query: String,
    pub limit: Option<u32>,
    #[serde(default)]
    pub include_diagnostics: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketDownloadRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub package: String,
    pub level: Option<SkillLocation>,
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketDownloadResponse {
    pub package: String,
    pub level: SkillLocation,
    pub installed_skills: Vec<String>,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub source: String,
    pub installs: u64,
    pub url: String,
    pub install_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub market_name: Option<String>,
}

/// Legacy clients continue to receive an array unless diagnostics are requested.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum SkillMarketResponse {
    Legacy(Vec<SkillMarketItem>),
    Diagnostics(SkillMarketResults),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMarketResults {
    pub skills: Vec<SkillMarketItem>,
    pub source_errors: Vec<String>,
}

impl SkillMarketResults {
    fn response(self, diagnostics: bool) -> Result<SkillMarketResponse, String> {
        if diagnostics {
            Ok(SkillMarketResponse::Diagnostics(self))
        } else if self.source_errors.is_empty() {
            Ok(SkillMarketResponse::Legacy(self.skills))
        } else {
            Err(self.source_errors.join("\n"))
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct SkillSearchApiResponse {
    #[serde(default)]
    skills: Vec<SkillSearchApiItem>,
}

#[derive(Debug, Clone, Deserialize)]
struct SkillSearchApiItem {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    installs: u64,
}

pub async fn resolve_skill_workspace(
    id: Option<&str>,
    legacy_path: Option<&str>,
) -> Result<Option<WorkspaceInfo>, String> {
    if id.is_none() && legacy_path.is_none() {
        return Ok(None);
    }
    let service = crate::service::workspace::get_global_workspace_service()
        .ok_or("Workspace service is unavailable")?;
    if let Some(id) = id {
        return service
            .require_workspace(id)
            .await
            .map(Some)
            .map_err(|e| e.to_string());
    }
    // Temporary pre-ID request ingress. Normal callers select a catalog ID.
    service
        .resolve_legacy_workspace_reference(None, legacy_path.unwrap_or_default(), None, None)
        .await
        .map_err(|e| e.to_string())?
        .map(Some)
        .ok_or_else(|| "Legacy Skill workspace cannot be resolved".into())
}

pub async fn list_skill_market(
    config: &ConfigService,
    request: SkillMarketListRequest,
) -> Result<SkillMarketResponse, String> {
    let market: SkillMarketConfig = config
        .get_config(Some("app.skill_market"))
        .await
        .map_err(|e| e.to_string())?;
    let query = request
        .query
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    fetch_configured_skill_markets(&market, query, normalize_market_limit(request.limit))
        .await
        .response(request.include_diagnostics)
}

pub async fn search_skill_market(
    config: &ConfigService,
    request: SkillMarketSearchRequest,
) -> Result<SkillMarketResponse, String> {
    if request.query.trim().is_empty() {
        return SkillMarketResults {
            skills: vec![],
            source_errors: vec![],
        }
        .response(request.include_diagnostics);
    }
    let market: SkillMarketConfig = config
        .get_config(Some("app.skill_market"))
        .await
        .map_err(|e| e.to_string())?;
    fetch_configured_skill_markets(
        &market,
        Some(request.query.trim()),
        normalize_market_limit(request.limit),
    )
    .await
    .response(request.include_diagnostics)
}

pub async fn download_skill_market(
    config: &ConfigService,
    request: SkillMarketDownloadRequest,
) -> Result<SkillMarketDownloadResponse, String> {
    let package = request.package.trim().to_string();
    if package.is_empty() {
        return Err("Skill package cannot be empty".to_string());
    }

    let level = request.level.unwrap_or(SkillLocation::Project);
    let workspace = resolve_skill_workspace(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
    )
    .await?;
    let workspace_path = if level == SkillLocation::Project {
        let record = workspace
            .as_ref()
            .ok_or("No workspace open, cannot add project-level Skill")?;
        if record.workspace_kind == WorkspaceKind::Remote {
            return Err(
                "Downloading project skills into remote workspaces is not supported yet".into(),
            );
        }
        Some(record.root_path.clone())
    } else {
        None
    };

    let market: SkillMarketConfig = config
        .get_config(Some("app.skill_market"))
        .await
        .map_err(|e| e.to_string())?;
    let selected = resolve_market_installation(&market, &package)?;
    if selected.provider == "skillhub" {
        let client = SkillHubClient::new(&selected.url, &selected.api_token)?;
        let slug = client.slug_from_installation_id(&package)?.to_string();
        let bytes = client.download(&slug).await?;
        let files = tokio::task::spawn_blocking(move || skillhub::unpack_package(&bytes))
            .await
            .map_err(|e| format!("SkillHub package validation failed: {e}"))??;
        let content = files.markdown()?;
        let data = SkillData::from_markdown(slug.clone(), content, level, false)
            .map_err(|e| format!("Invalid SkillHub skill: {e}"))?;
        let name = data.name.clone();
        let paths = get_path_manager_arc();
        let root = if let Some(path) = &workspace_path {
            paths.project_root(path).join("skills")
        } else {
            paths.user_skills_dir()
        };
        let origin = package.clone();
        tokio::task::spawn_blocking(move || {
            skillhub::install_package(&root, &slug, &files, &origin)
        })
        .await
        .map_err(|e| format!("SkillHub installation failed: {e}"))??;
        SkillRegistry::global()
            .refresh_for_workspace(workspace_path.as_deref())
            .await;
        return Ok(SkillMarketDownloadResponse {
            package,
            level,
            installed_skills: vec![name],
            output: "Skill downloaded successfully.".into(),
        });
    }
    // Discovery endpoints do not change the existing repository-based skills installer.
    let package = package
        .strip_prefix(&format!("skills-sh:{}#", source_base_url(&selected)?))
        .unwrap_or(&package)
        .to_string();

    let registry = SkillRegistry::global();
    let before_names: HashSet<String> = registry
        .get_all_skills_for_workspace(workspace_path.as_deref())
        .await
        .into_iter()
        .map(|skill| skill.name)
        .collect();

    let runtime_manager = RuntimeManager::new()
        .map_err(|e| format!("Failed to initialize runtime manager: {}", e))?;
    let resolved_npx = runtime_manager.resolve_command("npx").ok_or_else(|| {
        "Command 'npx' is not available. Install Node.js or configure OpenBitFun runtimes."
            .to_string()
    })?;

    let mut command = process_manager::create_tokio_command(&resolved_npx.command);
    command
        .arg("-y")
        .arg("skills")
        .arg("add")
        .arg(&package)
        .arg("-y")
        .arg("-a")
        .arg("universal");

    if level == SkillLocation::User {
        command.arg("-g");
    }

    if let Some(path) = workspace_path.as_ref() {
        command.current_dir(path);
    }

    let current_path = std::env::var("PATH").ok();
    if let Some(merged_path) = runtime_manager.merged_path_env(current_path.as_deref()) {
        command.env("PATH", &merged_path);
        #[cfg(windows)]
        {
            command.env("Path", &merged_path);
        }
    }

    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());

    let output = command
        .output()
        .await
        .map_err(|e| format!("Failed to execute skills installer: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    if !output.status.success() {
        let exit_code = output.status.code().unwrap_or(-1);
        let detail = if !stderr.trim().is_empty() {
            truncate_preview(stderr.trim())
        } else if !stdout.trim().is_empty() {
            truncate_preview(stdout.trim())
        } else {
            "Unknown installer error".to_string()
        };
        return Err(format!(
            "Failed to download skill package '{}' (exit code {}): {}",
            package, exit_code, detail
        ));
    }

    registry
        .refresh_for_workspace(workspace_path.as_deref())
        .await;
    let mut installed_skills: Vec<String> = registry
        .get_all_skills_for_workspace(workspace_path.as_deref())
        .await
        .into_iter()
        .map(|skill| skill.name)
        .filter(|name| !before_names.contains(name))
        .collect();
    installed_skills.sort();
    installed_skills.dedup();

    log::info!(
        "Skill market download completed: package={}, level={}, installed_count={}",
        package,
        level.as_str(),
        installed_skills.len()
    );

    Ok(SkillMarketDownloadResponse {
        package,
        level,
        installed_skills,
        output: summarize_command_output(&stdout, &stderr),
    })
}

fn normalize_market_limit(value: Option<u32>) -> u32 {
    value
        .unwrap_or(DEFAULT_MARKET_LIMIT)
        .clamp(1, MAX_MARKET_LIMIT)
}

fn source_base_url(source: &SkillMarketSource) -> Result<String, String> {
    let configured = if source.id == "skills-sh"
        && source.provider == "skills-sh"
        && source.url.trim().trim_end_matches('/') == SKILLS_SEARCH_API_BASE
    {
        std::env::var("SKILLS_API_URL").unwrap_or_else(|_| source.url.clone())
    } else {
        source.url.clone()
    };
    let url = reqwest::Url::parse(configured.trim()).map_err(|_| "Invalid marketplace URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Marketplace URL must be an HTTP(S) deployment root without credentials, query or fragment".into());
    }
    Ok(url.as_str().trim_end_matches('/').into())
}

fn resolve_market_installation(
    market: &SkillMarketConfig,
    package: &str,
) -> Result<SkillMarketSource, String> {
    for source in market.sources.iter().filter(|s| s.enabled) {
        let Ok(base) = source_base_url(source) else {
            continue;
        };
        let prefix = format!("{}:{}#", source.provider, base);
        if matches!(source.provider.as_str(), "skillhub" | "skills-sh")
            && package.starts_with(&prefix)
        {
            return Ok(SkillMarketSource {
                url: base,
                ..source.clone()
            });
        }
        // Older clients send an unqualified repository coordinate.
        if source.provider == "skills-sh"
            && !package.starts_with("skillhub:")
            && !package.starts_with("skills-sh:")
        {
            return Ok(SkillMarketSource {
                url: base,
                ..source.clone()
            });
        }
    }
    Err("Marketplace changed or is disabled. Refresh marketplace results and retry.".into())
}

async fn fetch_configured_skill_markets(
    market: &SkillMarketConfig,
    query: Option<&str>,
    limit: u32,
) -> SkillMarketResults {
    let mut tasks = JoinSet::new();
    for (index, source) in market
        .sources
        .iter()
        .filter(|s| s.enabled)
        .cloned()
        .enumerate()
    {
        let query = query.map(str::to_owned);
        tasks.spawn(async move {
            let result = fetch_market_source(&source, query.as_deref(), limit).await;
            (index, source.name, result)
        });
    }
    let mut responses = Vec::new();
    let mut source_errors = Vec::new();
    while let Some(result) = tasks.join_next().await {
        match result {
            Ok((index, _, Ok(items))) => {
                responses.push((index, items.into_iter()));
            }
            Ok((_, name, Err(error))) => source_errors.push(format!("{name}: {error}")),
            Err(_) => source_errors.push("Marketplace request task failed".into()),
        }
    }
    responses.sort_by_key(|(index, _)| *index);
    // Interleave sources so the first configured market cannot consume the whole page.
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let mut received = false;
        for (_, items) in &mut responses {
            if let Some(item) = items.next() {
                received = true;
                if seen.insert(item.install_id.clone()) {
                    skills.push(item);
                }
                if skills.len() >= limit as usize {
                    return SkillMarketResults {
                        skills,
                        source_errors,
                    };
                }
            }
        }
        if !received {
            break;
        }
    }
    SkillMarketResults {
        skills,
        source_errors,
    }
}

async fn fetch_market_source(
    source: &SkillMarketSource,
    query: Option<&str>,
    limit: u32,
) -> Result<Vec<SkillMarketItem>, String> {
    let base = source_base_url(source)?;
    let mut items = match source.provider.as_str() {
        "skills-sh" => {
            fetch_skill_market(
                &base,
                &source.api_token,
                query.unwrap_or(DEFAULT_MARKET_QUERY),
                limit,
            )
            .await?
        }
        "skillhub" => {
            let client = SkillHubClient::new(&base, &source.api_token)?;
            client
                .search(query.unwrap_or(""), limit)
                .await?
                .into_iter()
                .map(|item| {
                    Ok(SkillMarketItem {
                        url: client.detail_url(&item.slug)?,
                        install_id: client.installation_id(&item.slug)?,
                        id: item.slug,
                        name: item.display_name,
                        description: item.summary.unwrap_or_default(),
                        source: base.clone(),
                        installs: 0,
                        market_name: None,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?
        }
        _ => return Err("Unsupported marketplace API format".into()),
    };
    for item in &mut items {
        item.market_name = Some(source.name.clone());
        if source.provider == "skills-sh" {
            item.install_id = format!("skills-sh:{base}#{}", item.install_id);
        }
        item.id = format!("{}:{}#{}", source.provider, base, item.id);
    }
    Ok(items)
}

async fn fetch_skill_market(
    api_base: &str,
    api_token: &str,
    query: &str,
    limit: u32,
) -> Result<Vec<SkillMarketItem>, String> {
    let base_url = api_base.trim_end_matches('/');
    let endpoint = format!("{}/api/search", base_url);

    openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Failed to initialize marketplace client")?;
    let mut request = client
        .get(&endpoint)
        .query(&[("q", query), ("limit", &limit.to_string())]);
    if !api_token.trim().is_empty() {
        request = request.bearer_auth(api_token.trim());
    }
    let response = request
        .send()
        .await
        .map_err(|_| "Could not reach marketplace. Check the URL and network connection.")?;

    if !response.status().is_success() {
        return Err(format!(
            "Skill market request failed with status {}",
            response.status()
        ));
    }

    let payload: SkillSearchApiResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to decode skill market response: {}", e))?;

    let mut seen_install_ids: HashSet<String> = HashSet::new();
    let mut items = Vec::new();

    for raw in payload.skills {
        let source = raw.source.trim().to_string();
        let install_id = if source.is_empty() {
            if raw.id.contains('@') {
                raw.id.clone()
            } else {
                format!("{}@{}", raw.id, raw.name)
            }
        } else {
            format!("{}@{}", source, raw.name)
        };

        if !seen_install_ids.insert(install_id.clone()) {
            continue;
        }

        items.push(SkillMarketItem {
            id: raw.id.clone(),
            name: raw.name,
            description: raw.description,
            source,
            installs: raw.installs,
            url: format!("{}/{}", base_url, raw.id.trim_start_matches('/')),
            install_id,
            market_name: None,
        });
    }

    fill_market_descriptions(&client, base_url, &mut items).await;

    Ok(items)
}

fn summarize_command_output(stdout: &str, stderr: &str) -> String {
    let primary = if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };

    if primary.is_empty() {
        return "Skill downloaded successfully.".to_string();
    }

    truncate_preview(primary)
}

fn truncate_preview(text: &str) -> String {
    if text.chars().count() <= MAX_OUTPUT_PREVIEW_CHARS {
        return text.to_string();
    }

    let truncated: String = text.chars().take(MAX_OUTPUT_PREVIEW_CHARS).collect();
    format!("{}...", truncated)
}

fn market_description_cache() -> &'static RwLock<HashMap<String, String>> {
    MARKET_DESCRIPTION_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

async fn fill_market_descriptions(client: &Client, base_url: &str, items: &mut [SkillMarketItem]) {
    let cache = market_description_cache();

    {
        let reader = cache.read().await;
        for item in items.iter_mut() {
            if !item.description.trim().is_empty() {
                continue;
            }
            if let Some(cached) = reader.get(&format!("{base_url}#{}", item.id)) {
                item.description = cached.clone();
            }
        }
    }

    let mut missing_ids = Vec::new();
    for item in items.iter() {
        if item.description.trim().is_empty() {
            missing_ids.push(item.id.clone());
        }
    }

    if missing_ids.is_empty() {
        return;
    }

    let mut join_set = JoinSet::new();
    let mut fetched = HashMap::new();

    for skill_id in missing_ids {
        let client_clone = client.clone();
        let page_url = format!("{}/{}", base_url, skill_id.trim_start_matches('/'));

        join_set.spawn(async move {
            let description = fetch_description_from_skill_page(&client_clone, &page_url).await;
            (skill_id, description)
        });

        if join_set.len() >= MARKET_DESC_FETCH_CONCURRENCY {
            if let Some(Ok((skill_id, Some(desc)))) = join_set.join_next().await {
                fetched.insert(skill_id, desc);
            }
        }
    }

    while let Some(result) = join_set.join_next().await {
        if let Ok((skill_id, Some(desc))) = result {
            fetched.insert(skill_id, desc);
        }
    }

    if fetched.is_empty() {
        return;
    }

    {
        let mut writer = cache.write().await;
        for (skill_id, desc) in &fetched {
            writer.insert(format!("{base_url}#{skill_id}"), desc.clone());
        }
    }

    for item in items.iter_mut() {
        if item.description.trim().is_empty() {
            if let Some(desc) = fetched.get(&item.id) {
                item.description = desc.clone();
            }
        }
    }
}

async fn fetch_description_from_skill_page(client: &Client, page_url: &str) -> Option<String> {
    let response = timeout(
        Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS),
        client.get(page_url).send(),
    )
    .await
    .ok()?
    .ok()?;

    if !response.status().is_success() {
        return None;
    }

    let html = timeout(
        Duration::from_secs(MARKET_DESC_FETCH_TIMEOUT_SECS),
        response.text(),
    )
    .await
    .ok()?
    .ok()?;

    extract_description_from_html(&html)
}

fn extract_description_from_html(html: &str) -> Option<String> {
    if let Some(prose_index) = html.find("class=\"prose") {
        let scope = &html[prose_index..];
        if let Some(p_start) = scope.find("<p>") {
            let content = &scope[p_start + 3..];
            if let Some(p_end) = content.find("</p>") {
                let raw = &content[..p_end];
                let normalized = normalize_html_text(raw);
                if !normalized.is_empty() {
                    return Some(limit_text_len(&normalized, MARKET_DESC_MAX_LEN));
                }
            }
        }
    }

    if let Some(twitter_desc) = extract_meta_content(html, "twitter:description") {
        let normalized = normalize_html_text(&twitter_desc);
        if is_meaningful_meta_description(&normalized) {
            return Some(limit_text_len(&normalized, MARKET_DESC_MAX_LEN));
        }
    }

    None
}

fn extract_meta_content(html: &str, key: &str) -> Option<String> {
    let pattern = format!(r#"<meta name="{}" content="([^"]+)""#, regex::escape(key));
    let re = Regex::new(&pattern).ok()?;
    let caps = re.captures(html)?;
    Some(caps.get(1)?.as_str().to_string())
}

fn normalize_html_text(raw: &str) -> String {
    let without_tags = if let Ok(re) = Regex::new(r"<[^>]+>") {
        re.replace_all(raw, " ").into_owned()
    } else {
        raw.to_string()
    };

    without_tags
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn is_meaningful_meta_description(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.is_empty() {
        return false;
    }

    if lower == "discover and install skills for ai agents." {
        return false;
    }

    !lower.starts_with("install the ")
}

fn limit_text_len(text: &str, max_len: usize) -> String {
    if text.chars().count() <= max_len {
        return text.to_string();
    }

    let mut truncated: String = text.chars().take(max_len).collect();
    truncated.push_str("...");
    truncated
}

#[cfg(test)]
mod tests {
    async fn market_fixture(
        body: &'static str,
        expected_path: &'static str,
        barrier: Option<std::sync::Arc<tokio::sync::Barrier>>,
    ) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).await.unwrap();
                bytes.push(byte[0]);
            }
            let request = String::from_utf8(bytes).unwrap();
            assert!(request.starts_with(expected_path), "{request}");
            assert!(request
                .to_lowercase()
                .contains("authorization: bearer test-key"));
            if let Some(barrier) = barrier {
                barrier.wait().await;
            }
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        format!("http://{address}/hub")
    }

    #[tokio::test]
    async fn markets_search_both_api_formats_concurrently_and_keep_partial_results() {
        use super::*;
        let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let sh = market_fixture(r#"{"skills":[{"id":"team/skills/review","name":"review","source":"team/skills","description":"Review code"}]}"#, "GET /hub/api/search?", Some(barrier.clone())).await;
        let hub = market_fixture(r#"{"results":[{"slug":"team--review","displayName":"Review","summary":"Review code"}]}"#, "GET /hub/api/v1/search?", Some(barrier)).await;
        let sources = vec![
            SkillMarketSource {
                id: "custom-sh".into(),
                name: "Internal".into(),
                url: sh.clone(),
                api_token: "test-key".into(),
                ..Default::default()
            },
            SkillMarketSource {
                id: "private".into(),
                name: "Private".into(),
                provider: "skillhub".into(),
                url: hub.clone(),
                api_token: "test-key".into(),
                ..Default::default()
            },
            SkillMarketSource {
                name: "Future".into(),
                provider: "future".into(),
                ..Default::default()
            },
            SkillMarketSource {
                name: "Disabled".into(),
                provider: "future".into(),
                enabled: false,
                ..Default::default()
            },
        ];
        let market = SkillMarketConfig { sources };
        let results = tokio::time::timeout(
            Duration::from_secs(5),
            fetch_configured_skill_markets(&market, Some("review"), 2),
        )
        .await
        .unwrap();
        assert_eq!(results.skills.len(), 2);
        assert_eq!(results.skills[0].market_name.as_deref(), Some("Internal"));
        assert_eq!(results.skills[1].market_name.as_deref(), Some("Private"));
        assert_eq!(
            results.skills[0].install_id,
            format!("skills-sh:{sh}#team/skills@review")
        );
        assert_eq!(
            results.skills[1].install_id,
            format!("skillhub:{hub}#team--review")
        );
        assert_eq!(
            results.source_errors,
            vec!["Future: Unsupported marketplace API format"]
        );
        assert!(!results.source_errors.join("").contains("test-key"));
        assert!(matches!(
            results.response(true).unwrap(),
            SkillMarketResponse::Diagnostics(_)
        ));
        assert!(resolve_market_installation(
            &market,
            &format!("skills-sh:{sh}#team/skills@review")
        )
        .is_ok());
        assert!(resolve_market_installation(
            &SkillMarketConfig { sources: vec![] },
            &format!("skillhub:{hub}#team--review")
        )
        .is_err());
    }

    #[tokio::test]
    async fn markets_preserve_legacy_wire_shapes_and_explicitly_disabled_sources() {
        use super::*;
        let legacy: SkillMarketListRequest =
            serde_json::from_value(serde_json::json!({ "limit": 20 })).unwrap();
        assert!(!legacy.include_diagnostics);
        let empty =
            fetch_configured_skill_markets(&SkillMarketConfig { sources: vec![] }, None, 20).await;
        assert_eq!(
            serde_json::to_value(empty.response(false).unwrap()).unwrap(),
            serde_json::json!([])
        );
        let disabled = SkillMarketConfig {
            sources: vec![SkillMarketSource {
                enabled: false,
                url: "invalid".into(),
                ..Default::default()
            }],
        };
        let results = fetch_configured_skill_markets(&disabled, None, 20).await;
        assert!(results.skills.is_empty());
        assert!(results.source_errors.is_empty());
        let failed = SkillMarketResults {
            skills: vec![],
            source_errors: vec!["Private: offline".into()],
        };
        assert_eq!(failed.response(false).unwrap_err(), "Private: offline");
    }
}
