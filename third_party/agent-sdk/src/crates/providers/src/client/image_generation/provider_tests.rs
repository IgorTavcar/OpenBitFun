use super::catalog::{self, ImageProviderTarget, Protocol};
use super::providers::{body, read_images};
use super::{generate, ImageDialect, ImageGenerationRequest, ImageGenerationTarget, ImageSource};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::{
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

fn target<'a>(
    model: &'a str,
    provider: Option<ImageProviderTarget<'a>>,
) -> ImageGenerationTarget<'a> {
    ImageGenerationTarget {
        dialect: ImageDialect::OpenAiImages,
        base_url: "",
        request_url: None,
        model,
        api_key: "fixture-key",
        custom_headers: None,
        custom_headers_mode: None,
        skip_ssl_verify: false,
        num_inference_steps: Some(20),
        guidance_scale: Some(7.5),
        provider,
        proxy: None,
    }
}

#[test]
fn every_available_preset_has_a_request_and_an_endpoint() {
    let presets = catalog::image_provider_presets();
    let mut ids = std::collections::HashSet::new();
    for preset in presets {
        assert!(ids.insert(preset.id));
        if !preset.available {
            assert_eq!(preset.id, "midjourney");
            assert!(catalog::provider(preset.id).is_err());
            continue;
        }
        let provider = catalog::provider(preset.id).unwrap();
        let endpoint = match provider.protocol {
            Protocol::Imagen => Some("https://us-central1-aiplatform.googleapis.com/v1/projects/test/locations/us-central1/publishers/google/models/imagen-4.0-generate-001:predict"),
            _ => preset.endpoint_required.then_some("https://example.test"),
        };
        assert!(
            catalog::endpoint(provider, endpoint, preset.model_example).is_ok(),
            "endpoint for {}",
            preset.id
        );
        let payload = body(
            provider.protocol,
            &target(preset.model_example, None),
            &ImageGenerationRequest {
                prompt: "A red kite".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(
            payload.to_string().contains("A red kite"),
            "payload for {}",
            preset.id
        );
    }
}

#[test]
fn synchronous_profiles_use_their_own_parameters() {
    let config = target("example", None);
    let request = ImageGenerationRequest {
        prompt: "A red kite".into(),
        size: Some("1024×768".into()),
        aspect_ratio: Some("4:3".into()),
        resolution: Some("2K".into()),
        ..Default::default()
    };
    let cases = [
        (Protocol::Seedream, "/size", json!("1024x768")),
        (Protocol::Zhipu, "/size", json!("1024x768")),
        (Protocol::Xai, "/aspect_ratio", json!("4:3")),
        (Protocol::Together, "/width", json!(1024)),
        (Protocol::Together, "/steps", json!(20)),
        (Protocol::Recraft, "/size", json!("1024x768")),
        (Protocol::SiliconFlow, "/image_size", json!("1024x768")),
        (Protocol::SiliconFlow, "/num_inference_steps", json!(20)),
        (Protocol::Gemini, "/response_format/image_size", json!("2K")),
        (Protocol::Imagen, "/parameters/aspectRatio", json!("4:3")),
        (Protocol::MiniMax, "/aspect_ratio", json!("4:3")),
        (
            Protocol::Tencent,
            "/messages/0/content/0/text",
            json!("A red kite"),
        ),
        (Protocol::Tencent, "/size", json!("1024x768")),
        (Protocol::Kling, "/contents/0/text", json!("A red kite")),
        (Protocol::Kling, "/settings/resolution", json!("2k")),
        (Protocol::Baidu, "/model_parameters/resolution", json!("2k")),
        (Protocol::Leonardo, "/modelId", json!("example")),
        (Protocol::Ideogram, "/prompt", json!("A red kite")),
        (Protocol::Ideogram, "/aspect_ratio", json!("4x3")),
        (Protocol::OpenRouter, "/response_format", json!("url")),
        (Protocol::Azure, "/size", json!("1024x768")),
        (Protocol::Adobe, "/size/height", json!(768)),
        (Protocol::StableImage, "/aspect_ratio", json!("4:3")),
    ];
    for (protocol, path, expected) in cases {
        assert_eq!(
            body(protocol, &config, &request).unwrap().pointer(path),
            Some(&expected),
            "{protocol:?} {path}"
        );
    }
}

#[test]
fn provider_responses_decode_urls_and_inline_images() {
    let url = "https://images.example.test/example.png";
    let cases = [
        (Protocol::SiliconFlow, json!({"images":[{"url":url}]})),
        (
            Protocol::MiniMax,
            json!({"base_resp":{"status_code":0},"data":{"image_urls":[url]}}),
        ),
        (
            Protocol::Tencent,
            json!({"choices":[{"delta":{"image":{"url":url}}}]}),
        ),
        (Protocol::OpenRouter, json!({"data":[{"url":url}]})),
        (Protocol::Ideogram, json!({"data":[{"url":url}]})),
    ];
    for (protocol, value) in cases {
        assert!(
            matches!(read_images(protocol, &value).unwrap().as_slice(),
            [ImageSource::Remote(source)] if source == url),
            "{protocol:?}"
        );
    }
    for (protocol, value) in [
        (
            Protocol::Gemini,
            json!({"steps":[{"type":"model_output","content":[{"type":"image","mime_type":"image/png","data":"iVBORw=="}]}]}),
        ),
        (
            Protocol::Imagen,
            json!({"predictions":[{"mimeType":"image/png","bytesBase64Encoded":"iVBORw=="}]}),
        ),
    ] {
        assert!(
            matches!(read_images(protocol, &value).unwrap().as_slice(),
            [ImageSource::Inline { bytes, mime }] if bytes == b"\x89PNG" && mime == "image/png"),
            "{protocol:?}"
        );
    }
}

#[tokio::test]
async fn queued_generation_submits_once_and_retries_only_status_requests() {
    #[derive(Default)]
    struct Calls {
        submissions: AtomicUsize,
        status: AtomicUsize,
    }

    let calls = Arc::new(Calls::default());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let result_url = format!("http://{address}/image");
    let app = Router::new()
        .route("/submit", post(|State(calls): State<Arc<Calls>>, headers: HeaderMap, Json(value): Json<Value>| async move {
            assert_eq!(headers["Authorization"], "Key fixture-key");
            assert_eq!(headers["x-fixture-gateway"], "fixture");
            assert_eq!(value["prompt"], "A red kite");
            calls.submissions.fetch_add(1, Ordering::SeqCst);
            Json(json!({"request_id":"fixture-job","status_url":"/status","response_url":"/result"}))
        }))
        .route("/status", get(|State(calls): State<Arc<Calls>>, headers: HeaderMap| async move {
            assert_eq!(headers["Authorization"], "Key fixture-key");
            assert_eq!(headers["x-fixture-gateway"], "fixture");
            if calls.status.fetch_add(1, Ordering::SeqCst) == 0 {
                return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"message":"Slow down"}))).into_response();
            }
            Json(json!({"status":"COMPLETED"})).into_response()
        }))
        .route("/result", get(move |headers: HeaderMap| async move {
            assert_eq!(headers["x-fixture-gateway"], "fixture");
            Json(json!({"images":[{"url":result_url}]}))
        }))
        .route("/image", get(|headers: HeaderMap| async move {
            assert!(!headers.contains_key("Authorization"));
            assert!(!headers.contains_key("x-fixture-gateway"));
            ([("Content-Type", "image/png")], &b"\x89PNG"[..])
        }))
        .with_state(calls.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let endpoint = format!("http://{address}/submit");
    let custom_headers = [("x-fixture-gateway".to_owned(), "fixture".to_owned())].into();
    let mut target = target(
        "fal-ai/flux/dev",
        Some(ImageProviderTarget {
            id: "fal",
            endpoint: Some(&endpoint),
            client_id: None,
        }),
    );
    target.custom_headers = Some(&custom_headers);
    let response = generate(
        &target,
        ImageGenerationRequest {
            prompt: "A red kite".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    server.abort();
    assert_eq!(response.images[0].mime, "image/png");
    assert_eq!(calls.submissions.load(Ordering::SeqCst), 1);
    assert_eq!(calls.status.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn vendor_job_cannot_forward_credentials_to_another_origin() {
    let endpoint = reqwest::Url::parse("https://queue.fal.run/fal-ai/flux/dev").unwrap();
    let client =
        crate::client::http::create_image_service_http_client(None, false, endpoint.as_str());
    let error = super::jobs::collect(
        Protocol::Fal,
        &client,
        &endpoint,
        "fixture-key",
        None,
        None,
        json!({
            "request_id":"fixture-job",
            "status_url":"https://external.example.test/status",
            "response_url":"https://queue.fal.run/result",
        }),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("different server"));
}
