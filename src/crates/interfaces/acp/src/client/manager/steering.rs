//! ACP's optional live steering extension. Do not take the protocol mutex:
//! session/prompt owns it for the full duration of the turn.
use super::*;
use agent_client_protocol::{JsonRpcRequest, JsonRpcResponse};
use openbitfun_core::service::config::types::ChatInputSendDuringTurn;
use openbitfun_events::AgenticFrontendEvent;

#[derive(Debug, Clone, Serialize, Deserialize, JsonRpcRequest)]
#[request(method = "_session/steering", response = SteeringResponse)]
#[serde(rename_all = "camelCase")]
struct Steer {
    session_id: String,
    prompt: Vec<agent_client_protocol::schema::ContentBlock>,
    #[serde(rename = "_meta")]
    meta: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonRpcResponse)]
struct SteeringResponse {
    outcome: String,
}

impl AcpClientService {
    /// Cold-start admission may have restored this id after the initial live
    /// steering check. Return the same outcome without publishing another event.
    pub fn steering_turn_id(&self, session: &str, id: &str) -> Option<String> {
        self.executions.prior_steer(session, id)
    }

    /// None leaves idle sends and retries of ordinary prompts with normal admission.
    /// A replayed steer returns its original turn without publishing twice.
    pub async fn steer_if_running(
        &self,
        session: &str,
        client: &str,
        id: &str,
        text: &str,
        display: Option<&str>,
        policy: Option<ChatInputSendDuringTurn>,
        has_context: bool,
    ) -> Result<Option<(String, Option<AgenticFrontendEvent>)>, String> {
        if !self.executions.has_session(session) {
            return Ok(None);
        }
        let gate = self.turn_gate(session);
        let _write = gate.lock().await;
        let display = display.filter(|s| !s.trim().is_empty()).unwrap_or(text);
        if let Some(turn) = self.steering_turn_id(session, id) {
            self.executions
                .already_admitted(session, id, client, text, display)?;
            return Ok(Some((turn, None)));
        }
        let Some((owner, turn)) = self.executions.running_turn(session) else {
            return Ok(None);
        };
        if owner != client || id == turn {
            return Ok(None);
        }
        if self
            .executions
            .already_admitted(session, id, client, text, display)?
        {
            return Ok(None);
        }
        let policy = match policy {
            Some(value) => value,
            None => openbitfun_core::agentic::coordination::configured_send_during_turn().await,
        };
        if policy != ChatInputSendDuringTurn::Immediate {
            return Err("This ACP session cannot queue messages. Choose Steer or wait for the current turn to finish.".into());
        }
        if has_context || text.trim().is_empty() || text.trim_start().starts_with('/') {
            return Err("ACP steering accepts plain text only. Send attachments, handoffs or commands after this turn.".into());
        }
        let connection_id = session_client_connection_id(client, session);
        let connection = self
            .clients
            .get(&connection_id)
            .map(|c| c.value().clone())
            .ok_or("The ACP client is not connected.")?;
        if !connection.supports_steering.load(Ordering::Acquire) {
            return Err("This ACP agent does not support live steering. Stop the turn or wait for it to finish.".into());
        }
        let cx = connection.connection().await.map_err(|e| e.to_string())?;
        let remote = self.executions.steering_target(session, &turn)?;
        // A late steer must never start an untracked provider-side turn.
        let request = Steer {
            session_id: remote,
            prompt: vec![text.to_owned().into()],
            meta: json!({"steering":{"idleBehavior":"promptRequired"}}),
        };
        let response = tokio::time::timeout(
            Duration::from_secs(8),
            cx.send_request(request).block_task(),
        )
        .await
        .map_err(|_| {
            "The ACP agent did not confirm steering. Check the running turn before retrying."
        })?
        .map_err(|e| protocol_error(e).to_string())?;
        if response.outcome != "injected" {
            return Err("The ACP agent did not inject the message. Wait until the turn ends before sending again.".into());
        }
        let (projected, checkpoint) = self
            .executions
            .record_steer(session, &turn, id, text, display)?;
        if let Some(checkpoint) = checkpoint {
            self.session_persistence.save_steering_receipts(session, checkpoint).await
                .map_err(|error| format!("The ACP agent accepted the follow-up but its receipt could not be saved. Do not resend it. {error}"))?;
        }
        Ok(Some((turn, Some(projected))))
    }
}
