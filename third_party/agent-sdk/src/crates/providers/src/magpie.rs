//! Magpie identity and catalog protocol. Runs on the inference host; never infers.
use crate::types::magpie::{MagpieModel, MagpieProbeRequest, MagpieProbeResult, MagpieProbeStatus};
use crate::{
    client::http::{create_router_http_client_with_connection_mode, is_loopback_url},
    ProxyConfig,
};
use reqwest::{Client, Response, Url};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const BODY_LIMIT: usize = 2 * 1024 * 1024;
const DISCOVERY_TTL: Duration = Duration::from_secs(60);
const RETRY_TTL: Duration = Duration::from_secs(10);
const UNRECOGNIZED_TTL: Duration = Duration::from_secs(5 * 60);
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(2);

struct CachedCatalog {
    expires: Instant,
    models: Option<Arc<[MagpieModel]>>,
}

type CatalogEntry = Arc<tokio::sync::Mutex<Option<CachedCatalog>>>;
static CATALOGS: LazyLock<Mutex<HashMap<[u8; 32], CatalogEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn gateway_root(address: &str) -> Option<Url> {
    let mut url = Url::parse(address.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.path().trim_end_matches('/');
    let path = [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
        "/v1/models",
    ]
    .iter()
    .find_map(|suffix| path.strip_suffix(suffix))
    .unwrap_or(path);
    let root = path.strip_suffix("/v1").unwrap_or(path).to_string();
    url.set_path(&format!("{root}/"));
    Some(url)
}

/// Read catalog facts on the inference host, using only its configured endpoint.
/// Keep the short automatic probe separate from the full explicit discovery timeout.
pub async fn reasoning_catalog(
    base_url: &str,
    request_url: Option<&str>,
    api_key: &str,
    proxy: &ProxyConfig,
) -> Option<Arc<[MagpieModel]>> {
    let root = gateway_root(base_url)?;
    if request_url.is_some_and(|url| gateway_root(url).as_ref() != Some(&root)) {
        return None;
    }
    let cache_key =
        Sha256::digest(serde_json::to_vec(&(root.as_str(), api_key, proxy)).ok()?).into();
    let entry = {
        let mut catalogs = CATALOGS.lock().unwrap_or_else(|error| error.into_inner());
        if catalogs.len() >= 128 && !catalogs.contains_key(&cache_key) {
            catalogs.retain(|_, entry| {
                entry.try_lock().map_or(true, |cached| {
                    cached
                        .as_ref()
                        .is_none_or(|item| item.expires > Instant::now())
                })
            });
        }
        if catalogs.len() >= 128 && !catalogs.contains_key(&cache_key) {
            Arc::new(tokio::sync::Mutex::new(None))
        } else {
            catalogs.entry(cache_key).or_default().clone()
        }
    };
    let mut cached = entry.lock().await;
    if let Some(current) = cached.as_ref().filter(|item| item.expires > Instant::now()) {
        return current.models.clone();
    }
    let request = MagpieProbeRequest {
        base_url: root.into(),
        api_key: api_key.to_owned(),
    };
    let result = tokio::time::timeout(DISCOVERY_TIMEOUT, probe(request, Some(proxy.clone()))).await;
    let (models, ttl) = match result {
        Ok(result)
            if matches!(
                result.status,
                MagpieProbeStatus::Ready | MagpieProbeStatus::Empty
            ) =>
        {
            (Some(Arc::from(result.models)), DISCOVERY_TTL)
        }
        Ok(result) if result.status == MagpieProbeStatus::Unrecognized => (None, UNRECOGNIZED_TTL),
        Ok(result) if result.status == MagpieProbeStatus::AccessDenied => (None, RETRY_TTL),
        _ => (
            cached.as_ref().and_then(|item| item.models.clone()),
            RETRY_TTL,
        ),
    };
    *cached = Some(CachedCatalog {
        expires: Instant::now() + ttl,
        models: models.clone(),
    });
    models
}

async fn json_body<T: serde::de::DeserializeOwned>(mut response: Response) -> Option<T> {
    if response
        .content_length()
        .is_some_and(|size| size > BODY_LIMIT as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > BODY_LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).ok()
}

/// Read-only discovery with bounded requests, no redirects and no error-body echo.
pub async fn probe(request: MagpieProbeRequest, proxy: Option<ProxyConfig>) -> MagpieProbeResult {
    let Some(root) = gateway_root(&request.base_url) else {
        return MagpieProbeResult {
            status: MagpieProbeStatus::InvalidAddress,
            base_url: String::new(),
            version: None,
            models: vec![],
        };
    };
    let mut result = MagpieProbeResult {
        status: MagpieProbeStatus::Unreachable,
        base_url: root.join("v1").expect("valid relative URL").to_string(),
        version: None,
        models: vec![],
    };
    let Ok(client) = create_router_http_client_with_connection_mode(
        Duration::from_secs(8),
        proxy,
        false,
        is_loopback_url(root.as_str()),
    ) else {
        return result;
    };
    let key = if request.api_key.trim().is_empty() {
        "magpie-openbitfun"
    } else {
        request.api_key.trim()
    };
    if key.contains(['\r', '\n']) {
        result.status = MagpieProbeStatus::AccessDenied;
        return result;
    }
    match tokio::time::timeout(
        Duration::from_secs(12),
        probe_with_client(&client, &root, key, &mut result),
    )
    .await
    {
        Ok(()) => result,
        Err(_) => {
            result.status = if result.status == MagpieProbeStatus::CatalogError {
                MagpieProbeStatus::CatalogError
            } else {
                MagpieProbeStatus::Unreachable
            };
            result
        }
    }
}

async fn probe_with_client(client: &Client, root: &Url, key: &str, result: &mut MagpieProbeResult) {
    let get = |path: &str| {
        client
            .get(root.join(path).expect("valid relative URL"))
            .header(reqwest::header::USER_AGENT, "OpenBitFun/1.0")
            .bearer_auth(key)
    };
    let Ok(response) = get("api/hello").send().await else {
        return;
    };
    if matches!(response.status().as_u16(), 401 | 403) {
        result.status = MagpieProbeStatus::AccessDenied;
        return;
    }
    result.status = MagpieProbeStatus::Unrecognized;
    if !response.status().is_success() {
        return;
    }
    #[derive(Deserialize)]
    struct Hello {
        name: String,
        #[serde(default)]
        version: Option<String>,
    }
    let Some(hello) = json_body::<Hello>(response).await else {
        return;
    };
    if hello.name != "magpie" {
        return;
    }
    result.version = hello.version.filter(|value| value.len() <= 100);
    result.status = MagpieProbeStatus::CatalogError;
    let Ok(response) = get("v1/models").send().await else {
        return;
    };
    if matches!(response.status().as_u16(), 401 | 403) {
        result.status = MagpieProbeStatus::AccessDenied;
        return;
    }
    if !response.status().is_success() {
        return;
    }
    #[derive(Deserialize)]
    struct Catalog {
        data: Vec<serde_json::Value>,
    }
    let Some(catalog) = json_body::<Catalog>(response).await else {
        return;
    };
    let Some(models) = catalog
        .data
        .into_iter()
        .map(decode_model)
        .collect::<Option<Vec<_>>>()
    else {
        return;
    };
    let mut seen = std::collections::HashSet::new();
    if models
        .iter()
        .any(|model| model.id.trim().is_empty() || model.id.len() > 1024)
    {
        return;
    }
    result.models = models
        .into_iter()
        .filter(|model| seen.insert(model.id.clone()))
        .collect();
    result.status = if result.models.is_empty() {
        MagpieProbeStatus::Empty
    } else {
        MagpieProbeStatus::Ready
    };
}

fn decode_model(mut value: serde_json::Value) -> Option<MagpieModel> {
    let fields = value.as_object_mut()?;
    let names = fields.remove("reasoning_levels");
    let levels = fields.remove("supported_reasoning_levels");
    let mut model: MagpieModel = serde_json::from_value(value).ok()?;
    model.reasoning_levels = levels
        .as_ref()
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|level| level.get("effort")?.as_str())
        .chain(
            names
                .as_ref()
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(serde_json::Value::as_str),
        )
        .map(str::to_owned)
        .collect();
    Some(model)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Json, Router};
    use serde_json::json;

    async fn server(
        hello: serde_json::Value,
        status: u16,
        catalog: serde_json::Value,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let app = Router::new()
            .route("/prefix/api/hello", get(move || async move { Json(hello) }))
            .route(
                "/prefix/v1/models",
                get(move |headers: axum::http::HeaderMap| async move {
                    assert_eq!(headers["authorization"], "Bearer magpie-openbitfun");
                    assert_eq!(headers["user-agent"], "OpenBitFun/1.0");
                    (
                        axum::http::StatusCode::from_u16(status).unwrap(),
                        Json(catalog),
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/prefix/v1/", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (address, task)
    }

    #[tokio::test]
    async fn reasoning_catalog_drives_magpie_requests_and_preserves_the_gateway_model_id() {
        use crate::models_dev::{project_reasoning_catalog_with_gateway, ModelsDevCatalog};
        use crate::providers::openai::{chat, responses};
        use crate::{types::AIConfig, AIClient};

        let model_id = "codex/gpt-6.2-astra";
        let (base_url, task) = server(
            json!({"name":"magpie"}),
            200,
            json!({"data":[
                {"id": model_id, "reasoning": true,
                 "supported_reasoning_levels": [{"effort":"max"},{"effort":"high"}],
                 "reasoning_levels": ["high","max"]},
                {"id":"off-route","reasoning":false},
            ]}),
        )
        .await;
        let proxy = ProxyConfig::default();
        let request_url = format!("{base_url}responses");
        assert!(reasoning_catalog(
            &base_url,
            Some("https://example.test/v1/responses"),
            "",
            &proxy
        )
        .await
        .is_none());
        let models = reasoning_catalog(&base_url, Some(&request_url), "", &proxy)
            .await
            .unwrap();
        assert_eq!(models[0].id, model_id);
        let catalog = ModelsDevCatalog::parse_str(
            r#"{"openai":{"models":{"gpt-6.2-astra":{"reasoning":true,"reasoning_options":{"type":"effort","values":["low","xhigh"]}}}}}"#,
        ).unwrap();
        let preset = project_reasoning_catalog_with_gateway(
            "responses",
            model_id,
            &base_url,
            32_000,
            None,
            Some(&catalog),
            None,
            Some(&models[0]),
        );
        assert_eq!(
            preset
                .presets
                .iter()
                .map(|preset| preset.id.as_str())
                .collect::<Vec<_>>(),
            ["high", "max"]
        );
        assert!(preset.manual_only_preset_ids.is_empty());
        let client = AIClient::new(
            serde_json::from_value::<AIConfig>(json!({
                "name": "Magpie", "base_url": base_url, "request_url": request_url, "api_key": "",
                "model": model_id, "format": "responses", "context_window": 128_000,
                "inline_think_in_text": true, "skip_ssl_verify": false
            }))
            .unwrap(),
        )
        .with_reasoning_preset(&preset.presets[1]);
        let response_body =
            responses::try_build_request_body(&client, None, vec![], None, None).unwrap();
        assert_eq!(response_body["model"], model_id);
        assert_eq!(response_body["reasoning"]["effort"], "max");
        let chat_body =
            chat::try_build_request_body(&client, &client.config.request_url, vec![], None, None)
                .unwrap();
        assert_eq!(chat_body["model"], model_id);
        assert_eq!(chat_body["reasoning_effort"], "max");

        let unavailable = project_reasoning_catalog_with_gateway(
            "responses",
            "off-route",
            &base_url,
            32_000,
            None,
            None,
            None,
            Some(&models[1]),
        );
        assert_eq!(
            unavailable.status,
            obf_agent_core::types::ReasoningCapabilityStatus::Unsupported
        );
        assert!(unavailable.presets.is_empty());
        task.abort();
        let cached = reasoning_catalog(&base_url, Some(&request_url), "", &proxy)
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&cached, &models));
    }

    #[tokio::test]
    async fn identity_catalog_and_failures_are_distinct() {
        for (name, status, body, expected) in [
            ("magpie", 200, json!({"data": []}), MagpieProbeStatus::Empty),
            (
                "other",
                200,
                json!({"data": []}),
                MagpieProbeStatus::Unrecognized,
            ),
            (
                "magpie",
                403,
                json!({"error": "secret"}),
                MagpieProbeStatus::AccessDenied,
            ),
            (
                "magpie",
                200,
                json!({"unexpected": []}),
                MagpieProbeStatus::CatalogError,
            ),
            (
                "magpie",
                200,
                json!({"data":[{"id":"group/work","context_window":12345},{"id":"group/work"}]}),
                MagpieProbeStatus::Ready,
            ),
        ] {
            let (base_url, task) =
                server(json!({"name":name,"version":"test"}), status, body).await;
            let result = probe(
                MagpieProbeRequest {
                    base_url,
                    api_key: String::new(),
                },
                None,
            )
            .await;
            task.abort();
            assert_eq!(result.status, expected);
            assert!(result.base_url.ends_with("/prefix/v1"));
            if expected == MagpieProbeStatus::Ready {
                assert_eq!(result.models.len(), 1);
                assert_eq!(result.models[0].context_window, Some(12345));
            }
            assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
        }
    }

    #[test]
    fn validates_addresses_without_losing_proxy_prefixes() {
        for address in [
            "file:///tmp/key",
            "http://key@localhost",
            "https://host/?key=secret",
            "http://host/#key",
        ] {
            assert!(gateway_root(address).is_none());
        }
        assert_eq!(
            gateway_root("https://host/proxy/v1/").unwrap().as_str(),
            "https://host/proxy/"
        );
    }

    #[tokio::test]
    async fn loopback_gateway_bypasses_configured_proxy() {
        let (base_url, gateway) = server(
            json!({"name":"magpie","version":"test"}),
            200,
            json!({"data":[]}),
        )
        .await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_url = format!("http://{}", listener.local_addr().unwrap());
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let proxy_hits = hits.clone();
        let proxy = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().fallback(move || {
                    proxy_hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    async { axum::http::StatusCode::BAD_GATEWAY }
                }),
            )
            .await
            .unwrap();
        });
        let result = probe(
            MagpieProbeRequest {
                base_url,
                api_key: String::new(),
            },
            Some(ProxyConfig {
                enabled: true,
                url: proxy_url,
                ..Default::default()
            }),
        )
        .await;
        gateway.abort();
        proxy.abort();
        assert_eq!(result.status, MagpieProbeStatus::Empty);
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn remote_gateway_keeps_configured_proxy() {
        let (proxy_url, proxy) = server(
            json!({"name":"magpie","version":"proxy"}),
            200,
            json!({"data":[{"id":"fixture-model"}]}),
        )
        .await;
        let result = probe(
            MagpieProbeRequest {
                base_url: "http://remote-magpie.invalid/prefix/v1".into(),
                api_key: String::new(),
            },
            Some(ProxyConfig {
                enabled: true,
                url: proxy_url.replace("/prefix/v1/", ""),
                ..Default::default()
            }),
        )
        .await;
        proxy.abort();
        assert_eq!(result.status, MagpieProbeStatus::Ready);
        assert_eq!(result.models[0].id, "fixture-model");
    }
    #[tokio::test]
    async fn denies_redirects_and_reports_offline_hosts() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/api/hello",
            get(|| async {
                axum::response::Redirect::temporary("http://127.0.0.1:1/should-not-receive-key")
            }),
        );
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let result = probe(
            MagpieProbeRequest {
                base_url: address.clone(),
                api_key: "fixture-key".into(),
            },
            None,
        )
        .await;
        assert_eq!(result.status, MagpieProbeStatus::Unrecognized);
        task.abort();
        let _ = task.await;
        let result = probe(
            MagpieProbeRequest {
                base_url: address,
                api_key: String::new(),
            },
            None,
        )
        .await;
        assert_eq!(result.status, MagpieProbeStatus::Unreachable);
    }

    #[tokio::test]
    #[ignore = "Reads the local Magpie gateway without inference or disk credentials"]
    async fn live_local_gateway_catalog() {
        let result = probe(
            MagpieProbeRequest {
                base_url: "http://127.0.0.1:3425/v1".into(),
                api_key: String::new(),
            },
            std::env::var("OPENBITFUN_LIVE_MAGPIE_PROXY")
                .ok()
                .map(|url| ProxyConfig {
                    enabled: true,
                    url,
                    ..Default::default()
                }),
        )
        .await;
        println!(
            "Magpie status: {:?}; version: {:?}; model count: {}",
            result.status,
            result.version,
            result.models.len()
        );
        assert!(matches!(
            result.status,
            MagpieProbeStatus::Ready | MagpieProbeStatus::Empty
        ));
    }
}
