//! Exercise the public structured-output contract from a packaged SDK.
use anyhow::{bail, ensure, Context, Result};
use obf_agent_runtime::{
    CancellationToken, PermissionReply, Session, StructuredOutputError, TurnEvent, TurnOutcome,
};
use schemars::{JsonSchema, Schema, SchemaGenerator};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Report {
    finding: Finding,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct Finding {
    #[schemars(range(min = 2))]
    #[serde(deserialize_with = "even_line")]
    #[schemars(with = "u32")]
    line: u32,
}

fn even_line<'de, D: Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    let line = u32::deserialize(d)?;
    if line % 2 == 1 {
        return Err(serde::de::Error::custom("expected an even line"));
    }
    Ok(line)
}

#[derive(Debug, Deserialize, JsonSchema)]
#[schemars(schema_with = "external_ref")]
struct External;

fn external_ref(_: &mut SchemaGenerator) -> Schema {
    schemars::json_schema!({"$ref":"file:///unused-schema.json"})
}

fn failure<T: std::fmt::Debug>(outcome: TurnOutcome<T>) -> Result<StructuredOutputError> {
    match outcome {
        TurnOutcome::Failed(error) => error.downcast(),
        other => bail!("expected a structured output failure, got {other:?}"),
    }
}

pub async fn check_text_recovery(session: &Session, id: &str) -> Result<()> {
    let result = session
        .start_typed_tool_recovery::<Report>(id, CancellationToken::new())
        .await
        .wait()
        .await;
    ensure!(matches!(
        failure(result.outcome)?,
        StructuredOutputError::RecoveryMismatch
    ));
    Ok(())
}

pub async fn exercise(session: &Session, workspace: &Path, request: &Value) -> Result<()> {
    let cancel = CancellationToken::new();
    if request["mode"] == "typed-parity" {
        let prompt = request["prompt"].as_str().context("prompt")?;
        let options = obf_agent_runtime::TypedTurnOptions {
            max_output_retries: serde_json::from_value(request["retries"].clone())?,
        };
        let mut handle = session
            .start_typed_turn_with_options::<Report>(prompt, cancel, options)
            .await;
        let mut approvals = 0;
        while let Some(event) = handle.next_event().await {
            match event {
                TurnEvent::PermissionRequested(request) => {
                    approvals += 1;
                    handle
                        .reply(&request.request_id, PermissionReply::Once)
                        .await?;
                }
                TurnEvent::TextDelta { text, .. } if text == "cancel-now" => handle.cancel(),
                _ => {}
            }
        }
        let result = handle.wait().await;
        let (status, line) = match result.outcome {
            TurnOutcome::Completed(report) => ("completed", Some(report.finding.line)),
            TurnOutcome::Failed(_) => ("failed", None),
            TurnOutcome::Cancelled => ("cancelled", None),
            other => bail!("unexpected outcome {other:?}"),
        };
        println!(
            "{}",
            serde_json::json!({"status":status,"line":line,"approvals":approvals,
            "total":result.usage.map(|u|u.total_tokens),"turn":result.turn_id})
        );
        return Ok(());
    }
    if request["mode"] == "typed-suite" {
        let invalid = session
            .run_typed::<External>("external ref", cancel.clone())
            .await;
        ensure!(matches!(
            failure(invalid.outcome)?,
            StructuredOutputError::InvalidSchema(_)
        ));
        for prompt in [
            "invalid-json",
            "schema-mismatch",
            "decode-error",
            "duplicate-field",
            "partial",
        ] {
            let result = session.run_typed::<Report>(prompt, cancel.clone()).await;
            let error = failure(result.outcome)?;
            ensure!(matches!(
                (prompt, error),
                ("invalid-json", StructuredOutputError::InvalidJson(_))
                    | (
                        "schema-mismatch",
                        StructuredOutputError::SchemaMismatch { .. }
                    )
                    | (
                        "decode-error" | "duplicate-field",
                        StructuredOutputError::Decode(_)
                    )
                    | ("partial", StructuredOutputError::Incomplete(_))
            ));
        }
        let result = session.run_typed::<Report>("valid", cancel.clone()).await;
        ensure!(
            matches!(result.outcome, TurnOutcome::Completed(report) if report.finding.line == 4)
        );
        ensure!(session.run("plain", cancel).await? == "plain reply");
        println!("{}", session.id());
        return Ok(());
    }

    let cut = request["cut"].as_str();
    let interrupted = session.tool_recovery().await?;
    let mut handle = if let Some(recovery) = &interrupted {
        let id = &recovery.turn_id;
        let text = session
            .start_tool_recovery(id, cancel.clone())
            .await
            .wait()
            .await;
        ensure!(matches!(
            failure(text.outcome)?,
            StructuredOutputError::RecoveryMismatch
        ));
        let wrong = session
            .start_typed_tool_recovery::<u32>(id, cancel.clone())
            .await
            .wait()
            .await;
        ensure!(matches!(
            failure(wrong.outcome)?,
            StructuredOutputError::RecoveryMismatch
        ));
        if let Some(call) = &recovery.reconciliation_required {
            let unknown = session
                .start_typed_tool_recovery::<Report>(id, cancel.clone())
                .await
                .wait()
                .await;
            ensure!(matches!(unknown.outcome, TurnOutcome::OutcomeUnknown(_)));
            let ticket = request["ticket"].as_str().context("ticket")?;
            ensure!(
                std::fs::read_to_string(workspace.join("ticket-log"))?
                    == format!("{} {ticket}\n", call.tool_call_id)
            );
            session
                .reconcile_tool_result(call, Value::String(format!("recorded {ticket}")), false)
                .await?;
        }
        session
            .start_typed_tool_recovery::<Report>(id, cancel)
            .await
    } else {
        ensure!(request["mode"] == "typed-crash");
        session
            .start_typed_turn_with_options::<Report>(
                "typed-batch",
                cancel,
                obf_agent_runtime::TypedTurnOptions {
                    max_output_retries: u32::from(cut == Some("saved")),
                },
            )
            .await
    };
    let mut approvals = 0;
    while let Some(event) = handle.next_event().await {
        if let TurnEvent::PermissionRequested(req) = event {
            approvals += 1;
            if cut == Some("awaiting") {
                std::process::exit(86);
            }
            handle.reply(&req.request_id, PermissionReply::Once).await?;
        }
    }
    let result = handle.wait().await;
    let recovery = interrupted.context("expected process termination during initial run")?;
    ensure!(result.turn_id == recovery.turn_id && result.session_id == session.id());
    ensure!(
        result.usage.context("missing usage")?.total_tokens
            == if request["mode"] == "typed-recover-correct" {
                33
            } else {
                22
            }
    );
    ensure!(matches!(result.outcome, TurnOutcome::Completed(report) if report.finding.line == 4));
    ensure!(session.tool_recovery().await?.is_none());
    println!("{approvals}");
    Ok(())
}
