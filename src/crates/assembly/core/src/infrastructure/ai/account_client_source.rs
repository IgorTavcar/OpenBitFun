//! Request-scoped account resolution. Provider IO stays in the existing factory;
//! the round executor owns attempts, cancellation and the commit boundary.

use super::AIClient;
use anyhow::{anyhow, Result};
use openbitfun_agent_runtime::account_routing::AccountPolicy;
use openbitfun_core_types::{ModelAccountOrigin, ModelResponseReplayItem};
use std::{fmt, future::Future, pin::Pin, sync::Arc};

#[derive(Debug, Clone)]
pub(crate) struct AccountClient {
    pub client: Arc<AIClient>,
    pub origin: ModelAccountOrigin,
    pub credential_revision: u64,
}

pub(crate) type AccountClientFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Option<AccountClient>>> + Send + 'a>>;
pub(crate) type AccountRoutingEffect<'a> = Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;

pub(crate) trait AccountClientSource: fmt::Debug + Send + Sync {
    fn policy(&self) -> &AccountPolicy;
    /// Drain nonfatal preference-read observations into the next actual attempt.
    /// Codes contain no filesystem paths, credentials or raw storage errors.
    fn take_routing_warnings(&self) -> Vec<String> {
        Vec::new()
    }
    fn policy_revision(&self) -> Option<u64> {
        None
    }
    /// Frozen model configuration identity, independent of the selected seat.
    fn channel_binding_fingerprint(&self) -> Option<&str> {
        None
    }
    fn resolve<'a>(
        &'a self,
        excluded: &'a [String],
        required: Option<&'a ModelAccountOrigin>,
    ) -> AccountClientFuture<'a>;
    fn resolve_for_request<'a>(
        &'a self,
        excluded: &'a [String],
        required: Option<&'a ModelAccountOrigin>,
        _lineage: Option<&'a str>,
    ) -> AccountClientFuture<'a> {
        self.resolve(excluded, required)
    }
    /// Recheck the live authority of an already selected attempt, without
    /// treating this round's own failure cooldown as a new selection decision.
    fn revalidate_for_retry<'a>(
        &'a self,
        origin: &'a ModelAccountOrigin,
    ) -> AccountClientFuture<'a> {
        self.resolve(&[], Some(origin))
    }
    fn recover_authentication<'a>(
        &'a self,
        _origin: &'a ModelAccountOrigin,
        _rejected: &'a AIClient,
    ) -> AccountClientFuture<'a> {
        Box::pin(async { Ok(None) })
    }
    fn accepted(&self, _origin: &ModelAccountOrigin) {}
    fn completed<'a>(
        &'a self,
        origin: &'a ModelAccountOrigin,
        _revision: u64,
        _lineage: Option<&'a str>,
    ) -> AccountRoutingEffect<'a> {
        Box::pin(async move {
            self.accepted(origin);
            Ok(())
        })
    }
    fn failed<'a>(
        &'a self,
        _origin: &'a ModelAccountOrigin,
        _revision: u64,
        _until: i64,
    ) -> AccountRoutingEffect<'a> {
        Box::pin(async { Ok(()) })
    }
}

/// Opaque replay binds requests to the account that produced it. Unproven
/// historical replay must never authorize moving to a different account.
pub(crate) fn opaque_replay_origin(
    messages: &[openbitfun_core_types::Message],
) -> Result<Option<ModelAccountOrigin>> {
    let mut origin = None;
    for message in messages {
        let replay = message.model_response_replay.as_ref();
        let opaque = replay.is_some_and(|replay| {
            replay
                .items
                .iter()
                .any(|item| matches!(item, ModelResponseReplayItem::OpaqueReasoning { .. }))
        });
        if !opaque && message.thinking_signature.is_none() {
            continue;
        }
        let account = replay.and_then(|replay| replay.account_origin.as_ref()).ok_or_else(|| anyhow!("Signed or opaque model replay has no account provenance; automatic account routing is unavailable for this history"))?;
        if account
            .upstream_account_id
            .as_deref()
            .is_none_or(|identity| identity.trim().is_empty())
        {
            return Err(anyhow!("Opaque model replay has no upstream account identity; automatic account routing is unavailable for this history"));
        }
        if origin.as_ref().is_some_and(|existing| existing != account) {
            return Err(anyhow!(
                "Opaque model replay contains incompatible account origins"
            ));
        }
        origin = Some(account.clone());
    }
    Ok(origin)
}

#[cfg(test)]
mod replay_tests {
    use super::*;
    use openbitfun_core_types::{Message, ModelResponseReplay};
    #[test]
    fn signed_subscription_history_pins_its_account_even_without_opaque_responses_items() {
        let mut signed = Message::assistant("prior answer".into());
        signed.thinking_signature = Some("preserved-signature".into());
        assert!(
            opaque_replay_origin(&[signed.clone()]).is_err(),
            "legacy signatures cannot authorize selecting an arbitrary pool member"
        );
        for provider in ["antigravity", "opencode", "grok", "hermes"] {
            let origin = ModelAccountOrigin {
                provider: provider.into(),
                account_id: provider.into(),
                upstream_account_id: Some("original-subject".into()),
            };
            let mut bound = signed.clone();
            bound.model_response_replay = Some(ModelResponseReplay {
                protocol: "gemini-code-assist".into(),
                channel_origin: Some("connection".into()),
                channel_fingerprint: Some("original-credential".into()),
                account_origin: Some(origin.clone()),
                items: vec![],
            });
            assert_eq!(
                opaque_replay_origin(&[bound.clone()]).unwrap(),
                Some(origin.clone())
            );
            let mut other = signed.clone();
            other.model_response_replay = Some(ModelResponseReplay {
                protocol: "gemini-code-assist".into(),
                channel_origin: Some("connection".into()),
                channel_fingerprint: Some("other-credential".into()),
                account_origin: Some(ModelAccountOrigin {
                    account_id: "other-slot".into(),
                    ..origin
                }),
                items: vec![],
            });
            assert!(opaque_replay_origin(&[bound, other]).is_err());
        }
        assert_eq!(
            opaque_replay_origin(&[Message::assistant("portable answer".into())]).unwrap(),
            None
        );
    }
}
