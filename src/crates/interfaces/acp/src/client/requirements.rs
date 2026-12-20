use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::time::Duration;

use openbitfun_core::service::remote_ssh::{SSHCommandOptions, SSHConnectionManager};
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use tokio::process::Command;

use super::builtin_clients::builtin_acp_client_preset;
use super::config::{AcpClientConfig, AcpRequirementProbeItem};
use super::remote_shell::{remote_user_shell_command, render_remote_env_assignments, shell_escape};

const REQUIREMENT_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const PROXY_DETECT_TIMEOUT: Duration = Duration::from_millis(1500);
const ADAPTER_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const CLI_INSTALL_TIMEOUT: Duration = Duration::from_secs(600);

const PROXY_ENV_KEYS: [&str; 6] = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
];
const NO_PROXY_ENV_KEYS: [&str; 2] = ["NO_PROXY", "no_proxy"];
const LOOPBACK_NO_PROXY_ENTRIES: [&str; 3] = ["localhost", "127.0.0.1", "::1"];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedProxyEnv {
    pub(crate) http_proxy: Option<String>,
    pub(crate) https_proxy: Option<String>,
    pub(crate) all_proxy: Option<String>,
    pub(crate) no_proxy: Option<String>,
}

impl ResolvedProxyEnv {
    pub(crate) fn is_empty(&self) -> bool {
        self.http_proxy.is_none() && self.https_proxy.is_none() && self.all_proxy.is_none()
    }

    pub(crate) fn redacted_summary(&self) -> String {
        let mut parts = Vec::new();
        if let Some(url) = self.http_proxy.as_deref() {
            parts.push(format!("http={}", redact_proxy_url(url)));
        }
        if let Some(url) = self.https_proxy.as_deref() {
            parts.push(format!("https={}", redact_proxy_url(url)));
        }
        if let Some(url) = self.all_proxy.as_deref() {
            parts.push(format!("all={}", redact_proxy_url(url)));
        }
        parts.join(", ")
    }
}

pub(crate) struct AcpRequirementSpec<'a> {
    pub(crate) tool_command: &'a str,
    pub(crate) install_package: Option<&'a str>,
    pub(crate) adapter: Option<AcpAdapterSpec<'a>>,
}

pub(crate) struct AcpAdapterSpec<'a> {
    pub(crate) package: &'a str,
    pub(crate) bin: &'a str,
}

pub(crate) fn acp_requirement_spec<'a>(
    client_id: &'a str,
    config: Option<&'a AcpClientConfig>,
) -> AcpRequirementSpec<'a> {
    if let Some(preset) = builtin_acp_client_preset(client_id) {
        return AcpRequirementSpec {
            tool_command: preset.tool_command,
            install_package: preset.install_package,
            adapter: match (preset.adapter_package, preset.adapter_bin) {
                (Some(package), Some(bin)) => Some(AcpAdapterSpec { package, bin }),
                _ => None,
            },
        };
    }

    AcpRequirementSpec {
        tool_command: config
            .map(|config| config.command.as_str())
            .unwrap_or(client_id),
        install_package: None,
        adapter: None,
    }
}

pub(crate) async fn probe_executable(command: &str) -> AcpRequirementProbeItem {
    let path = find_executable(command);
    let mut item = AcpRequirementProbeItem {
        name: command.to_string(),
        installed: path.is_some(),
        version: None,
        path: path.as_ref().map(|path| path.to_string_lossy().to_string()),
        error: None,
    };

    if let Some(path) = path {
        match run_command_with_timeout(path.as_os_str(), ["--version"], REQUIREMENT_PROBE_TIMEOUT)
            .await
        {
            Ok(output) if output.status.success() => {
                item.version = parse_version_text(&output.stdout)
                    .or_else(|| parse_version_text(&output.stderr));
            }
            Ok(output) => {
                item.error = Some(command_error_summary(&output.stderr, &output.stdout));
            }
            Err(error) => {
                item.error = Some(error);
            }
        }
    }

    item
}

pub(crate) async fn probe_npm_adapter(package: &str, bin: &str) -> AcpRequirementProbeItem {
    probe_npm_adapter_with_path(package, bin, None).await
}

async fn probe_npm_adapter_with_path(
    package: &str,
    bin: &str,
    configured_path: Option<&OsStr>,
) -> AcpRequirementProbeItem {
    let mut item = AcpRequirementProbeItem {
        name: package.to_string(),
        installed: false,
        version: None,
        path: None,
        error: None,
    };
    if find_executable_with_path("npx", configured_path).is_some() {
        return npx_adapter_probe_item(package);
    }

    let npm_path = find_executable_with_path("npm", configured_path);
    let Some(npm_path) = npm_path else {
        item.error = Some("npm and npx are not available on PATH".to_string());
        return item;
    };

    let global_args = ["ls", "-g", "--json", "--depth=0", package];
    match run_command_with_timeout(npm_path.as_os_str(), global_args, REQUIREMENT_PROBE_TIMEOUT)
        .await
    {
        Ok(output) if output.status.success() => {
            if let Some(version) = npm_ls_package_version(&output.stdout, package) {
                item.installed = true;
                item.version = Some(version);
                item.path = Some("npm global".to_string());
                return item;
            }
        }
        Ok(output) => {
            item.error = Some(command_error_summary(&output.stderr, &output.stdout));
        }
        Err(error) => {
            item.error = Some(error);
        }
    }

    let offline_args = npm_offline_probe_args(package, bin);
    match run_command_with_timeout(
        npm_path.as_os_str(),
        offline_args.iter().map(String::as_str),
        REQUIREMENT_PROBE_TIMEOUT,
    )
    .await
    {
        Ok(output) if output.status.success() => {
            item.installed = true;
            item.path = Some("npm offline cache".to_string());
            item.error = None;
        }
        Ok(output) => {
            item.error = Some(command_error_summary(&output.stderr, &output.stdout));
        }
        Err(error) => {
            item.error = Some(error);
        }
    }

    item
}

fn npm_offline_probe_args(package: &str, bin: &str) -> [String; 7] {
    [
        "exec".to_string(),
        "--offline".to_string(),
        "--yes".to_string(),
        format!("--package={package}"),
        "--".to_string(),
        bin.to_string(),
        "--help".to_string(),
    ]
}

fn npx_adapter_probe_item(package: &str) -> AcpRequirementProbeItem {
    AcpRequirementProbeItem {
        name: package.to_string(),
        installed: true,
        version: None,
        path: Some("npx auto-install".to_string()),
        error: None,
    }
}

pub(crate) async fn probe_remote_executable(
    ssh_manager: &SSHConnectionManager,
    connection_id: &str,
    command: &str,
    env: Option<&HashMap<String, String>>,
) -> AcpRequirementProbeItem {
    let mut item = AcpRequirementProbeItem {
        name: command.to_string(),
        installed: false,
        version: None,
        path: None,
        error: None,
    };

    let env_prefix = render_remote_env_prefix(env);
    let resolve_command =
        remote_user_shell_command(&format!("{env_prefix}command -v {}", shell_escape(command)));
    match ssh_manager
        .execute_command(connection_id, &resolve_command)
        .await
    {
        Ok((stdout, _stderr, 0)) => {
            let resolved_path = stdout
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(ToString::to_string);
            item.installed = resolved_path.is_some();
            item.path = resolved_path;
        }
        Ok((stdout, stderr, _)) => {
            let summary = remote_command_error_summary(&stderr, &stdout);
            if !summary.is_empty() {
                item.error = Some(summary);
            }
        }
        Err(error) => {
            item.error = Some(error.to_string());
        }
    }

    if item.installed {
        let version_command =
            remote_user_shell_command(&format!("{env_prefix}{} --version", shell_escape(command)));
        match ssh_manager
            .execute_command(connection_id, &version_command)
            .await
        {
            Ok((stdout, stderr, 0)) => {
                item.version = parse_version_text(stdout.as_bytes())
                    .or_else(|| parse_version_text(stderr.as_bytes()));
            }
            Ok((stdout, stderr, _)) => {
                item.error = Some(remote_command_error_summary(&stderr, &stdout));
            }
            Err(error) => {
                item.error = Some(error.to_string());
            }
        }
    }

    item
}

pub(crate) async fn probe_remote_npx_adapter(
    ssh_manager: &SSHConnectionManager,
    connection_id: &str,
    package: &str,
    env: Option<&HashMap<String, String>>,
) -> AcpRequirementProbeItem {
    let mut item = AcpRequirementProbeItem {
        name: package.to_string(),
        installed: false,
        version: None,
        path: None,
        error: None,
    };

    let env_prefix = render_remote_env_prefix(env);
    let resolve_command = remote_user_shell_command(&format!("{env_prefix}command -v npx"));
    match ssh_manager
        .execute_command(connection_id, &resolve_command)
        .await
    {
        Ok((stdout, _stderr, 0)) => {
            item.installed = true;
            item.path = stdout
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(ToString::to_string)
                .or_else(|| Some("remote npx auto-install".to_string()));
        }
        Ok((stdout, stderr, _)) => {
            let summary = remote_command_error_summary(&stderr, &stdout);
            item.error = Some(if summary.is_empty() {
                "npx is not available on remote PATH".to_string()
            } else {
                summary
            });
        }
        Err(error) => {
            item.error = Some(error.to_string());
        }
    }

    item
}

pub(crate) async fn predownload_npm_adapter(package: &str, bin: &str) -> OpenBitFunResult<()> {
    let npm_path = find_executable("npm")
        .ok_or_else(|| OpenBitFunError::service("npm is not available on PATH".to_string()))?;
    let args = npm_predownload_args(package, bin);

    match run_command_with_timeout(
        npm_path.as_os_str(),
        args.iter().map(String::as_str),
        ADAPTER_DOWNLOAD_TIMEOUT,
    )
    .await
    {
        Ok(output) if output.status.success() => Ok(()),
        Ok(output) => Err(OpenBitFunError::service(format!(
            "Failed to predownload ACP adapter '{}': {}",
            package,
            command_error_summary(&output.stderr, &output.stdout)
        ))),
        Err(error) => Err(OpenBitFunError::service(format!(
            "Failed to predownload ACP adapter '{}': {}",
            package, error
        ))),
    }
}

fn npm_predownload_args(package: &str, bin: &str) -> [String; 6] {
    [
        "exec".to_string(),
        "--yes".to_string(),
        format!("--package={package}"),
        "--".to_string(),
        bin.to_string(),
        "--help".to_string(),
    ]
}

pub(crate) async fn install_npm_cli_package(package: &str) -> OpenBitFunResult<()> {
    let npm_path = find_executable("npm")
        .ok_or_else(|| OpenBitFunError::service("npm is not available on PATH".to_string()))?;
    let args = ["install", "-g", package];

    match run_command_with_timeout(npm_path.as_os_str(), args, CLI_INSTALL_TIMEOUT).await {
        Ok(output) if output.status.success() => Ok(()),
        Ok(output) => Err(OpenBitFunError::service(format!(
            "Failed to install ACP agent CLI '{}': {}",
            package,
            command_error_summary(&output.stderr, &output.stdout)
        ))),
        Err(error) => Err(OpenBitFunError::service(format!(
            "Failed to install ACP agent CLI '{}': {}",
            package, error
        ))),
    }
}

pub(crate) async fn install_remote_npm_cli_package(
    ssh_manager: &SSHConnectionManager,
    connection_id: &str,
    package: &str,
) -> OpenBitFunResult<()> {
    let command = remote_user_shell_command(&format!("npm install -g {}", shell_escape(package)));
    let timeout_ms = u64::try_from(CLI_INSTALL_TIMEOUT.as_millis()).unwrap_or(u64::MAX);
    match ssh_manager
        .execute_command_with_options(
            connection_id,
            &command,
            SSHCommandOptions {
                timeout_ms: Some(timeout_ms),
                cancellation_token: None,
            },
        )
        .await
    {
        Ok(output) if output.exit_code == 0 && !output.timed_out && !output.interrupted => Ok(()),
        Ok(output) if output.timed_out => Err(OpenBitFunError::service(format!(
            "Failed to install remote ACP agent CLI '{}': command timed out",
            package
        ))),
        Ok(output) if output.interrupted => Err(OpenBitFunError::service(format!(
            "Failed to install remote ACP agent CLI '{}': command was cancelled",
            package
        ))),
        Ok(output) => Err(OpenBitFunError::service(format!(
            "Failed to install remote ACP agent CLI '{}': {}",
            package,
            remote_command_error_summary(&output.stderr, &output.stdout)
        ))),
        Err(error) => Err(OpenBitFunError::service(format!(
            "Failed to install remote ACP agent CLI '{}': {}",
            package, error
        ))),
    }
}

pub(crate) fn resolve_configured_command(
    command: &str,
    extra_env: &HashMap<String, String>,
) -> PathBuf {
    let configured_path = configured_path_value(extra_env);
    find_executable_with_path(command, configured_path.as_deref())
        .unwrap_or_else(|| PathBuf::from(command))
}

pub(crate) fn apply_command_environment(
    command: &mut Command,
    extra_env: Option<&HashMap<String, String>>,
) {
    let configured_path = extra_env.and_then(configured_path_value);
    let search_path = joined_command_search_path(configured_path.as_deref());
    if !search_path.is_empty() {
        command.env("PATH", search_path);
    }

    if let Some(extra_env) = extra_env {
        for (key, value) in extra_env {
            if !key.eq_ignore_ascii_case("PATH") {
                command.env(key, value);
            }
        }
    }
}

pub(crate) fn has_explicit_proxy_env(extra_env: Option<&HashMap<String, String>>) -> bool {
    has_explicit_proxy_env_with(extra_env, |key| env::var(key).ok())
}

fn has_explicit_proxy_env_with<F>(
    extra_env: Option<&HashMap<String, String>>,
    mut lookup_env: F,
) -> bool
where
    F: FnMut(&str) -> Option<String>,
{
    if let Some(extra_env) = extra_env {
        if extra_env
            .keys()
            .any(|key| PROXY_ENV_KEYS.iter().any(|k| key.eq_ignore_ascii_case(k)))
        {
            return true;
        }
    }
    PROXY_ENV_KEYS.iter().any(|key| {
        lookup_env(key)
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
    })
}

fn has_explicit_no_proxy_env_with<F>(
    extra_env: Option<&HashMap<String, String>>,
    mut lookup_env: F,
) -> bool
where
    F: FnMut(&str) -> Option<String>,
{
    if let Some(extra_env) = extra_env {
        if extra_env.keys().any(|key| {
            NO_PROXY_ENV_KEYS
                .iter()
                .any(|k| key.eq_ignore_ascii_case(k))
        }) {
            return true;
        }
    }
    NO_PROXY_ENV_KEYS.iter().any(|key| {
        lookup_env(key)
            .as_deref()
            .map(str::trim)
            .is_some_and(|value| !value.is_empty())
    })
}

pub(crate) fn apply_fallback_proxy_environment(
    command: &mut Command,
    extra_env: Option<&HashMap<String, String>>,
    proxy: &ResolvedProxyEnv,
) -> bool {
    let pairs = fallback_proxy_env_pairs_with(extra_env, proxy, |key| env::var(key).ok());
    if pairs.is_empty() {
        return false;
    }
    for (key, value) in pairs {
        command.env(key, value);
    }
    true
}

fn fallback_proxy_env_pairs_with<F>(
    extra_env: Option<&HashMap<String, String>>,
    proxy: &ResolvedProxyEnv,
    mut lookup_env: F,
) -> Vec<(&'static str, String)>
where
    F: FnMut(&str) -> Option<String>,
{
    if proxy.is_empty() || has_explicit_proxy_env_with(extra_env, &mut lookup_env) {
        return Vec::new();
    }
    let mut pairs = Vec::new();
    if let Some(http_proxy) = proxy.http_proxy.as_ref() {
        pairs.push(("HTTP_PROXY", http_proxy.clone()));
        pairs.push(("http_proxy", http_proxy.clone()));
    }
    if let Some(https_proxy) = proxy.https_proxy.as_ref() {
        pairs.push(("HTTPS_PROXY", https_proxy.clone()));
        pairs.push(("https_proxy", https_proxy.clone()));
    }
    if let Some(all_proxy) = proxy.all_proxy.as_ref() {
        pairs.push(("ALL_PROXY", all_proxy.clone()));
        pairs.push(("all_proxy", all_proxy.clone()));
    }
    if !pairs.is_empty() && !has_explicit_no_proxy_env_with(extra_env, &mut lookup_env) {
        let no_proxy = proxy
            .no_proxy
            .clone()
            .unwrap_or_else(|| LOOPBACK_NO_PROXY_ENTRIES.join(","));
        if !no_proxy.trim().is_empty() {
            pairs.push(("NO_PROXY", no_proxy.clone()));
            pairs.push(("no_proxy", no_proxy));
        }
    }
    pairs
}

pub(crate) fn proxy_env_from_config(
    proxy: &openbitfun_core::service::config::types::ProxyConfig,
) -> Option<ResolvedProxyEnv> {
    if !proxy.enabled {
        return None;
    }
    let raw_url = proxy.url.trim();
    if raw_url.is_empty() {
        return None;
    }
    let url = format_proxy_url_with_auth(
        raw_url,
        proxy.username.as_deref(),
        proxy.password.as_deref(),
    );
    let lower = url.to_ascii_lowercase();
    let no_proxy = Some(LOOPBACK_NO_PROXY_ENTRIES.join(","));
    if lower.starts_with("socks") {
        Some(ResolvedProxyEnv {
            http_proxy: None,
            https_proxy: None,
            all_proxy: Some(url),
            no_proxy,
        })
    } else {
        Some(ResolvedProxyEnv {
            http_proxy: Some(url.clone()),
            https_proxy: Some(url),
            all_proxy: None,
            no_proxy,
        })
    }
}

pub(crate) async fn detect_os_proxy_env() -> Option<ResolvedProxyEnv> {
    #[cfg(target_os = "macos")]
    {
        let mut command =
            openbitfun_core::util::process_manager::create_tokio_command("/usr/sbin/scutil");
        command.arg("--proxy");
        let output = tokio::time::timeout(PROXY_DETECT_TIMEOUT, command.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        return parse_macos_scutil_proxy(&String::from_utf8_lossy(&output.stdout));
    }

    #[cfg(windows)]
    {
        let mut command = openbitfun_core::util::process_manager::create_tokio_command("reg");
        command.args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ]);
        let output = tokio::time::timeout(PROXY_DETECT_TIMEOUT, command.output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        return parse_windows_reg_proxy(&String::from_utf8_lossy(&output.stdout));
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        None
    }
}

fn format_proxy_url_with_auth(
    raw_url: &str,
    username: Option<&str>,
    password: Option<&str>,
) -> String {
    let normalized = if raw_url.contains("://") {
        raw_url.to_string()
    } else {
        format!("http://{raw_url}")
    };
    let Some(username) = username.map(str::trim).filter(|value| !value.is_empty()) else {
        return normalized;
    };
    let Some((scheme, rest)) = normalized.split_once("://") else {
        return normalized;
    };
    let authority_end = rest.find('/').unwrap_or(rest.len());
    if rest[..authority_end].contains('@') {
        return normalized;
    }
    let encoded_user = percent_encode_userinfo(username);
    let credentials = match password.filter(|value| !value.is_empty()) {
        Some(password) => format!("{encoded_user}:{}", percent_encode_userinfo(password)),
        None => encoded_user,
    };
    format!("{scheme}://{credentials}@{rest}")
}

fn percent_encode_userinfo(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            encoded.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn redact_proxy_url(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_string();
    };
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let Some((_, host)) = authority.rsplit_once('@') else {
        return url.to_string();
    };
    format!("{scheme}://***@{host}{}", &rest[authority_end..])
}

#[cfg(any(target_os = "macos", test))]
fn format_host_port_proxy(scheme: &str, host: &str, port: &str) -> Option<String> {
    let host = host.trim();
    let port = port.trim();
    if host.is_empty() || port.is_empty() {
        return None;
    }
    if host.contains("://") {
        return Some(format!("{host}:{port}"));
    }
    let formatted_host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    Some(format!("{scheme}://{formatted_host}:{port}"))
}

#[cfg(any(target_os = "macos", windows, test))]
fn merge_no_proxy_entries<I>(entries: I) -> String
where
    I: IntoIterator<Item = String>,
{
    let mut merged: Vec<String> = LOOPBACK_NO_PROXY_ENTRIES
        .iter()
        .map(|entry| (*entry).to_string())
        .collect();
    for entry in entries {
        let trimmed = entry.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("<local>") {
            continue;
        }
        if !merged
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(trimmed))
        {
            merged.push(trimmed.to_string());
        }
    }
    merged.join(",")
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_scutil_proxy(output: &str) -> Option<ResolvedProxyEnv> {
    let mut values: HashMap<String, String> = HashMap::new();
    let mut exceptions: Vec<String> = Vec::new();
    let mut in_exceptions = false;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, value)) = line.split_once(':') {
                let entry = value.trim();
                if !entry.is_empty() {
                    exceptions.push(entry.to_string());
                }
            }
            continue;
        }
        if line.starts_with("ExceptionsList") && line.contains("<array>") {
            in_exceptions = true;
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim();
            let value = value.trim();
            if !key.is_empty() && !value.is_empty() && !value.starts_with('<') {
                values.insert(key.to_string(), value.to_string());
            }
        }
    }

    let mut http_proxy = if values.get("HTTPEnable").map(String::as_str) == Some("1") {
        values
            .get("HTTPProxy")
            .zip(values.get("HTTPPort"))
            .and_then(|(host, port)| format_host_port_proxy("http", host, port))
    } else {
        None
    };
    let mut https_proxy = if values.get("HTTPSEnable").map(String::as_str) == Some("1") {
        values
            .get("HTTPSProxy")
            .zip(values.get("HTTPSPort"))
            .and_then(|(host, port)| format_host_port_proxy("http", host, port))
    } else {
        None
    };
    if http_proxy.is_none() {
        http_proxy = https_proxy.clone();
    }
    if https_proxy.is_none() {
        https_proxy = http_proxy.clone();
    }
    let all_proxy = if values.get("SOCKSEnable").map(String::as_str) == Some("1") {
        values
            .get("SOCKSProxy")
            .zip(values.get("SOCKSPort"))
            .and_then(|(host, port)| format_host_port_proxy("socks5", host, port))
    } else {
        None
    };

    let resolved = ResolvedProxyEnv {
        http_proxy,
        https_proxy,
        all_proxy,
        no_proxy: Some(merge_no_proxy_entries(exceptions)),
    };
    (!resolved.is_empty()).then_some(resolved)
}

#[cfg(any(windows, test))]
fn split_first_token(input: &str) -> Option<(&str, &str)> {
    let trimmed = input.trim_start();
    if trimmed.is_empty() {
        return None;
    }
    let idx = trimmed.find(char::is_whitespace)?;
    Some((&trimmed[..idx], trimmed[idx..].trim_start()))
}

#[cfg(any(windows, test))]
fn parse_windows_reg_proxy(output: &str) -> Option<ResolvedProxyEnv> {
    let mut proxy_enable = false;
    let mut proxy_server: Option<String> = None;
    let mut proxy_override: Option<String> = None;

    for raw_line in output.lines() {
        let line = raw_line.trim();
        let Some((name, rest)) = split_first_token(line) else {
            continue;
        };
        let Some((_reg_type, value)) = split_first_token(rest) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if name.eq_ignore_ascii_case("ProxyEnable") {
            let parsed = value
                .strip_prefix("0x")
                .or_else(|| value.strip_prefix("0X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| value.parse::<u32>().ok())
                .unwrap_or(0);
            proxy_enable = parsed != 0;
        } else if name.eq_ignore_ascii_case("ProxyServer") && !value.is_empty() {
            proxy_server = Some(value.to_string());
        } else if name.eq_ignore_ascii_case("ProxyOverride") && !value.is_empty() {
            proxy_override = Some(value.to_string());
        }
    }

    if !proxy_enable {
        return None;
    }
    let server = proxy_server?;
    let mut http_proxy = None;
    let mut https_proxy = None;
    let mut all_proxy = None;
    if server.contains('=') {
        for entry in server.split(';') {
            let Some((scheme, target)) = entry.split_once('=') else {
                continue;
            };
            let target = target.trim();
            if target.is_empty() {
                continue;
            }
            let with_http = if target.contains("://") {
                target.to_string()
            } else {
                format!("http://{target}")
            };
            match scheme.trim().to_ascii_lowercase().as_str() {
                "http" => http_proxy = Some(with_http),
                "https" => https_proxy = Some(with_http),
                "socks" => {
                    all_proxy = Some(if target.contains("://") {
                        target.to_string()
                    } else {
                        format!("socks5://{target}")
                    });
                }
                _ => {}
            }
        }
        if http_proxy.is_none() {
            http_proxy = https_proxy.clone();
        }
        if https_proxy.is_none() {
            https_proxy = http_proxy.clone();
        }
    } else if server.to_ascii_lowercase().starts_with("socks") {
        all_proxy = Some(server);
    } else {
        let normalized = if server.contains("://") {
            server
        } else {
            format!("http://{server}")
        };
        http_proxy = Some(normalized.clone());
        https_proxy = Some(normalized);
    }

    let overrides = proxy_override
        .unwrap_or_default()
        .split(';')
        .map(str::to_string)
        .collect::<Vec<_>>();
    let resolved = ResolvedProxyEnv {
        http_proxy,
        https_proxy,
        all_proxy,
        no_proxy: Some(merge_no_proxy_entries(overrides)),
    };
    (!resolved.is_empty()).then_some(resolved)
}

async fn run_command_with_timeout<I, S>(
    program: &OsStr,
    args: I,
    timeout: Duration,
) -> Result<std::process::Output, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = openbitfun_core::util::process_manager::create_tokio_command(program);
    command.args(args);
    apply_command_environment(&mut command, None);
    match tokio::time::timeout(timeout, command.output()).await {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("Timed out while checking command".to_string()),
    }
}

fn npm_ls_package_version(stdout: &[u8], package: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(stdout).ok()?;
    value
        .get("dependencies")?
        .get(package)?
        .get("version")?
        .as_str()
        .map(ToString::to_string)
}

fn parse_version_text(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToString::to_string)
}

fn command_error_summary(stderr: &[u8], stdout: &[u8]) -> String {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    if !stderr.is_empty() {
        return truncate_error(stderr);
    }
    let stdout = String::from_utf8_lossy(stdout).trim().to_string();
    if !stdout.is_empty() {
        return truncate_error(stdout);
    }
    "Command exited unsuccessfully".to_string()
}

fn remote_command_error_summary(stderr: &str, stdout: &str) -> String {
    let stderr = stderr.trim().to_string();
    if !stderr.is_empty() {
        return truncate_error(stderr);
    }
    let stdout = stdout.trim().to_string();
    if !stdout.is_empty() {
        return truncate_error(stdout);
    }
    String::new()
}

fn truncate_error(value: String) -> String {
    const MAX_LEN: usize = 240;
    if value.chars().count() <= MAX_LEN {
        return value;
    }
    format!("{}...", value.chars().take(MAX_LEN).collect::<String>())
}

fn render_remote_env_prefix(env: Option<&HashMap<String, String>>) -> String {
    let Some(env) = env else {
        return String::new();
    };
    let assignments = render_remote_env_assignments(env);
    if assignments.is_empty() {
        return String::new();
    }
    format!("{} ", assignments.join(" "))
}

fn find_executable(command: &str) -> Option<PathBuf> {
    find_executable_with_path(command, None)
}

fn find_executable_with_path(command: &str, configured_path: Option<&OsStr>) -> Option<PathBuf> {
    let command_path = PathBuf::from(command);
    if command_path.components().count() > 1 {
        return executable_file(&command_path).then_some(command_path);
    }

    for directory in command_search_paths(configured_path) {
        for candidate in executable_candidates(&directory, command) {
            if executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn configured_path_value(extra_env: &HashMap<String, String>) -> Option<OsString> {
    extra_env
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| OsString::from(value))
}

fn joined_command_search_path(configured_path: Option<&OsStr>) -> OsString {
    let paths = command_search_paths(configured_path);
    if paths.is_empty() {
        return OsString::new();
    }
    env::join_paths(paths).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

fn command_search_paths(configured_path: Option<&OsStr>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();

    if let Some(configured_path) = configured_path {
        push_split_paths(&mut paths, &mut seen, configured_path);
    }
    if let Some(env_path) = env::var_os("PATH") {
        push_split_paths(&mut paths, &mut seen, &env_path);
    }

    push_user_bin_paths(&mut paths, &mut seen);
    push_system_bin_paths(&mut paths, &mut seen);
    paths
}

fn push_split_paths(paths: &mut Vec<PathBuf>, seen: &mut HashSet<OsString>, value: &OsStr) {
    for directory in env::split_paths(value) {
        push_search_path(paths, seen, directory);
    }
}

fn push_user_bin_paths(paths: &mut Vec<PathBuf>, seen: &mut HashSet<OsString>) {
    let Some(home) = env::var_os("HOME") else {
        return;
    };
    let home = PathBuf::from(home);
    push_existing_search_path(paths, seen, home.join(".local/bin"));
    push_existing_search_path(paths, seen, home.join(".cargo/bin"));
    push_existing_search_path(paths, seen, home.join(".npm-global/bin"));
}

fn push_system_bin_paths(paths: &mut Vec<PathBuf>, seen: &mut HashSet<OsString>) {
    #[cfg(target_os = "macos")]
    {
        for prefix in ["/opt/homebrew", "/usr/local"] {
            push_existing_search_path(paths, seen, PathBuf::from(format!("{prefix}/bin")));
            push_existing_search_path(paths, seen, PathBuf::from(format!("{prefix}/sbin")));
            for node in ["node", "node@18", "node@20", "node@22", "node@24"] {
                push_existing_search_path(
                    paths,
                    seen,
                    PathBuf::from(format!("{prefix}/opt/{node}/bin")),
                );
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (paths, seen);
    }
}

fn push_existing_search_path(
    paths: &mut Vec<PathBuf>,
    seen: &mut HashSet<OsString>,
    path: PathBuf,
) {
    if path.is_dir() {
        push_search_path(paths, seen, path);
    }
}

fn push_search_path(paths: &mut Vec<PathBuf>, seen: &mut HashSet<OsString>, path: PathBuf) {
    if path.as_os_str().is_empty() {
        return;
    }

    let key = search_path_key(&path);
    if seen.insert(key) {
        paths.push(path);
    }
}

fn search_path_key(path: &Path) -> OsString {
    #[cfg(windows)]
    {
        OsString::from(path.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        path.as_os_str().to_os_string()
    }
}

fn executable_candidates(directory: &Path, command: &str) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let command_path = PathBuf::from(command);
        if command_path.extension().is_some() {
            return vec![directory.join(command)];
        }
        let extensions = env::var_os("PATHEXT").unwrap_or_else(|| OsString::from(".EXE;.BAT;.CMD"));
        extensions
            .to_string_lossy()
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(|extension| directory.join(format!("{command}{extension}")))
            .collect()
    }

    #[cfg(not(windows))]
    {
        vec![directory.join(command)]
    }
}

fn executable_file(path: &Path) -> bool {
    path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn npm_adapter_argument_builders_preserve_cli_order() {
        assert_eq!(
            npm_offline_probe_args("@agentclientprotocol/codex-acp", "codex-acp"),
            [
                "exec",
                "--offline",
                "--yes",
                "--package=@agentclientprotocol/codex-acp",
                "--",
                "codex-acp",
                "--help",
            ]
            .map(str::to_string)
        );
        assert_eq!(
            npm_predownload_args("@agentclientprotocol/codex-acp", "codex-acp"),
            [
                "exec",
                "--yes",
                "--package=@agentclientprotocol/codex-acp",
                "--",
                "codex-acp",
                "--help",
            ]
            .map(str::to_string)
        );
    }

    #[test]
    fn builtin_adapter_specs_use_maintained_agent_client_protocol_packages() {
        let claude = acp_requirement_spec("claude-code", None)
            .adapter
            .expect("Claude adapter");
        assert_eq!(claude.package, "@agentclientprotocol/claude-agent-acp");
        assert_eq!(claude.bin, "claude-agent-acp");

        let codex = acp_requirement_spec("codex", None)
            .adapter
            .expect("Codex adapter");
        assert_eq!(codex.package, "@agentclientprotocol/codex-acp");
        assert_eq!(codex.bin, "codex-acp");
    }

    #[test]
    fn command_search_paths_keep_configured_path_first() {
        let configured_paths = env::join_paths([
            PathBuf::from("/tmp/openbitfun-acp-first"),
            PathBuf::from("/tmp/openbitfun-acp-second"),
        ])
        .expect("test paths should be joinable");

        let paths = command_search_paths(Some(&configured_paths));

        assert_eq!(
            paths.first(),
            Some(&PathBuf::from("/tmp/openbitfun-acp-first"))
        );
        assert_eq!(
            paths.get(1),
            Some(&PathBuf::from("/tmp/openbitfun-acp-second"))
        );
    }

    #[test]
    fn find_executable_uses_configured_path() {
        let test_dir = env::temp_dir().join(format!("openbitfun-acp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&test_dir).expect("test dir should be created");

        #[cfg(windows)]
        let file_name = "openbitfun-test-tool.EXE";
        #[cfg(not(windows))]
        let file_name = "openbitfun-test-tool";

        let executable = test_dir.join(file_name);
        std::fs::write(&executable, b"").expect("test executable should be written");

        let found = find_executable_with_path("openbitfun-test-tool", Some(test_dir.as_os_str()));

        let _ = std::fs::remove_dir_all(&test_dir);
        assert_eq!(found, Some(executable));
    }

    #[test]
    fn npx_adapter_probe_item_marks_auto_install_available() {
        let item = npx_adapter_probe_item("@agentclientprotocol/codex-acp");

        assert_eq!(item.name, "@agentclientprotocol/codex-acp");
        assert!(item.installed);
        assert_eq!(item.path.as_deref(), Some("npx auto-install"));
        assert!(item.error.is_none());
    }

    #[test]
    fn probe_npm_adapter_skips_npm_probe_when_npx_is_available() {
        let test_dir = env::temp_dir().join(format!("openbitfun-acp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&test_dir).expect("test dir should be created");
        let npm_marker = test_dir.join("npm-was-run");

        write_command_stub(&test_dir, "npx", "");
        write_command_stub(&test_dir, "npm", &npm_probe_marker_script(&npm_marker));

        let runtime = tokio::runtime::Runtime::new().expect("tokio runtime should be created");
        let item = runtime.block_on(probe_npm_adapter_with_path(
            "@agentclientprotocol/codex-acp",
            "codex-acp",
            Some(test_dir.as_os_str()),
        ));

        assert!(item.installed);
        assert_eq!(item.path.as_deref(), Some("npx auto-install"));
        assert!(
            !npm_marker.exists(),
            "npm probe should not run when npx can launch the adapter"
        );
        let _ = std::fs::remove_dir_all(&test_dir);
    }

    #[test]
    fn remote_env_prefix_uses_valid_keys_in_stable_order() {
        let env = HashMap::from([
            ("INVALID-NAME".to_string(), "ignored".to_string()),
            ("PATH".to_string(), "/remote/bin:/usr/bin".to_string()),
            ("ACP_HOME".to_string(), "/tmp/acp home".to_string()),
        ]);

        assert_eq!(
            render_remote_env_prefix(Some(&env)),
            "ACP_HOME='/tmp/acp home' PATH=/remote/bin:/usr/bin "
        );
    }

    #[test]
    fn parse_macos_scutil_proxy_extracts_http_https_socks_and_no_proxy() {
        let sample = r#"<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : <local>
    3 : *.local
  }
  HTTPEnable : 1
  HTTPPort : 10081
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 10081
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 10082
  SOCKSProxy : 127.0.0.1
}"#;

        let parsed = parse_macos_scutil_proxy(sample).expect("proxy should be parsed");
        assert_eq!(parsed.http_proxy.as_deref(), Some("http://127.0.0.1:10081"));
        assert_eq!(
            parsed.https_proxy.as_deref(),
            Some("http://127.0.0.1:10081")
        );
        assert_eq!(
            parsed.all_proxy.as_deref(),
            Some("socks5://127.0.0.1:10082")
        );
        assert_eq!(
            parsed.no_proxy.as_deref(),
            Some("localhost,127.0.0.1,::1,192.168.0.0/16,*.local")
        );
    }

    #[test]
    fn parse_windows_reg_proxy_extracts_enabled_proxy_and_overrides() {
        let sample = r#"
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    *.internal;<local>
"#;
        let parsed = parse_windows_reg_proxy(sample).expect("windows proxy should be parsed");
        assert_eq!(parsed.http_proxy.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(parsed.https_proxy.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(
            parsed.no_proxy.as_deref(),
            Some("localhost,127.0.0.1,::1,*.internal")
        );
    }

    #[test]
    fn proxy_env_from_config_embeds_credentials_and_redacts_summary() {
        let config = openbitfun_core::service::config::types::ProxyConfig {
            enabled: true,
            url: "127.0.0.1:7890".to_string(),
            username: Some("alice".to_string()),
            password: Some("p@ss:1".to_string()),
        };
        let resolved = proxy_env_from_config(&config).expect("config proxy should resolve");
        assert_eq!(
            resolved.http_proxy.as_deref(),
            Some("http://alice:p%40ss%3A1@127.0.0.1:7890")
        );
        assert_eq!(
            resolved.https_proxy.as_deref(),
            Some("http://alice:p%40ss%3A1@127.0.0.1:7890")
        );
        assert!(!resolved.redacted_summary().contains("p%40ss"));
        assert!(resolved.redacted_summary().contains("***@127.0.0.1:7890"));
    }

    #[test]
    fn fallback_proxy_env_respects_explicit_client_and_process_overrides() {
        let fallback = ResolvedProxyEnv {
            http_proxy: Some("http://127.0.0.1:10081".to_string()),
            https_proxy: Some("http://127.0.0.1:10081".to_string()),
            all_proxy: None,
            no_proxy: Some("localhost,127.0.0.1,::1".to_string()),
        };

        // Explicit empty override in client config disables fallback injection.
        let disabled = HashMap::from([("HTTPS_PROXY".to_string(), String::new())]);
        assert!(fallback_proxy_env_pairs_with(Some(&disabled), &fallback, |_| None).is_empty());

        // Process env proxy disables fallback injection.
        assert!(fallback_proxy_env_pairs_with(None, &fallback, |key| {
            (key == "https_proxy").then(|| "http://127.0.0.1:9999".to_string())
        })
        .is_empty());

        // Otherwise injects both upper and lower case keys plus NO_PROXY.
        let injected = fallback_proxy_env_pairs_with(None, &fallback, |_| None);
        assert!(injected.contains(&("HTTP_PROXY", "http://127.0.0.1:10081".to_string())));
        assert!(injected.contains(&("https_proxy", "http://127.0.0.1:10081".to_string())));
        assert!(injected.contains(&("NO_PROXY", "localhost,127.0.0.1,::1".to_string())));
    }

    fn write_command_stub(directory: &Path, command: &str, body: &str) -> PathBuf {
        #[cfg(windows)]
        let path = directory.join(format!("{command}.cmd"));
        #[cfg(not(windows))]
        let path = directory.join(command);

        std::fs::write(&path, body).expect("command stub should be written");

        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&path)
                .expect("command stub metadata should be readable")
                .permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&path, permissions)
                .expect("command stub should be executable");
        }

        path
    }

    fn npm_probe_marker_script(marker_path: &Path) -> String {
        #[cfg(windows)]
        {
            format!(
                "@echo off\r\necho called > \"{}\"\r\nexit /b 42\r\n",
                marker_path.display()
            )
        }
        #[cfg(not(windows))]
        {
            format!(
                "#!/bin/sh\necho called > '{}'\nexit 42\n",
                marker_path.display()
            )
        }
    }
}
