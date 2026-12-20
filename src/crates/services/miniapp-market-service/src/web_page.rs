use axum::extract::Extension;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use rand::{rngs::OsRng, RngCore};
use std::io::ErrorKind;
use std::path::PathBuf;

#[derive(Clone)]
pub(crate) struct WebShell(pub PathBuf);

const NONCE_MARKER: &str = "__OPENBITFUN_CSP_NONCE__";

pub(crate) async fn nsh_page(Extension(shell): Extension<WebShell>) -> Response {
    let html = match tokio::fs::read_to_string(shell.0).await {
        Ok(html) => html,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return StatusCode::NOT_FOUND.into_response();
        }
        Err(error) => {
            tracing::error!(%error, "Could not open the NSH market page");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let mut random = [0u8; 16];
    OsRng.fill_bytes(&mut random);
    let nonce = hex::encode(random);
    let mut response = Html(html.replace(NONCE_MARKER, &nonce)).into_response();
    let policy = format!(
        concat!(
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: 'nonce-{}'; ",
            "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://avatars.githubusercontent.com; ",
            "connect-src 'self'; object-src 'none'; base-uri 'self'; ",
            "frame-ancestors 'self'; form-action 'self'"
        ),
        nonce
    );
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_str(&policy).expect("market CSP uses an ASCII nonce"),
    );
    response
}
