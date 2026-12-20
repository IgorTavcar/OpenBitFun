//! Distributed IM bot channel host commands (`fleet_bots_v1`) for the CLI Peer Host.
//!
//! Mirrors the Desktop `bot_channel_*` handlers so Desktop, Browser, Phone, and
//! other CLI devices can bind, control, unbind, or live-migrate IM bot channels
//! hosted on this CLI daemon over OBP Link.

use std::sync::Arc;

use openbitfun_core::service::remote_connect::{
    bot,
    control::{
        BotChannelActionRequest, BotChannelConnectRequest, BotChannelConnectResponse,
        BotChannelImportHandoffRequest, BotChannelSetVerboseRequest, BotChannelSetVerboseResponse,
        BotChannelStatusResponse, BotChannelWeixinQrPollRequest, BotChannelWeixinQrStartResponse,
        RemoteBotControl,
    },
};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::peer_host::args::request_value;

const DAEMON_REQUIRED_ERROR: &str =
    "daemon_required: Start 'openbitfun daemon' on this CLI host to host or manage IM bot listeners";

fn parse<T: DeserializeOwned>(args: &Value) -> Result<T, String> {
    serde_json::from_value(request_value(args).clone())
        .map_err(|error| format!("Invalid bot channel request: {error}"))
}

fn to_value<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

fn daemon_bot_control() -> Result<
    (
        Arc<crate::remote_control::CliRemoteControlHost>,
        Arc<RemoteBotControl>,
    ),
    String,
> {
    let host =
        crate::remote_control::daemon_host().ok_or_else(|| DAEMON_REQUIRED_ERROR.to_string())?;
    let control = host.bot_control();
    Ok((host, control))
}

pub(crate) async fn dispatch(command: &str, args: &Value) -> Result<Value, String> {
    match command {
        "bot_channel_status" => bot_channel_status().await,
        "bot_channel_connect" => bot_channel_connect(args).await,
        "bot_channel_deliver" => bot_channel_deliver(args).await,
        "bot_channel_start" => bot_channel_start(args).await,
        "bot_channel_stop" => bot_channel_stop(args).await,
        "bot_channel_unbind" => bot_channel_unbind(args).await,
        "bot_channel_set_verbose" => bot_channel_set_verbose(args).await,
        "bot_channel_weixin_qr_start" => bot_channel_weixin_qr_start().await,
        "bot_channel_weixin_qr_poll" => bot_channel_weixin_qr_poll(args).await,
        "bot_channel_export_handoff" => bot_channel_export_handoff(args).await,
        "bot_channel_import_handoff" => bot_channel_import_handoff(args).await,
        "bot_channel_run_turn" => bot_channel_run_turn(args).await,
        other => Err(format!("Unsupported bot channel command: {other}")),
    }
}

async fn bot_channel_status() -> Result<Value, String> {
    let channels = openbitfun_core::service::remote_connect::control::bot_digest_snapshot().await;
    let verbose_mode = bot::load_bot_persistence().verbose_mode;
    to_value(BotChannelStatusResponse {
        channels,
        verbose_mode,
    })
}

async fn bot_channel_connect(args: &Value) -> Result<Value, String> {
    let request: BotChannelConnectRequest = parse(args)?;
    let (host, control) = daemon_bot_control()?;
    let _ = host
        .ensure_bot_account()
        .await
        .map_err(|error| error.to_string())?;
    let config = request
        .into_bot_config()
        .map_err(|error| error.to_string())?;
    let bot_type = config.bot_type().to_string();
    let result = control
        .connect_channel(config)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    let channel = control
        .channel_snapshot(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    to_value(BotChannelConnectResponse {
        bot_type,
        pairing_code: result.bot_pairing_code,
        bot_link: result.bot_link,
        channel,
    })
}

async fn bot_channel_start(args: &Value) -> Result<Value, String> {
    let request: BotChannelActionRequest = parse(args)?;
    let (host, control) = daemon_bot_control()?;
    let _ = host
        .ensure_bot_account()
        .await
        .map_err(|error| error.to_string())?;
    let bot_type = request.bot_type.trim().to_ascii_lowercase();
    let _ = control
        .start_connection(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    let channel = control
        .channel_snapshot(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    to_value(channel)
}

async fn bot_channel_stop(args: &Value) -> Result<Value, String> {
    let request: BotChannelActionRequest = parse(args)?;
    let (_host, control) = daemon_bot_control()?;
    let bot_type = request.bot_type.trim().to_ascii_lowercase();
    control
        .stop(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    let channel = control
        .channel_snapshot(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    to_value(channel)
}

async fn bot_channel_unbind(args: &Value) -> Result<Value, String> {
    let request: BotChannelActionRequest = parse(args)?;
    let (_host, control) = daemon_bot_control()?;
    let bot_type = request.bot_type.trim().to_ascii_lowercase();
    control
        .unbind(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    let channel = control
        .channel_snapshot(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    to_value(channel)
}

async fn bot_channel_set_verbose(args: &Value) -> Result<Value, String> {
    let request: BotChannelSetVerboseRequest = parse(args)?;
    let verbose = if let Some(host) = crate::remote_control::daemon_host() {
        host.bot_control()
            .set_verbose_mode(request.verbose)
            .await
            .map_err(|error| error.to_string())?
    } else {
        bot::try_update_bot_persistence(|data| data.verbose_mode = request.verbose)
            .map_err(|error| error.to_string())?;
        openbitfun_core::service::remote_connect::control::notify_bot_state_changed();
        request.verbose
    };
    crate::fleet_host::refresh_local_now().await;
    to_value(BotChannelSetVerboseResponse { verbose })
}

async fn bot_channel_weixin_qr_start() -> Result<Value, String> {
    let (host, control) = daemon_bot_control()?;
    let _ = host
        .ensure_bot_account()
        .await
        .map_err(|error| error.to_string())?;
    let response = control
        .weixin_qr_start_for_ui()
        .await
        .map_err(|error| error.to_string())?;
    to_value(BotChannelWeixinQrStartResponse {
        session_key: response.session_key,
        qr_image_url: response.qr_image_url,
        message: response.message,
    })
}

async fn bot_channel_weixin_qr_poll(args: &Value) -> Result<Value, String> {
    let request: BotChannelWeixinQrPollRequest = parse(args)?;
    let (host, control) = daemon_bot_control()?;
    let _ = host
        .ensure_bot_account()
        .await
        .map_err(|error| error.to_string())?;
    let result = control
        .weixin_qr_poll_for_ui(&request.session_key, request.verify_code)
        .await
        .map_err(|error| error.to_string())?;
    if result.status == "confirmed" {
        crate::fleet_host::refresh_local_now().await;
    }
    to_value(result)
}

async fn bot_channel_export_handoff(args: &Value) -> Result<Value, String> {
    let request: BotChannelActionRequest = parse(args)?;
    let (_host, control) = daemon_bot_control()?;
    let bot_type = request.bot_type.trim().to_ascii_lowercase();
    let bundle = control
        .export_handoff(&bot_type)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    to_value(bundle)
}

async fn bot_channel_import_handoff(args: &Value) -> Result<Value, String> {
    let request: BotChannelImportHandoffRequest = parse(args)?;
    let (host, control) = daemon_bot_control()?;
    let _ = host
        .ensure_bot_account()
        .await
        .map_err(|error| error.to_string())?;
    let channel = control
        .import_handoff(request.bundle)
        .await
        .map_err(|error| error.to_string())?;
    crate::fleet_host::refresh_local_now().await;
    to_value(channel)
}

async fn bot_channel_deliver(args: &Value) -> Result<Value, String> {
    let request: openbitfun_product_domains::fleet::BotChannelDeliverRequest = parse(args)?;
    let (_host, control) = daemon_bot_control()?;
    let response = control
        .deliver_channel(request)
        .await
        .map_err(|error| error.to_string())?;
    to_value(response)
}

async fn bot_channel_run_turn(args: &Value) -> Result<Value, String> {
    let request: openbitfun_product_domains::fleet::BotChannelRunTurnRequest = parse(args)?;
    let response = bot::command_router::run_bot_channel_turn(request).await?;
    to_value(response)
}
