//! Browser OAuth transactions. Only a gateway-generated handle reaches the page;
//! the provider never receives it and the device key is fixed at start.

use super::*;
use crate::upstream::{DesktopStart, TokenPoll};
use openbitfun_product_domains::account::GitHubAuthPollRequest;

pub(super) struct Pending {
    expires_at: i64,
    flow: Arc<tokio::sync::Mutex<Option<Flow>>>,
}

struct Flow {
    transaction: DesktopStart,
    device: DeviceRegistration,
    // The authority issues tokens once. A failed profile or directory request can be retried.
    token: Option<String>,
    next_poll: Option<Instant>,
}

pub(super) async fn start(
    State(gateway): State<Arc<Gateway>>,
    connect: Option<axum::Extension<axum::extract::ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let ip = client_ip(&headers, connect.map(|axum::Extension(info)| info.0));
    if let Err(response) = gateway.admit_sign_in(&headers, &ip, false) {
        return response;
    }
    let Some(device) = serde_json::from_slice::<VerifyDevice>(&body)
        .ok()
        .and_then(|device| device.registration(&headers))
    else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "unavailable",
            "This browser's device key is invalid.",
            None,
        );
    };
    let transaction = match gateway.accounts.start_github().await {
        Ok(transaction) => transaction,
        Err(error) => return upstream_error(error),
    };
    let handle = random_id();
    let Some(challenge) = transaction.github_challenge(handle.clone()) else {
        return upstream_error(UpstreamError::unavailable(
            "The account service did not offer GitHub authorization.",
        ));
    };
    let mut pending = gateway.github.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_secs();
    pending.retain(|_, entry| entry.expires_at > now);
    if pending.len() >= PENDING_LIMIT {
        return api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Sign-in is busy; try again shortly.",
            Some(30),
        );
    }
    pending.insert(
        handle,
        Pending {
            expires_at: transaction.expires_at,
            flow: Arc::new(tokio::sync::Mutex::new(Some(Flow {
                transaction,
                device,
                token: None,
                next_poll: None,
            }))),
        },
    );
    no_store(Json(challenge).into_response())
}

fn status(value: &str) -> Response {
    no_store(Json(serde_json::json!({"status": value})).into_response())
}

pub(super) async fn poll(
    State(gateway): State<Arc<Gateway>>,
    connect: Option<axum::Extension<axum::extract::ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let ip = client_ip(&headers, connect.map(|axum::Extension(info)| info.0));
    if let Err(response) = gateway.check_sign_in_origin(&headers) {
        return response;
    }
    let Ok(request) = serde_json::from_slice::<GitHubAuthPollRequest>(&body) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "unavailable",
            "The sign-in request is incomplete.",
            None,
        );
    };
    let id = request.transaction_id;
    let entry = {
        let mut pending = gateway.github.lock().unwrap_or_else(|e| e.into_inner());
        match pending.get(&id) {
            Some(entry) if entry.expires_at > now_secs() => Arc::clone(&entry.flow),
            _ => {
                pending.remove(&id);
                return status("expired");
            }
        }
    };
    // Only the holder of this random handle can poll its transaction. Honor the
    // authority's interval without charging passive polls to the email-code budget.
    let Ok(mut guard) = entry.try_lock() else {
        return status("pending");
    };
    let Some(flow) = guard.as_mut() else {
        return status("expired");
    };
    let now = Instant::now();
    if flow.next_poll.is_some_and(|next| next > now) {
        return status("pending");
    }
    flow.next_poll =
        Some(now + Duration::from_secs(u64::from(flow.transaction.poll_interval_seconds.max(1))));
    if flow.token.is_none() {
        match gateway.accounts.poll_github(&flow.transaction).await {
            Ok(TokenPoll::Pending) => return status("pending"),
            Ok(TokenPoll::Expired) => {
                *guard = None;
                gateway
                    .github
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
                return status("expired");
            }
            Ok(TokenPoll::Authorized(token)) => flow.token = Some(token),
            Err(error) => return upstream_error(error),
        }
    }
    let token = flow.token.as_ref().expect("authorized transaction");
    let login = match gateway.accounts.github_login(token).await {
        Ok(login) => login,
        Err(error) => return upstream_error(error),
    };
    match complete_sign_in(
        &gateway,
        token.clone(),
        &flow.device,
        &ip,
        None,
        Some(login),
    )
    .await
    {
        Ok(response) => {
            *guard = None;
            gateway
                .github
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
            response
        }
        Err(error) => upstream_error(error),
    }
}
