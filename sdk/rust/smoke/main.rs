mod turn_handle;
mod typed_output;

use anyhow::{ensure, Context, Result};
use obf_agent_runtime::{
    AIConfig, Agent, AgentBuilder, CancellationToken, ModelMessage, ModelProvider, ModelStream,
    PermissionReply, Tool, ToolDefinition, ToolOutcome, TurnEvent, TurnOutcome, UnifiedResponse,
};
use std::{
    io::{Read, Write},
    path::Path,
};
use tokio::time::{timeout, Duration};

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct TicketArgs {
    ticket: String,
}

struct FixtureModel;

#[async_trait::async_trait]
impl ModelProvider for FixtureModel {
    fn model_id(&self) -> &str {
        "injected-fixture"
    }
    async fn stream(
        &self,
        messages: Vec<ModelMessage>,
        tools: Vec<ToolDefinition>,
    ) -> Result<ModelStream> {
        ensure!(tools.iter().any(|tool| tool.name == "Read"));
        if messages
            .iter()
            .any(|m| m.content.as_deref() == Some("fail"))
        {
            anyhow::bail!("fixture model unavailable");
        }
        Ok(ModelStream::new(futures::stream::iter([Ok(
            UnifiedResponse {
                text: Some("injected reply".into()),
                finish_reason: Some("stop".into()),
                ..Default::default()
            },
        )])))
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let request: serde_json::Value = if let Some(action) = std::env::args().nth(1) {
        ensure!(matches!(action.as_str(), "resume" | "conflict"));
        let url = std::env::var("OPENBITFUN_SDK_SMOKE_BASE_URL")?;
        serde_json::json!({
            "model": {
                "name": "fixture-model",
                "model": "fixture-model",
                "base_url": url,
                "request_url": format!("{url}/chat/completions"),
                "api_key": input.trim_end(),
                "format": "openai",
                "context_window": 65536,
                "inline_think_in_text": false,
                "skip_ssl_verify": false
            },
            "workspace": std::env::var("OPENBITFUN_SDK_SMOKE_WORKSPACE")?,
            "data": std::env::var("OPENBITFUN_E2E_HOME")?,
            "restore": std::env::args().nth(2).context("missing session ID")?,
            "mode": action,
            "expected_call": "call_embedded_read",
            "expected_answer": "OpenBitFun SDK session resumed"
        })
    } else {
        serde_json::from_str(&input)?
    };
    let field = |key: &str| {
        request[key]
            .as_str()
            .with_context(|| format!("missing {key}"))
    };
    let model: AIConfig = serde_json::from_value(request["model"].clone())?;
    let workspace = Path::new(field("workspace")?);
    let data = Path::new(field("data")?);
    let mode = field("mode")?;
    if mode == "handle" {
        timeout(
            Duration::from_secs(25),
            turn_handle::exercise(workspace, data),
        )
        .await??;
        return Ok(());
    }
    if mode == "injected" {
        let agent = AgentBuilder::from_provider(FixtureModel).open(workspace, data)?;
        let session = agent.create_session("model fixture").await?;
        let unsupported = session
            .run_typed::<String>("unsupported", CancellationToken::new())
            .await;
        ensure!(
            matches!(unsupported.outcome, TurnOutcome::Failed(e) if matches!(
                e.downcast_ref::<obf_agent_runtime::StructuredOutputError>(),
                Some(obf_agent_runtime::StructuredOutputError::UnsupportedProvider)
            ))
        );
        ensure!(session.run("hello", CancellationToken::new()).await? == "injected reply");
        let failed = session.run_turn("fail", CancellationToken::new()).await;
        ensure!(
            matches!(failed.outcome, TurnOutcome::Failed(ref error) if error.to_string() == "fixture model unavailable")
        );
        ensure!(failed.usage.is_none() && failed.session_id == session.id());

        // Block a fresh session's first checkpoint using a file in the fixture data root.
        // Failure to persist must invalidate the writer and report an uncertain outcome.
        let project = std::fs::read_dir(data.join("projects"))?
            .next()
            .context("missing project")??;
        let session = agent.create_session("checkpoint fixture").await?;
        let turns = project
            .path()
            .join("sessions")
            .join(session.id())
            .join("turns");
        std::fs::write(turns, "fixture obstruction")?;
        let uncertain = session.run_turn("hello", CancellationToken::new()).await;
        ensure!(matches!(uncertain.outcome, TurnOutcome::OutcomeUnknown(_)));
        ensure!(session
            .run("hello", CancellationToken::new())
            .await
            .is_err());
        return Ok(());
    }
    let crash_after_effect = request["cut"] == "after-effect";
    let wait_for_result_fault = mode == "custom-write-fault";
    let agent = if mode.starts_with("custom-") || mode.starts_with("typed-") {
        let tool = Tool::new(
            "record_ticket",
            "Record a ticket",
            move |args: TicketArgs, ctx| async move {
                let mut log = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(ctx.workspace.join("ticket-log"))?;
                writeln!(log, "{} {}", ctx.tool_call_id, args.ticket)?;
                log.sync_all()?;
                ctx.report_progress("ticket stored");
                if wait_for_result_fault {
                    timeout(Duration::from_secs(15), async {
                        while !ctx.workspace.join("release-tool").exists() {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                    })
                    .await?;
                    std::fs::write(ctx.workspace.join("tool-finished"), "ok")?;
                }
                if crash_after_effect {
                    std::process::exit(86);
                }
                Ok(format!("recorded {}", args.ticket))
            },
        )?;
        AgentBuilder::new(model)
            .instructions("Handle a support ticket.")
            .tool(tool)?
            .open(workspace, data)?
    } else {
        Agent::open(workspace, data, model)?
    };
    if field("mode")? == "conflict" {
        let result = agent.restore_session(field("restore")?).await;
        ensure!(
            matches!(
                result
                    .err()
                    .as_ref()
                    .and_then(|e| e.downcast_ref::<obf_agent_runtime::SessionWriteLockError>()),
                Some(obf_agent_runtime::SessionWriteLockError::InUse)
            ),
            "expected a writer conflict"
        );
        return Ok(());
    }
    let expected_call = request["expected_call"].as_str().unwrap_or("export-read");
    let session = match request["restore"].as_str() {
        Some(id) => agent.restore_session(id).await?,
        None => agent.create_session("export smoke").await?,
    };
    if request["cut"].is_string() {
        std::fs::write(workspace.join("crash-session"), session.id())?;
    }
    if mode.starts_with("typed-") {
        return timeout(
            Duration::from_secs(25),
            typed_output::exercise(&session, workspace, &request),
        )
        .await?;
    }
    let cut = request["cut"].as_str();
    let cancel = CancellationToken::new();
    let recovery = session.tool_recovery().await?;
    if mode == "custom-inspect" {
        ensure!(recovery.is_none(), "settled turn still requires recovery");
        if let Some(old_approval) = request["old_approval"].as_str() {
            ensure!(agent
                .reply(old_approval, PermissionReply::Once)
                .await
                .is_err());
        }
        return Ok(());
    }
    if mode == "custom-recover" {
        let status = recovery.as_ref().context("missing interrupted batch")?;
        ensure!(status.session_id == session.id());
        typed_output::check_text_recovery(&session, &status.turn_id).await?;
        ensure!(matches!(
            session.run_turn("new turn", cancel.clone()).await.outcome,
            TurnOutcome::Failed(_)
        ));
        ensure!(matches!(
            session
                .recover_tool_turn("stale-turn", cancel.clone())
                .await
                .outcome,
            TurnOutcome::Failed(_)
        ));
        if request["interruption"] == "after-effect" {
            let call = status
                .reconciliation_required
                .as_ref()
                .context("missing uncertain call")?;
            ensure!(
                call.tool_call_id == expected_call && call.arguments["ticket"] == request["ticket"]
            );
            ensure!(status.awaiting_approval.is_empty());
            let mut interrupted = session
                .start_tool_recovery(&status.turn_id, cancel.clone())
                .await;
            ensure!(
                matches!(interrupted.next_event().await, Some(TurnEvent::ToolFinished {
                call, outcome: ToolOutcome::OutcomeUnknown
            }) if call.tool_call_id == expected_call)
            );
            ensure!(interrupted.next_event().await.is_none());
            ensure!(matches!(
                interrupted.wait().await.outcome,
                TurnOutcome::OutcomeUnknown(_)
            ));
            let ticket = field("ticket")?;
            ensure!(
                std::fs::read_to_string(workspace.join("ticket-log"))?
                    == format!("{expected_call} {ticket}\n")
            );
            let confirmed = serde_json::json!(format!("recorded {ticket}"));
            let mut wrong = call.clone();
            wrong.round_id.push_str("-stale");
            ensure!(session
                .reconcile_tool_result(&wrong, confirmed.clone(), false)
                .await
                .is_err());
            session
                .reconcile_tool_result(call, confirmed.clone(), false)
                .await?;
            session
                .reconcile_tool_result(call, confirmed, false)
                .await?;
        } else {
            ensure!(status.reconciliation_required.is_none());
            ensure!(
                status.awaiting_approval.len() == usize::from(request["interruption"] != "saved")
            );
        }
    } else {
        ensure!(recovery.is_none());
    }
    let mut handle = match &recovery {
        Some(status) => {
            session
                .start_tool_recovery(&status.turn_id, cancel.clone())
                .await
        }
        None => {
            session
                .start_turn(request["prompt"].as_str().unwrap_or(mode), cancel.clone())
                .await
        }
    };
    let turn_id = handle.id().to_owned();
    ensure!(handle.session_id() == session.id());
    let request_ticket = &request["ticket"];
    let mut visible = String::new();
    let mut approvals = Vec::new();
    let mut asked = 0;
    let mut approval_id = None;
    let mut trace = Vec::new();
    let answer = timeout(Duration::from_secs(25), async {
        while let Some(event) = handle.next_event().await {
            match event {
                TurnEvent::TextDelta { text, .. } => {
                    trace.push("text");
                    if mode == "custom-observe" {
                        visible.push_str(&text);
                        if request["prefix"].as_str() == Some(&visible) {
                            std::fs::write(workspace.join("prefix-received"), "")?;
                        }
                    }
                }
                TurnEvent::ThinkingDelta { .. } => trace.push("thinking"),
                TurnEvent::ThinkingEnded { .. } => trace.push("thinking-end"),
                TurnEvent::ToolCallDetected { .. } => trace.push("detected"),
                TurnEvent::ToolArgumentsDelta { .. } => trace.push("arguments"),
                TurnEvent::ToolStarted { .. } => trace.push("started"),
                TurnEvent::ToolProgress { message, .. } => {
                    ensure!(message == "ticket stored");
                    trace.push("progress");
                }
                TurnEvent::ToolFinished { outcome, .. } => trace.push(match outcome {
                    ToolOutcome::Completed => "completed",
                    ToolOutcome::Failed => "failed",
                    ToolOutcome::Rejected => "rejected",
                    ToolOutcome::Cancelled => "cancelled",
                    ToolOutcome::Skipped => "skipped",
                    ToolOutcome::OutcomeUnknown => "unknown",
                    ToolOutcome::Recorded { .. } => "recorded",
                    _ => anyhow::bail!("unexpected tool outcome"),
                }),
                TurnEvent::PermissionResolved { .. } => trace.push("resolved"),
                TurnEvent::PermissionRequested(permission) => {
                    trace.push("asked");
                    ensure!(
                        permission.session_id == session.id()
                            && (permission.tool_call_id.as_deref() == Some(expected_call)
                                || ((cut == Some("prefix") || mode == "custom-observe")
                                    && permission.tool_call_id.as_deref()
                                        == Some("second-ticket"))),
                        "incorrect approval correlation"
                    );
                    if mode.starts_with("custom-") {
                        ensure!(permission.source.identity == "record_ticket");
                        ensure!(
                            &permission.display_metadata["arguments"]["ticket"] == request_ticket
                        );
                    }
                    approvals.push(permission.tool_call_id.clone());
                    asked += 1;
                    approval_id = Some(permission.request_id.clone());
                    if cut == Some("awaiting") || (cut == Some("prefix") && asked == 2) {
                        std::process::exit(86);
                    }
                    if mode.ends_with("cancel") {
                        handle.cancel();
                    } else {
                        let reply = if mode.ends_with("reject") {
                            PermissionReply::Reject { feedback: None }
                        } else {
                            PermissionReply::Once
                        };
                        handle.reply(&permission.request_id, reply).await?;
                        if cut == Some("approved") {
                            std::process::exit(86);
                        }
                    }
                }
                TurnEvent::Lagged { .. } => anyhow::bail!("unexpected fixture lag"),
                _ => {}
            }
        }
        Ok::<_, anyhow::Error>(handle.wait().await)
    })
    .await??;
    ensure!(answer.session_id == session.id() && answer.turn_id == turn_id);
    if let Some(status) = &recovery {
        ensure!(status.turn_id == answer.turn_id && session.tool_recovery().await?.is_none());
    }
    let (outcome, text) = match answer.outcome {
        TurnOutcome::Completed(text) => ("completed", text),
        TurnOutcome::Cancelled if mode.ends_with("cancel") => ("cancelled", String::new()),
        TurnOutcome::OutcomeUnknown(_) if wait_for_result_fault => ("unknown", String::new()),
        other => anyhow::bail!("unexpected turn outcome: {other:?}"),
    };
    if wait_for_result_fault {
        ensure!(trace.contains(&"unknown") && !trace.contains(&"completed"));
    }
    if let Some(answer) = request["expected_answer"].as_str() {
        ensure!(asked == 1 && text == answer);
    }
    println!(
        "{}",
        serde_json::json!({"session":session.id(),"answer":text,"asked":asked,"usage":answer.usage,"turn":answer.turn_id,"outcome":outcome,"approval":approval_id,"approvals":approvals,"visible":visible,"trace":trace,"total":answer.usage.as_ref().map(|u|u.total_tokens)})
    );
    Ok(())
}
