use std::{env, fs, path::PathBuf, process::ExitCode};

#[cfg(target_os = "linux")]
use nsh_platform_linux as host;
#[cfg(target_os = "macos")]
use nsh_platform_macos as host;
#[cfg(windows)]
use nsh_platform_windows as host;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppIdentity {
    id: String,
    name: String,
    #[cfg(target_os = "macos")]
    icon: Option<PathBuf>,
    data_dir: Option<String>,
    log_dir: Option<String>,
}

pub(super) fn run(url: String) -> ExitCode {
    let port = url
        .strip_prefix("ws://127.0.0.1:")
        .and_then(|address| address.strip_suffix("/ws"))
        .and_then(|port| port.parse::<u16>().ok());
    if port.unwrap_or(0) == 0 {
        eprintln!("openbitfun-nsh: expected a loopback NSH development server URL");
        return ExitCode::FAILURE;
    }

    let options = match app_options() {
        Ok(options) => options,
        Err(error) => {
            eprintln!("openbitfun-nsh: {error}");
            return ExitCode::FAILURE;
        }
    };
    let status = host::run_app(host::AppSource::DevServer(url), options);
    #[cfg(target_os = "linux")]
    let status = ExitCode::from(status.get());
    status
}

fn app_options() -> Result<host::AppOptions, String> {
    // Use the same identity and storage location as desktop:preview:debug.
    let dir = env::var_os("NSH_APP_DIR")
        .map(PathBuf::from)
        .ok_or("NSH_APP_DIR is required for desktop UI development")?;
    let manifest = dir.join("app.json");
    let contents =
        fs::read(&manifest).map_err(|error| format!("Reading {}: {error}", manifest.display()))?;
    let identity: AppIdentity = serde_json::from_slice(&contents)
        .map_err(|error| format!("Parsing {}: {error}", manifest.display()))?;
    let data_dir = identity
        .data_dir
        .as_deref()
        .and_then(nsh_engine::resolve_data_dir);
    let log_dir = identity
        .log_dir
        .as_deref()
        .and_then(nsh_engine::resolve_data_dir);

    let mut logging = nsh_engine::logging::LogOptions::default();
    logging.development = true;
    logging.directory =
        nsh_engine::logging::log_directory(&identity.id, data_dir.as_deref(), log_dir.as_deref());
    logging.output = Some(Box::new(|record| {
        eprintln!("{} {}: {}", record.level(), record.target(), record.args());
    }));
    nsh_engine::logging::install(logging);

    #[cfg(windows)]
    let icon = dir.join("icon.ico");
    Ok(host::AppOptions {
        app_id: identity.id,
        title: identity.name,
        data_dir,
        #[cfg(target_os = "macos")]
        icon: identity.icon,
        #[cfg(windows)]
        icon: icon.is_file().then_some(icon),
        limits: host::Limits::standalone(),
        ..Default::default()
    })
}
