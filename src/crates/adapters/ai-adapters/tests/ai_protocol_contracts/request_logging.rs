use axum::{routing::post, Json, Router};
use openbitfun_ai_adapters::{diagnostics, AIClient, Message};
use serde_json::{json, Value};
use std::sync::Mutex;

struct RequestLog(Mutex<Vec<String>>);

impl log::Log for RequestLog {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.target() == "ai::openai_stream_request"
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            self.0.lock().unwrap().push(record.args().to_string());
        }
    }

    fn flush(&self) {}
}

#[tokio::test]
async fn long_model_requests_reach_the_provider_without_filling_the_log() {
    static LOG: RequestLog = RequestLog(Mutex::new(Vec::new()));
    log::set_logger(&LOG).unwrap();

    const PROMPT_BYTES: usize = 1024 * 1024;
    let app = Router::new().route(
        "/v1/chat/completions",
        post(|Json(body): Json<Value>| async move {
            assert_eq!(body["messages"][0]["content"].as_str().unwrap().len(), PROMPT_BYTES);
            (
                [("content-type", "text/event-stream")],
                "data: {\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = AIClient::new(
        serde_json::from_value(json!({
            "name": "fixture", "base_url": base, "request_url": format!("{base}/chat/completions"),
            "api_key": "fixture", "model": "fixture", "format": "openai", "context_window": 1000000,
            "inline_think_in_text": false, "skip_ssl_verify": false
        }))
        .unwrap(),
    );

    for (level, sensitive) in [
        (log::LevelFilter::Debug, true),
        (log::LevelFilter::Trace, false),
        (log::LevelFilter::Trace, true),
    ] {
        log::set_max_level(level);
        diagnostics::set_include_sensitive_diagnostics(sensitive);
        let reply = client
            .send_message(vec![Message::user("x".repeat(PROMPT_BYTES))], None)
            .await
            .unwrap();
        assert_eq!(reply.text, "ok");
        let messages = std::mem::take(&mut *LOG.0.lock().unwrap());
        if level == log::LevelFilter::Trace && sensitive {
            assert_eq!(messages.len(), 1);
            assert!(messages[0].ends_with(" [truncated]"));
            assert!(messages[0].len() < 1100);
        } else {
            assert!(messages.is_empty());
        }
    }
    diagnostics::set_include_sensitive_diagnostics(false);
    server.abort();
}
