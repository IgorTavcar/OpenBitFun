//! Host-owned GitHub authorization transactions shared by native surfaces: the
//! secondary sign-in, which needs the browser for GitHub's OAuth page. Email
//! sign-in is in-app (`super::email`).
use super::{AccountIdentityClient, DesktopAuthPollRequest, DesktopAuthStart, MarketClientError};
use openbitfun_product_domains::account::{
    validate_github_authorization_url, GitHubAuthPollRequest, GitHubAuthPollResponse,
    GitHubAuthStart,
};
use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

struct PendingAuth {
    request: DesktopAuthPollRequest,
    expires_at: i64,
}

fn pending() -> &'static Mutex<HashMap<String, PendingAuth>> {
    static PENDING: OnceLock<Mutex<HashMap<String, PendingAuth>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn validate_started_auth(
    started: DesktopAuthStart,
) -> Result<(PendingAuth, GitHubAuthStart), MarketClientError> {
    if started.transaction_id.trim().is_empty()
        || started.transaction_secret.trim().is_empty()
        || !validate_github_authorization_url(&started.authorization_url)
    {
        return Err(super::local_error(
            "invalid_auth_url",
            "The account service did not return a valid GitHub authorization URL.",
        ));
    }
    let poll_interval_seconds = if started.poll_interval_seconds == 0 {
        3
    } else {
        started.poll_interval_seconds
    };
    let pending = PendingAuth {
        request: DesktopAuthPollRequest {
            transaction_id: started.transaction_id.clone(),
            transaction_secret: started.transaction_secret,
        },
        expires_at: started.expires_at,
    };
    let public = GitHubAuthStart {
        transaction_id: started.transaction_id,
        authorization_url: started.authorization_url,
        expires_at: started.expires_at,
        poll_interval_seconds,
    };
    Ok((pending, public))
}

pub async fn start_auth_flow() -> Result<GitHubAuthStart, MarketClientError> {
    let client = AccountIdentityClient::from_environment().await?;
    let started = client.start_desktop_github_auth().await?;
    let (entry, public) = validate_started_auth(started)?;
    let mut transactions = pending().lock().await;
    transactions.retain(|_, transaction| transaction.expires_at > now());
    transactions.insert(public.transaction_id.clone(), entry);
    Ok(public)
}

/// Drops a pending GitHub authorization transaction (or all pending ones when
/// `transaction_id` is `None`) when the user cancels or restarts sign-in.
pub async fn cancel_auth_flow(transaction_id: Option<&str>) {
    let mut transactions = pending().lock().await;
    match transaction_id {
        Some(id) => {
            transactions.remove(id);
        }
        None => transactions.clear(),
    }
}

pub async fn poll_auth_flow(
    request: GitHubAuthPollRequest,
) -> Result<GitHubAuthPollResponse, MarketClientError> {
    // Release the pending-transaction lock before making network I/O so
    // restarts or cancellations never stall behind a slow HTTP poll.
    let poll_request = {
        let mut transactions = pending().lock().await;
        let transaction = transactions.get(&request.transaction_id).ok_or_else(|| {
            super::local_error(
                "auth_transaction_missing",
                "GitHub authorization transaction was not found.",
            )
        })?;
        if transaction.expires_at <= now() {
            transactions.remove(&request.transaction_id);
            return Ok(GitHubAuthPollResponse {
                status: "expired".to_string(),
            });
        }
        transaction.request.clone()
    };

    let mut client = AccountIdentityClient::from_environment().await?;
    let result = client.poll_desktop_auth(&poll_request).await?;
    if result.status != "pending" {
        let mut transactions = pending().lock().await;
        transactions.remove(&request.transaction_id);
    }
    Ok(GitHubAuthPollResponse {
        status: result.status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_start(url: &str, interval: u32) -> DesktopAuthStart {
        DesktopAuthStart {
            transaction_id: "txn-1".into(),
            transaction_secret: "secret-1".into(),
            authorization_url: url.into(),
            expires_at: now() + 300,
            poll_interval_seconds: interval,
        }
    }

    #[test]
    fn validate_started_auth_checks_url_and_normalizes_interval() {
        let (_, public) = validate_started_auth(sample_start(
            "https://github.com/login/oauth/authorize?client_id=Ov23li&redirect_uri=https%3A%2F%2Fauth.openbitfun.com%2Fapi%2Fv1%2Fauth%2Fgithub%2Fcallback&state=abc",
            0,
        ))
        .unwrap();
        assert_eq!(public.poll_interval_seconds, 3);
        assert_eq!(public.transaction_id, "txn-1");

        let bad_host = match validate_started_auth(sample_start(
            "https://evil.example/login/oauth/authorize?state=abc",
            3,
        )) {
            Ok(_) => panic!("expected bad host URL to be rejected"),
            Err(err) => err,
        };
        assert_eq!(bad_host.code, "invalid_auth_url");

        let truncated_redirect = match validate_started_auth(sample_start(
            "https://github.com/login/oauth/authorize?client_id=Ov23li&redirect_uri=https%3A%2F%2Fauth.openbitfun.com",
            3,
        )) {
            Ok(_) => panic!("expected truncated redirect_uri to be rejected"),
            Err(err) => err,
        };
        assert_eq!(truncated_redirect.code, "invalid_auth_url");
    }

    #[tokio::test]
    async fn cancel_auth_flow_removes_pending_transaction() {
        let (entry, public) = validate_started_auth(sample_start(
            "https://github.com/login/oauth/authorize?state=cancel-test",
            3,
        ))
        .unwrap();
        pending()
            .lock()
            .await
            .insert(public.transaction_id.clone(), entry);
        cancel_auth_flow(Some(&public.transaction_id)).await;
        assert!(!pending().lock().await.contains_key(&public.transaction_id));
    }
}
