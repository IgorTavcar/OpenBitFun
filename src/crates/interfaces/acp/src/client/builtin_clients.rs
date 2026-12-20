use std::collections::HashMap;

use super::config::{AcpClientConfig, AcpClientConfigFile, AcpClientPermissionMode};

const CLAUDE_ACP_PACKAGE: &str = "@agentclientprotocol/claude-agent-acp";
const CLAUDE_ACP_ARGS: &[&str] = &["--yes", "@agentclientprotocol/claude-agent-acp@latest"];
const LEGACY_CLAUDE_ACP_ARGS: &[&str] = &["--yes", "@zed-industries/claude-code-acp@latest"];
const CODEX_ACP_PACKAGE: &str = "@agentclientprotocol/codex-acp";
const CODEX_ACP_ARGS: &[&str] = &["--yes", "@agentclientprotocol/codex-acp@latest"];
const LEGACY_CODEX_ACP_ARGS: &[&str] = &["--yes", "@zed-industries/codex-acp@latest"];

const PI_ACP_PACKAGE: &str = "pi-acp@0.0.35";
const LEGACY_GEMINI_ARGS: &[&str] = &["--acp"];

pub(crate) struct BuiltinAcpClientPreset {
    pub(crate) id: &'static str,
    pub(crate) name: &'static str,
    pub(crate) command: &'static str,
    pub(crate) args: &'static [&'static str],
    pub(crate) tool_command: &'static str,
    /// npm package OpenBitFun can install on the user's behalf. `None` means the
    /// agent is user-managed (OpenBitFun only provides the integration, the user
    /// installs the CLI themselves) — the UI then shows no one-click installer.
    pub(crate) install_package: Option<&'static str>,
    pub(crate) adapter_package: Option<&'static str>,
    pub(crate) adapter_bin: Option<&'static str>,
    /// A profile directory OpenBitFun ships and copies into the agent's own home
    /// before launching it. `None` — every preset but dsh — means the CLI is
    /// self-contained and the command runs as-is.
    pub(crate) bundled_profile: Option<&'static str>,
}

/// The profile directory OpenBitFun materializes for DeepSeek Harness. See
/// `dsh_profile.rs`: the bridge ships with OpenBitFun, the harness does not.
pub(crate) const DSH_BUNDLED_PROFILE: &str = "openbitfun-acp";

const BUILTIN_ACP_CLIENT_PRESETS: &[BuiltinAcpClientPreset] = &[
    BuiltinAcpClientPreset {
        id: "opencode",
        name: "OpenCode",
        command: "opencode",
        args: &["acp"],
        tool_command: "opencode",
        install_package: Some("opencode-ai"),
        adapter_package: None,
        adapter_bin: None,
        bundled_profile: None,
    },
    // DeepSeek Harness (dsh) — the harness has no ACP entry point of its own,
    // so OpenBitFun ships one as a dsh PROFILE (packages/dsh-acp) and launches it
    // through the user's own installation. The model and the API key stay in
    // dsh, where the user configured them; OpenBitFun stores neither. Installable
    // from npm like codex, hence install_package; native ACP, hence no adapter.
    BuiltinAcpClientPreset {
        id: "dsh",
        name: "DeepSeek Harness",
        command: "dsh",
        args: &["--profile", DSH_BUNDLED_PROFILE],
        tool_command: "dsh",
        install_package: Some("@deepseek-ai/dsh"),
        adapter_package: None,
        adapter_bin: None,
        bundled_profile: Some(DSH_BUNDLED_PROFILE),
    },
    BuiltinAcpClientPreset {
        id: "pi",
        name: "Pi",
        command: "npx",
        args: &["--yes", PI_ACP_PACKAGE],
        tool_command: "pi",
        install_package: Some("@earendil-works/pi-coding-agent"),
        adapter_package: Some(PI_ACP_PACKAGE),
        adapter_bin: Some("pi-acp"),
        bundled_profile: None,
    },
    BuiltinAcpClientPreset {
        id: "claude-code",
        name: "Claude Code",
        command: "npx",
        args: CLAUDE_ACP_ARGS,
        tool_command: "claude",
        install_package: Some("@anthropic-ai/claude-code"),
        adapter_package: Some(CLAUDE_ACP_PACKAGE),
        adapter_bin: Some("claude-agent-acp"),
        bundled_profile: None,
    },
    BuiltinAcpClientPreset {
        id: "antigravity",
        name: "Antigravity CLI",
        command: "agy",
        args: &["acp"],
        tool_command: "agy",
        install_package: None,
        adapter_package: None,
        adapter_bin: None,
        bundled_profile: None,
    },
    BuiltinAcpClientPreset {
        id: "codex",
        name: "Codex",
        command: "npx",
        args: CODEX_ACP_ARGS,
        tool_command: "codex",
        install_package: Some("@openai/codex"),
        adapter_package: Some(CODEX_ACP_PACKAGE),
        adapter_bin: Some("codex-acp"),
        bundled_profile: None,
    },
];

// Older SSH sessions could select this preset without storing a local entry.
const LEGACY_OMP_PRESET: BuiltinAcpClientPreset = BuiltinAcpClientPreset {
    id: "omp",
    name: "Oh My Pi",
    command: "omp",
    args: &["acp"],
    tool_command: "omp",
    install_package: None,
    adapter_package: None,
    adapter_bin: None,
    bundled_profile: None,
};

// Older remote sessions could select Gemini CLI without storing a local entry.
const LEGACY_GEMINI_PRESET: BuiltinAcpClientPreset = BuiltinAcpClientPreset {
    id: "gemini",
    name: "Gemini CLI",
    command: "gemini",
    args: LEGACY_GEMINI_ARGS,
    tool_command: "gemini",
    install_package: Some("@google/gemini-cli"),
    adapter_package: None,
    adapter_bin: None,
    bundled_profile: None,
};

pub(crate) fn builtin_client_ids() -> impl Iterator<Item = &'static str> {
    BUILTIN_ACP_CLIENT_PRESETS.iter().map(|preset| preset.id)
}

pub(crate) fn builtin_acp_client_preset(
    client_id: &str,
) -> Option<&'static BuiltinAcpClientPreset> {
    BUILTIN_ACP_CLIENT_PRESETS
        .iter()
        .find(|preset| preset.id == client_id)
}

pub(crate) fn default_config_for_builtin_client(client_id: &str) -> Option<AcpClientConfig> {
    builtin_acp_client_preset(client_id).map(config_from_preset)
}

pub(crate) fn default_config_for_remote_client(client_id: &str) -> Option<AcpClientConfig> {
    if client_id == LEGACY_OMP_PRESET.id {
        return Some(config_from_preset(&LEGACY_OMP_PRESET));
    }
    if client_id == LEGACY_GEMINI_PRESET.id {
        return Some(config_from_preset(&LEGACY_GEMINI_PRESET));
    }
    default_config_for_builtin_client(client_id)
}

fn config_from_preset(preset: &BuiltinAcpClientPreset) -> AcpClientConfig {
    AcpClientConfig {
        name: Some(preset.name.to_owned()),
        command: preset.command.to_string(),
        args: preset
            .args
            .iter()
            .map(|value| (*value).to_string())
            .collect(),
        env: HashMap::new(),
        enabled: true,
        readonly: false,
        subagent: Default::default(),
        permission_mode: AcpClientPermissionMode::Ask,
    }
}

pub(crate) fn migrate_legacy_builtin_client_configs(config_file: &mut AcpClientConfigFile) {
    for (client_id, legacy_args, current_args) in [
        ("claude-code", LEGACY_CLAUDE_ACP_ARGS, CLAUDE_ACP_ARGS),
        ("codex", LEGACY_CODEX_ACP_ARGS, CODEX_ACP_ARGS),
    ] {
        let Some(config) = config_file.acp_clients.get_mut(client_id) else {
            continue;
        };
        let uses_legacy_preset = config.command == "npx"
            && config
                .args
                .iter()
                .map(String::as_str)
                .eq(legacy_args.iter().copied());
        if uses_legacy_preset {
            config.args = current_args
                .iter()
                .map(|value| (*value).to_string())
                .collect();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_default_config_for_builtin_client() {
        let config = default_config_for_builtin_client("claude-code").expect("builtin config");
        assert!(config.enabled);
        assert_eq!(config.command, "npx");
        assert_eq!(
            config.args,
            vec!["--yes", "@agentclientprotocol/claude-agent-acp@latest"]
        );
    }

    #[test]
    fn pi_preset_launches_the_original_cli_through_acp() {
        let preset = builtin_acp_client_preset("pi").expect("Pi preset");
        assert_eq!(preset.tool_command, "pi");
        assert_eq!(
            preset.install_package,
            Some("@earendil-works/pi-coding-agent")
        );
        assert_eq!(preset.adapter_package, Some(PI_ACP_PACKAGE));
        assert_eq!(preset.adapter_bin, Some("pi-acp"));

        let config = default_config_for_builtin_client("pi").expect("Pi config");
        assert_eq!(config.name.as_deref(), Some("Pi"));
        assert_eq!(config.command, "npx");
        assert_eq!(config.args, vec!["--yes", PI_ACP_PACKAGE]);
        assert!(config.enabled);
        assert!(!builtin_client_ids().any(|id| id == "omp"));
        assert!(default_config_for_builtin_client("omp").is_none());
    }

    #[test]
    fn antigravity_preset_uses_the_native_acp_command() {
        let preset = builtin_acp_client_preset("antigravity").expect("Antigravity preset");
        assert_eq!(preset.name, "Antigravity CLI");
        assert_eq!(preset.command, "agy");
        assert_eq!(preset.args, &["acp"]);
        assert_eq!(preset.tool_command, "agy");
        assert!(preset.install_package.is_none());
        assert!(preset.adapter_package.is_none());
        assert!(!builtin_client_ids().any(|id| id == "gemini"));
        assert!(default_config_for_builtin_client("gemini").is_none());
    }

    #[test]
    fn dsh_preset_launches_the_openbitfun_profile() {
        let preset = builtin_acp_client_preset("dsh").expect("dsh preset registered");
        assert_eq!(preset.command, "dsh");
        assert_eq!(preset.tool_command, "dsh");
        // The launch IS the profile: OpenBitFun ships the bridge, dsh runs it.
        assert_eq!(preset.args, &["--profile", DSH_BUNDLED_PROFILE]);
        assert_eq!(preset.bundled_profile, Some(DSH_BUNDLED_PROFILE));
        // Native ACP — the bridge is the profile, not a separate adapter.
        assert!(preset.adapter_package.is_none());
        assert!(preset.adapter_bin.is_none());
        // The harness itself is a plain npm global, so the installer applies.
        assert_eq!(preset.install_package, Some("@deepseek-ai/dsh"));

        // Every other preset is self-contained: nothing to materialize.
        for preset in BUILTIN_ACP_CLIENT_PRESETS.iter().filter(|p| p.id != "dsh") {
            assert!(
                preset.bundled_profile.is_none(),
                "{} needs no profile",
                preset.id
            );
        }
    }

    #[test]
    fn migrates_only_exact_legacy_builtin_commands() {
        let mut config_file = AcpClientConfigFile {
            acp_clients: HashMap::from([
                (
                    "claude-code".to_string(),
                    AcpClientConfig {
                        name: Some("Claude Code".to_string()),
                        command: "npx".to_string(),
                        args: LEGACY_CLAUDE_ACP_ARGS
                            .iter()
                            .map(|value| (*value).to_string())
                            .collect(),
                        env: HashMap::new(),
                        enabled: true,
                        readonly: false,
                        subagent: Default::default(),
                        permission_mode: AcpClientPermissionMode::Ask,
                    },
                ),
                (
                    "codex".to_string(),
                    AcpClientConfig {
                        name: Some("Codex".to_string()),
                        command: "npx".to_string(),
                        args: LEGACY_CODEX_ACP_ARGS
                            .iter()
                            .map(|value| (*value).to_string())
                            .collect(),
                        env: HashMap::new(),
                        enabled: true,
                        readonly: false,
                        subagent: Default::default(),
                        permission_mode: AcpClientPermissionMode::Ask,
                    },
                ),
                (
                    "custom-codex".to_string(),
                    AcpClientConfig {
                        name: Some("Pinned Codex".to_string()),
                        command: "npx".to_string(),
                        args: vec![
                            "--yes".to_string(),
                            "@zed-industries/codex-acp@0.16.0".to_string(),
                        ],
                        env: HashMap::new(),
                        enabled: true,
                        readonly: false,
                        subagent: Default::default(),
                        permission_mode: AcpClientPermissionMode::Ask,
                    },
                ),
            ]),
        };

        migrate_legacy_builtin_client_configs(&mut config_file);

        assert_eq!(
            config_file.acp_clients["claude-code"].args,
            vec!["--yes", "@agentclientprotocol/claude-agent-acp@latest"]
        );
        assert_eq!(
            config_file.acp_clients["codex"].args,
            vec!["--yes", "@agentclientprotocol/codex-acp@latest"]
        );
        assert_eq!(
            config_file.acp_clients["custom-codex"].args,
            vec!["--yes", "@zed-industries/codex-acp@0.16.0"]
        );
    }
}
