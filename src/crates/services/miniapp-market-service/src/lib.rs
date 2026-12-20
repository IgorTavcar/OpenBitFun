//! OpenBitFun MiniApp marketplace service.

mod artifacts;
mod auth;
mod auth_admission;
pub mod config;
mod db;
mod email_auth;
mod error;
mod package;
mod request_id;
mod retention;
mod routes;
mod web_page;

use artifacts::ArtifactStore;
use auth::AuthService;
use auth_admission::AuthorizationLimiter;
use axum::extract::Request;
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::get;
use axum::{Extension, Router};
use config::{MarketConfig, ServiceProfile};
use db::Database;
use routes::{
    api_router, auth_api_router, market_api_router, MarketState, DEFAULT_VALIDATION_CONCURRENCY,
};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tower_http::services::{ServeDir, ServeFile};
use web_page::{nsh_page, WebShell};

pub use error::{MarketError, MarketResult};
pub use package::{
    validate_market_package, validate_min_openbitfun_version, validate_screenshot,
    ValidatedMarketPackage, ValidatedScreenshot,
};

pub async fn build_market_router(config: MarketConfig) -> anyhow::Result<Router> {
    let db = Database::open(&config.database_path).await?;
    let artifacts = if config.profile == ServiceProfile::Auth {
        None
    } else {
        let store = ArtifactStore::open(config.artifact_dir.clone()).await?;
        let cleanup = retention::cleanup_expired_submission_artifacts(&db, &store).await?;
        if cleanup.submissions_scrubbed > 0
            || cleanup.packages_removed > 0
            || cleanup.screenshots_removed > 0
        {
            tracing::info!(
                submissions_scrubbed = cleanup.submissions_scrubbed,
                packages_removed = cleanup.packages_removed,
                screenshots_removed = cleanup.screenshots_removed,
                "MiniApp market startup retention cleanup completed"
            );
        }
        retention::spawn_cleanup_loop(db.clone(), store.clone());
        Some(store)
    };
    let auth_cleanup_db = db.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(300));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            if let Err(error) = auth_cleanup_db.cleanup_expired_auth().await {
                tracing::error!(%error, "Global identity authorization cleanup failed");
            }
        }
    });
    let auth = AuthService::new(config.clone(), db.clone())
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    let state = Arc::new(MarketState {
        config: config.clone(),
        db,
        artifacts,
        auth,
        validation_slots: Arc::new(Semaphore::new(DEFAULT_VALIDATION_CONCURRENCY)),
    });

    let web_shell = WebShell(config.web_dir.join("index.html"));
    let market_pages = || {
        let mut app = Router::new()
            .route("/", get(|| async { Redirect::permanent("/miniapp/") }))
            .route(
                "/miniapp",
                get(|| async { Redirect::permanent("/miniapp/") }),
            )
            .route("/miniapp/", get(nsh_page))
            .route("/miniapp/apps/{slug}", get(nsh_page))
            .route("/miniapp/apps/{slug}/", get(nsh_page))
            .route("/miniapp/auth/{*rest}", get(nsh_page));
        for page in ["submit", "submissions", "admin"] {
            app = app
                .route(&format!("/miniapp/{page}"), get(nsh_page))
                .route(&format!("/miniapp/{page}/"), get(nsh_page));
        }
        app
    };
    let mut router = match config.profile {
        ServiceProfile::Auth => {
            let limiter = AuthorizationLimiter::new();
            Router::new()
                .route("/", get(nsh_page))
                .route("/sign-in", get(nsh_page))
                .route("/complete", get(nsh_page))
                .route("/miniapp/auth/{*rest}", get(nsh_page))
                .nest("/api/v1", auth_api_router(state.clone(), limiter.clone()))
                .nest("/miniapp/api/v1", auth_api_router(state, limiter))
        }
        ServiceProfile::Market => {
            let limiter = AuthorizationLimiter::new();
            market_pages().nest("/miniapp/api/v1", market_api_router(state, limiter))
        }
        ServiceProfile::All => market_pages().nest("/miniapp/api/v1", api_router(state)),
    };
    router = router.nest_service(
        "/miniapp/assets",
        ServeDir::new(config.web_dir.join("assets")),
    );
    for asset in [
        "theme-init.js",
        "favicon.ico",
        "favicon.svg",
        "apple-touch-icon.png",
        "site.webmanifest",
        "icon-192.png",
        "icon-512.png",
        "og.png",
    ] {
        router = router.route_service(
            &format!("/miniapp/{asset}"),
            ServeFile::new(config.web_dir.join(asset)),
        );
    }

    Ok(router
        .layer(Extension(web_shell))
        .layer(axum::middleware::from_fn(normalize_payload_too_large))
        .layer(axum::middleware::from_fn(security_headers))
        .layer(axum::middleware::from_fn(request_id::middleware)))
}

async fn normalize_payload_too_large(request: Request, next: Next) -> Response {
    let response = next.run(request).await;
    if response.status() == StatusCode::PAYLOAD_TOO_LARGE {
        MarketError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "The upload exceeds the marketplace size limit.",
        )
        .into_response()
    } else {
        response
    }
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    // SPA HTML selects the versioned assets, so it must never survive a deploy
    // in browser or intermediary caches. Hashed JS/CSS keep their own policy.
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/html"))
    {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store, max-age=0"),
        );
        headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
        headers.insert(header::EXPIRES, HeaderValue::from_static("0"));
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("strict-origin-when-cross-origin"),
    );
    headers.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("SAMEORIGIN"),
    );
    headers
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
             img-src 'self' data: https://avatars.githubusercontent.com; \
             connect-src 'self'; object-src 'none'; base-uri 'self'; \
             frame-ancestors 'self'; form-action 'self'",
        ));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, Bytes};
    use axum::http::{header, Request, StatusCode};
    use axum::routing::post;
    use std::collections::HashSet;
    use std::io::Cursor;
    use tower::ServiceExt;

    const ACCOUNT_HTML: &str =
        "<html><script id=\"nsh-app\" nonce=\"__OPENBITFUN_CSP_NONCE__\" type=\"application/json\">{}</script></html>";

    #[tokio::test]
    async fn health_route_boots_with_an_empty_database() {
        let temp = tempfile::tempdir().unwrap();
        let config = MarketConfig {
            profile: ServiceProfile::All,
            bind: "127.0.0.1:0".parse().unwrap(),
            public_base_url: "http://localhost/miniapp".to_string(),
            auth_api_url: None,
            database_path: temp.path().join("market.sqlite"),
            artifact_dir: temp.path().join("artifacts"),
            web_dir: temp.path().join("web"),
            github_callback_url: None,
            github_client_id: None,
            github_client_secret: None,
            session_secret: "test-session-secret-at-least-24".to_string(),
            admin_github_ids: [24753352].into_iter().collect(),
            admin_emails: HashSet::new(),
            public_browse: true,
            web_submissions_enabled: false,
        };
        tokio::fs::create_dir_all(&config.web_dir).await.unwrap();
        tokio::fs::write(config.web_dir.join("index.html"), ACCOUNT_HTML)
            .await
            .unwrap();
        let screenshot_hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let mut screenshot = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(800, 400)
            .write_to(&mut screenshot, image::ImageFormat::WebP)
            .unwrap();
        ArtifactStore::open(config.artifact_dir.clone())
            .await
            .unwrap()
            .put_screenshot(screenshot_hash, &screenshot.into_inner())
            .await
            .unwrap();
        let app = build_market_router(config).await.unwrap();
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        for uri in [
            "/miniapp/",
            "/miniapp/apps/test-miniapp",
            "/miniapp/admin",
            "/miniapp/submissions",
            "/miniapp/submit",
            "/miniapp/auth/sign-in",
            "/miniapp/auth/complete",
            "/miniapp/auth/desktop-complete",
        ] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            assert_eq!(
                response.headers()[header::CACHE_CONTROL],
                "no-store, max-age=0"
            );
            let csp = response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap();
            assert!(csp.contains("'nonce-"));
        }

        // Unknown API paths must not fall through to the SPA's index.html.
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/auth/github/login")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "not_found");

        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/miniapp/api/v1/screenshots/{screenshot_hash}?variant=compact-v1"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers()[header::ETAG]
            .to_str()
            .unwrap()
            .ends_with("-compact-v1\""));
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let decoded = image::load_from_memory_with_format(&body, image::ImageFormat::WebP).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (640, 320));

        let response = app
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/miniapp/api/v1/screenshots/{screenshot_hash}?variant=unbounded"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn body_limit_errors_use_the_versioned_error_envelope() {
        let app = Router::new()
            .route("/upload", post(|_: Bytes| async { StatusCode::NO_CONTENT }))
            .layer(axum::extract::DefaultBodyLimit::max(1))
            .layer(axum::middleware::from_fn(normalize_payload_too_large))
            .layer(axum::middleware::from_fn(request_id::middleware));
        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/upload")
                    .body(Body::from("too large"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert!(response.headers().contains_key("x-request-id"));
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error"]["code"], "payload_too_large");
        assert!(body["error"]["requestId"].as_str().is_some());
    }

    #[tokio::test]
    async fn auth_profile_serves_identity_only_without_opening_artifacts() {
        let temp = tempfile::tempdir().unwrap();
        let artifact_dir = temp.path().join("artifacts-must-not-be-created");
        let config = MarketConfig {
            profile: ServiceProfile::Auth,
            bind: "127.0.0.1:0".parse().unwrap(),
            public_base_url: "https://auth.openbitfun.com".to_string(),
            auth_api_url: None,
            database_path: temp.path().join("auth.sqlite"),
            artifact_dir: artifact_dir.clone(),
            web_dir: temp.path().join("web"),
            github_callback_url: Some(
                "https://auth.openbitfun.com/api/v1/auth/github/callback".to_string(),
            ),
            github_client_id: None,
            github_client_secret: None,
            session_secret: "test-session-secret-at-least-24".to_string(),
            admin_github_ids: HashSet::new(),
            admin_emails: HashSet::new(),
            public_browse: false,
            web_submissions_enabled: false,
        };
        tokio::fs::create_dir_all(&config.web_dir).await.unwrap();
        tokio::fs::write(config.web_dir.join("index.html"), ACCOUNT_HTML)
            .await
            .unwrap();

        let app = build_market_router(config).await.unwrap();
        assert!(
            !artifact_dir.exists(),
            "auth profile must not touch artifact storage"
        );

        for uri in ["/api/v1/health", "/miniapp/api/v1/health"] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{uri}");
            let body = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["profile"], "auth");
        }

        let start = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/auth/login/start")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"returnTo":"/miniapp/"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(start.status(), StatusCode::OK);

        let mut seen_nonces = HashSet::new();
        for page in ["/", "/sign-in", "/complete", "/miniapp/auth/sign-in"] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(page).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{page}");
            let csp = response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap();
            let directives = csp.split("; ").collect::<HashSet<_>>();
            assert!(directives.contains("style-src 'self' 'unsafe-inline'"));
            assert!(directives.contains("connect-src 'self'"));
            assert!(directives.contains("frame-ancestors 'self'"));
            let script_sources = csp
                .split("; ")
                .find(|rule| rule.starts_with("script-src "))
                .unwrap();
            assert!(!script_sources.contains("'unsafe-inline'"));
            let nonce = script_sources
                .split("'nonce-")
                .nth(1)
                .unwrap()
                .trim_end_matches('\'');
            assert!(seen_nonces.insert(nonce.to_owned()));
            let nonce_attribute = format!("nonce=\"{nonce}\"");
            let body = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            assert!(std::str::from_utf8(&body)
                .unwrap()
                .contains(&nonce_attribute));
        }

        for blocked in [
            "/api/v1/listings",
            "/miniapp/api/v1/listings",
            "/miniapp/api/v1/submissions",
            "/miniapp/admin",
        ] {
            let response = app
                .clone()
                .oneshot(Request::builder().uri(blocked).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{blocked}");
        }
    }

    #[tokio::test]
    async fn market_profile_verifies_bearer_tokens_against_standalone_auth_service() {
        let temp = tempfile::tempdir().unwrap();
        let web_dir = temp.path().join("web");
        tokio::fs::create_dir_all(&web_dir).await.unwrap();
        tokio::fs::write(web_dir.join("index.html"), "<html></html>")
            .await
            .unwrap();

        let auth_db_path = temp.path().join("auth.sqlite");
        let auth_config = MarketConfig {
            profile: ServiceProfile::Auth,
            bind: "127.0.0.1:0".parse().unwrap(),
            public_base_url: "http://127.0.0.1".to_string(),
            auth_api_url: None,
            database_path: auth_db_path.clone(),
            artifact_dir: temp.path().join("auth-artifacts"),
            web_dir: web_dir.clone(),
            github_callback_url: None,
            github_client_id: None,
            github_client_secret: None,
            session_secret: "auth-session-secret-at-least-24".to_string(),
            admin_github_ids: HashSet::new(),
            admin_emails: HashSet::new(),
            public_browse: false,
            web_submissions_enabled: false,
        };
        let auth_app = build_market_router(auth_config).await.unwrap();
        let auth_db = Database::open(&auth_db_path).await.unwrap();
        let expires = (chrono::Utc::now() + chrono::Duration::hours(1)).timestamp();
        let gh_user = auth_db
            .upsert_github_user(
                4242,
                "alice",
                "https://avatars.githubusercontent.com/u/4242",
            )
            .await
            .unwrap();
        auth_db
            .create_api_token(
                gh_user.internal_id,
                "gh-access-token",
                "access",
                "gh-family",
                expires,
            )
            .await
            .unwrap();
        let email_user = auth_db
            .upsert_email_user("ops@example.com", "user-ops", "")
            .await
            .unwrap();
        auth_db
            .create_api_token(
                email_user.internal_id,
                "email-access-token",
                "access",
                "email-family",
                expires,
            )
            .await
            .unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let auth_addr = listener.local_addr().unwrap();
        let auth_server = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                auth_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });

        let market_config = MarketConfig {
            profile: ServiceProfile::Market,
            bind: "127.0.0.1:0".parse().unwrap(),
            public_base_url: "https://market.openbitfun.com/miniapp".to_string(),
            auth_api_url: Some(format!("http://{auth_addr}/api/v1")),
            database_path: temp.path().join("market.sqlite"),
            artifact_dir: temp.path().join("market-artifacts"),
            web_dir,
            github_callback_url: None,
            github_client_id: None,
            github_client_secret: None,
            session_secret: "market-session-secret-at-least-24".to_string(),
            admin_github_ids: HashSet::new(),
            admin_emails: HashSet::from(["ops@example.com".to_string()]),
            public_browse: true,
            web_submissions_enabled: false,
        };
        let market_app = build_market_router(market_config).await.unwrap();

        // Market profile does not expose auth issuance endpoints.
        let login_start = market_app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/miniapp/api/v1/auth/login/start")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(login_start.status(), StatusCode::NOT_FOUND);

        // GitHub Bearer token verified remotely against standalone auth container.
        let gh_me = market_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/me")
                    .header(header::AUTHORIZATION, "Bearer gh-access-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(gh_me.status(), StatusCode::OK);
        let gh_body: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(gh_me.into_body(), 4096).await.unwrap())
                .unwrap();
        assert_eq!(gh_body["user"]["githubId"], 4242);
        assert_eq!(gh_body["user"]["login"], "alice");
        assert_eq!(gh_body["isAdmin"], false);

        // Verified email Bearer token syncs email identity and honors market admin_emails.
        let email_me = market_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/me")
                    .header(header::AUTHORIZATION, "Bearer email-access-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(email_me.status(), StatusCode::OK);
        let email_body: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(email_me.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(email_body["email"], "ops@example.com");
        assert_eq!(email_body["isAdmin"], true);

        // Unknown token is rejected with 401.
        let bad = market_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/me")
                    .header(header::AUTHORIZATION, "Bearer invalid-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::UNAUTHORIZED);

        // Logout on market forwards Bearer revocation to standalone auth service.
        let logout = market_app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/miniapp/api/v1/auth/logout")
                    .header(header::AUTHORIZATION, "Bearer gh-access-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(logout.status(), StatusCode::NO_CONTENT);

        let revoked = market_app
            .oneshot(
                Request::builder()
                    .uri("/miniapp/api/v1/me")
                    .header(header::AUTHORIZATION, "Bearer gh-access-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);

        auth_server.abort();
    }
}
