//! Integration service owner crate.
//!
//! Heavy external integrations live here behind feature groups so local checks
//! can opt into only the integration family they need.

#[cfg(any(
    feature = "account-identity",
    feature = "browser-control",
    feature = "mcp",
    feature = "miniapp-market",
    feature = "miniapp-runtime",
    feature = "models-dev",
    feature = "remote-connect",
    feature = "review-platform",
    feature = "skillhub",
    feature = "web-tools",
))]
pub(crate) fn reqwest_client_builder() -> reqwest::ClientBuilder {
    openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
    reqwest::Client::builder()
}

#[cfg(any(
    feature = "account-identity",
    feature = "browser-control",
    feature = "mcp",
    feature = "miniapp-market",
    feature = "miniapp-runtime",
    feature = "models-dev",
    feature = "remote-connect",
    feature = "review-platform",
    feature = "skillhub",
    feature = "web-tools",
))]
pub(crate) fn build_reqwest_client(
    configure: impl Fn(reqwest::ClientBuilder) -> reqwest::ClientBuilder,
) -> Result<reqwest::Client, reqwest::Error> {
    match configure(reqwest_client_builder()).build() {
        Ok(client) => Ok(client),
        Err(primary_err)
            if primary_err.is_builder()
                && openbitfun_services_core::tls_provider::is_platform_verifier_init_error(
                    &primary_err,
                ) =>
        {
            static LOG_ONCE: std::sync::Once = std::sync::Once::new();
            LOG_ONCE.call_once(|| {
                log::warn!(
                    "System CA certificates unavailable ({primary_err}); falling back to bundled webpki roots for integration HTTP clients"
                );
            });
            configure(reqwest_client_builder())
                .tls_backend_preconfigured(
                    openbitfun_services_core::tls_provider::bundled_tls_client_config(&[
                        b"h2",
                        b"http/1.1",
                    ]),
                )
                .build()
        }
        Err(err) => Err(err),
    }
}

#[cfg(any(
    feature = "browser-control",
    feature = "mcp",
    feature = "remote-connect",
))]
pub(crate) fn reqwest_client() -> reqwest::Client {
    openbitfun_services_core::tls_provider::ensure_ring_crypto_provider();
    build_reqwest_client(|builder| builder)
        .expect("HTTP client initialization with bundled TLS roots failed")
}

#[cfg(feature = "browser-control")]
pub mod browser_control;

#[cfg(feature = "deep-research")]
pub mod deep_research;

#[cfg(feature = "file-watch")]
pub mod file_watch;

#[cfg(feature = "function-agents")]
pub mod function_agents;

#[cfg(feature = "git")]
pub mod git;

#[cfg(feature = "hook-import")]
pub mod hook_import;

#[cfg(feature = "mcp")]
pub mod mcp;

#[cfg(feature = "models-dev")]
pub mod models_dev;

#[cfg(any(feature = "miniapp-runtime", feature = "miniapp-storage"))]
pub mod miniapp;

#[cfg(feature = "miniapp-market")]
pub mod miniapp_market;

#[cfg(feature = "miniapp-market")]
pub mod market_image;

#[cfg(feature = "plugin-source")]
pub mod plugin_source;

#[cfg(any(feature = "git", feature = "review-platform"))]
mod repository_trust;

#[cfg(feature = "remote-connect")]
pub mod remote_connect;

#[cfg(feature = "remote-persistence")]
pub mod remote_persistence;

#[cfg(all(test, feature = "remote-connect"))]
mod feature_contract_tests {
    #[test]
    fn remote_connect_feature_exposes_its_public_module() {
        let _ = super::remote_connect::RemoteConnectSubmissionSource::Relay;
    }

    #[tokio::test]
    async fn reqwest_clients_fall_back_to_bundled_roots_when_system_ca_certs_are_missing() {
        use std::time::Duration;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        const CHILD_ENV: &str = "OPENBITFUN_TLS_FALLBACK_INTEGRATIONS_CHILD";
        const URL_ENV: &str = "OPENBITFUN_TLS_FALLBACK_INTEGRATIONS_URL";
        const TEST_NAME: &str =
            "feature_contract_tests::reqwest_clients_fall_back_to_bundled_roots_when_system_ca_certs_are_missing";

        if std::env::var(CHILD_ENV).as_deref() == Ok("1") {
            let url = std::env::var(URL_ENV).expect("missing fixture url");
            #[cfg(target_os = "linux")]
            {
                let raw_err = super::reqwest_client_builder()
                    .build()
                    .expect_err("raw platform verifier should fail when CA certs are absent");
                assert!(
                    openbitfun_services_core::tls_provider::is_platform_verifier_init_error(
                        &raw_err
                    ),
                    "expected platform verifier init error, got: {raw_err:?}"
                );
            }

            let default_client = super::reqwest_client();
            let body = default_client
                .get(&url)
                .send()
                .await
                .expect("default client should complete plain HTTP request")
                .text()
                .await
                .expect("default client should read response body");
            assert_eq!(body, "ok");

            let built_client = super::build_reqwest_client(|builder| {
                builder.no_proxy().timeout(Duration::from_secs(5))
            })
            .expect("build_reqwest_client should succeed with bundled webpki roots");
            let body = built_client
                .get(&url)
                .send()
                .await
                .expect("built client should complete plain HTTP request")
                .text()
                .await
                .expect("built client should read response body");
            assert_eq!(body, "ok");

            let _account_client = super::remote_connect::account::AccountClient::new();
            return;
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test listener");
        let addr = listener.local_addr().expect("listener local addr");
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
            }
        });

        let missing_dir = tempfile::tempdir().expect("tempdir for missing CA paths");
        let missing_file = missing_dir.path().join("missing-ca-certificates.crt");
        let missing_certs_dir = missing_dir.path().join("missing-certs");

        let mut child = openbitfun_services_core::process_manager::create_tokio_command(
            std::env::current_exe().expect("current test executable"),
        );
        child
            .args(["--exact", TEST_NAME, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env(URL_ENV, format!("http://{addr}/health"))
            .env("SSL_CERT_FILE", &missing_file)
            .env("SSL_CERT_DIR", &missing_certs_dir)
            .env_remove("HTTP_PROXY")
            .env_remove("http_proxy")
            .env_remove("HTTPS_PROXY")
            .env_remove("https_proxy")
            .env_remove("ALL_PROXY")
            .env_remove("all_proxy")
            .kill_on_drop(true);

        let output = tokio::time::timeout(Duration::from_secs(20), child.output())
            .await
            .expect("isolated TLS fallback test timed out")
            .expect("spawn isolated TLS fallback test");
        server.abort();
        assert!(
            output.status.success(),
            "isolated TLS fallback test failed:\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[cfg(feature = "remote-ssh")]
pub mod remote_ssh;

#[cfg(feature = "review-platform")]
pub mod review_platform;

#[cfg(feature = "review-platform")]
pub(crate) mod review_platform_http;

#[cfg(feature = "script-tool-runtime")]
pub mod script_tool;

#[cfg(feature = "ptc-runtime")]
pub mod ptc_runtime;
#[cfg(feature = "ptc-runtime")]
pub mod python_ptc_runtime;
#[cfg(feature = "speech")]
pub mod speech;

#[cfg(feature = "workspace-search")]
pub mod workspace_search;

#[cfg(feature = "web-tools")]
pub mod web_tools;

#[cfg(all(windows, feature = "git"))]
#[link(name = "advapi32")]
unsafe extern "system" {}

#[cfg(feature = "account-identity")]
pub mod account_identity;

#[cfg(feature = "skillhub")]
pub mod skillhub;
