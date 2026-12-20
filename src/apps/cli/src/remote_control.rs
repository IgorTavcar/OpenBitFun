//! CLI adapters for the shared Remote Connect owner and ProductControl tool.
//!
//! The daemon owns bot listeners. Interactive, Shared and headless Agent
//! processes use its authenticated local management endpoint instead of
//! polling providers. Other devices control this host over OpenBitFun Link
//! (`crate::obp_host`) while remote control is on; there is no Mobile Web or
//! relay transport to start or stop here.

use std::sync::{Arc, OnceLock, Weak};

use anyhow::{anyhow, Result};
use openbitfun_core::agentic::tools::openbitfun_control_config::global_shared_product_control_executor;
use openbitfun_core::agentic::tools::openbitfun_control_host::set_openbitfun_control_port;
use openbitfun_core::service::remote_connect::{
    bot,
    control::{RemoteBotControl, RemoteConnectServiceHolder},
    device, AccountClient, DeviceIdentity, RemoteConnectConfig, RemoteConnectService,
};
use openbitfun_product_domains::detached_dispatch_control::{
    DetachedDispatchControlRequest, DETACHED_DISPATCH_CONTROL_PROVIDER,
};
use openbitfun_product_domains::fleet_control::{
    FleetControlRequest, FLEET_CONTROL_CAPABILITY, FLEET_CONTROL_PROVIDER,
};
use openbitfun_product_domains::product_capability_ops::{
    is_capability_op_provider, lookup_capability_op, ProductCapabilityOpRequest,
};
use openbitfun_product_domains::product_control::{
    capability, discover, validate_operation_arguments, ProductCapabilityOperationHandler,
    ProductControlAction, ProductControlDeliveryProfile, ProductControlFuture, ProductControlPort,
    ProductControlRequest,
};
use openbitfun_product_domains::remote_control::{RemoteControlRequest, REMOTE_CONTROL_PROVIDER};
use serde_json::{json, Value};
use tokio::sync::{Mutex, RwLock};

use crate::runtime::CliRuntimeContext;

static DAEMON_HOST: OnceLock<Arc<CliRemoteControlHost>> = OnceLock::new();

pub(crate) fn daemon_host() -> Option<Arc<CliRemoteControlHost>> {
    DAEMON_HOST.get().cloned()
}

pub(crate) fn install(runtime: &Arc<CliRuntimeContext>, profile: crate::BootstrapProfile) {
    set_openbitfun_control_port(Arc::new(CliProductControlPort {
        runtime: Arc::downgrade(runtime),
        dispatch_worker: matches!(profile, crate::BootstrapProfile::Detached),
    }));
}

pub(crate) async fn activate_daemon(
    runtime: &Arc<CliRuntimeContext>,
) -> Result<Arc<CliRemoteControlHost>> {
    let host = CliRemoteControlHost::new(runtime)?;
    DAEMON_HOST
        .set(host.clone())
        .map_err(|_| anyhow!("CLI Remote Connect daemon owner is already installed"))?;
    let account = Arc::downgrade(runtime.account_runtime());
    bot::set_delegated_identity_provider(move || {
        let account = account.clone();
        async move {
            let account = account.upgrade()?;
            let generation = account.account_context_generation();
            let (session, relay_url) = account
                .read_account_context_for_generation(generation)
                .await
                .ok()?;
            let delegated = AccountClient::new()
                .delegate_token(&relay_url, &session)
                .await
                .ok()?;
            account.account_context_is_current(generation).then_some((
                relay_url,
                openbitfun_core::service::remote_connect::AccountSession::new(
                    delegated.token,
                    delegated.user_id,
                    delegated.device_secret,
                ),
            ))
        }
    });
    runtime.account_routing().monitor_remote_control();
    let info = runtime.account_runtime().account_info().await?;
    if let Err(error) = host.bots.restore(&info.user_id).await {
        tracing::warn!("Daemon bot restore is unavailable: {error}");
    }
    Ok(host)
}

pub(crate) async fn retire_daemon_account() {
    if let Some(host) = daemon_host() {
        host.shutdown().await;
    }
}

pub(crate) struct CliRemoteControlHost {
    runtime: Weak<CliRuntimeContext>,
    service: RemoteConnectServiceHolder,
    bots: Arc<RemoteBotControl>,
    routing_operation: Mutex<()>,
    routing_error: RwLock<Option<String>>,
    shutdown_requested: tokio::sync::Notify,
}

impl CliRemoteControlHost {
    fn new(runtime: &Arc<CliRuntimeContext>) -> Result<Arc<Self>> {
        let service = Arc::new(RwLock::new(Some(RemoteConnectService::new(
            RemoteConnectConfig::default(),
        )?)));
        let bots = Arc::new(RemoteBotControl::new(service.clone()));
        openbitfun_core::service::remote_connect::control::install_global_bot_control(Arc::clone(
            &bots,
        ));
        openbitfun_core::service::remote_connect::control::install_bot_state_observer(Arc::new(
            || {
                crate::fleet_host::notify_digest_changed();
            },
        ));
        Ok(Arc::new(Self {
            runtime: Arc::downgrade(runtime),
            bots,
            service,
            routing_operation: Mutex::new(()),
            routing_error: RwLock::new(None),
            shutdown_requested: tokio::sync::Notify::new(),
        }))
    }

    pub(crate) fn bot_control(&self) -> Arc<RemoteBotControl> {
        Arc::clone(&self.bots)
    }

    pub(crate) async fn ensure_bot_account(&self) -> Result<String> {
        let runtime = self.runtime()?;
        let info = runtime.account_runtime().account_info().await?;
        if let Some(service) = self.service.read().await.as_ref() {
            service.set_bot_account(Some(info.user_id.clone())).await;
        }
        Ok(info.user_id)
    }

    fn runtime(&self) -> Result<Arc<CliRuntimeContext>> {
        self.runtime
            .upgrade()
            .ok_or_else(|| anyhow!("CLI runtime is shutting down"))
    }

    pub(crate) async fn apply_remote_control_permission(&self, allowed: bool) -> Result<()> {
        if allowed {
            let account = self.runtime()?.account_runtime().account_info().await?;
            self.bots.restore(&account.user_id).await?;
            self.reconcile_routing().await?;
        } else {
            self.bots.suspend().await;
        }
        Ok(())
    }

    /// Claims this device for remote control again when the daemon is signed
    /// in, remote control is on and the claim was not held (a failed start).
    pub(crate) async fn reconcile_routing(&self) -> Result<()> {
        let _operation = self.routing_operation.lock().await;
        if !device::remote_control_allowed()? {
            return Ok(());
        }
        let runtime = self.runtime()?;
        if runtime.account_routing().serving_state() != crate::account::DeviceServingState::Stopped
        {
            return Ok(());
        }
        let device = DeviceIdentity::from_current_machine()?;
        let result = runtime
            .account_runtime()
            .restore_device_routing(&device.device_name)
            .await;
        *self.routing_error.write().await = result.as_ref().err().map(ToString::to_string);
        result
    }

    pub(crate) async fn execute_for_account(
        &self,
        request: RemoteControlRequest,
        expected_user: &str,
    ) -> Result<Value> {
        anyhow::ensure!(self.runtime()?.account_runtime().account_info().await?.user_id == expected_user,
            "account_changed: This chat and the daemon have different account identities; reload this chat before managing Remote Connect");
        self.execute(request).await
    }

    pub(crate) async fn execute(&self, request: RemoteControlRequest) -> Result<Value> {
        let runtime = self.runtime()?;
        let account = runtime.account_runtime();
        if !request.is_readonly() {
            let _ = self.ensure_bot_account().await?;
        }
        match request {
            RemoteControlRequest::Status => {
                let mut result = self.bots.status().await?;
                let info = account.account_info().await?;
                result["daemonRunning"] = json!(true);
                result["host"] = json!({"kind":"cli", "deviceId":info.device_id, "deviceName":info.device_name});
                result["link"] = json!({
                    "remoteControlAllowed": device::remote_control_allowed()?,
                    "deviceServing": runtime.account_routing().serving_state().as_str(),
                    "lastError": self.routing_error.read().await.clone(),
                    "host": crate::obp_host::read_status(),
                });
                Ok(result)
            }
            RemoteControlRequest::Start { method, .. } | RemoteControlRequest::Stop { method }
                if method.bot_type().is_none() =>
            {
                Err(anyhow!("unsupported: OpenBitFun 2.0 has no Mobile Web or LAN relay. Other devices of this account control this host over OpenBitFun Link while remote control is on (`openbitfun remote-control on|off`); nothing was started or stopped"))
            }
            other => self.bots.execute(other).await,
        }
    }

    pub(crate) fn request_shutdown(&self) {
        self.shutdown_requested.notify_one();
    }

    pub(crate) async fn wait_for_shutdown_request(&self) {
        self.shutdown_requested.notified().await;
    }

    pub(crate) async fn shutdown(&self) {
        if let Some(service) = self.service.read().await.as_ref() {
            service.set_bot_account(None).await;
        }
    }
}

struct CliProductControlPort {
    runtime: Weak<CliRuntimeContext>,
    /// A detached dispatch worker may observe jobs but not dispatch further.
    dispatch_worker: bool,
}

struct CliCommandDispatcher;

#[async_trait::async_trait]
impl openbitfun_core::service::product_control_providers::LocalCommandDispatcher
    for CliCommandDispatcher
{
    async fn invoke(&self, command: &str, args: Value) -> Result<Value, String> {
        crate::peer_host::handle_obp_call(command, args).await
    }
}

fn targets_remote_device(target: Option<&str>) -> bool {
    target
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .is_some_and(|value| {
            !value.eq_ignore_ascii_case("self") && !value.eq_ignore_ascii_case("local")
        })
}

pub(crate) fn notify_setting_applied(request: &ProductControlRequest, outcome: &mut Value) {
    // Re-read on the executing device. Operation arguments and results can carry
    // private configuration, so never copy them to the controller event stream.
    let published = crate::obp_host::publish_event(
        openbitfun_product_domains::product_control::PRODUCT_CONTROL_APPLIED_EVENT,
        &json!({
            "capabilityId": request.capability_id,
            "optionId": request.option_id,
            "operationId": request.operation_id,
            "changedPaths": outcome.get("changedPaths").and_then(Value::as_array).cloned().unwrap_or_default(),
        }),
    );
    outcome["presentationSync"] =
        json!({ "status": if published { "notified" } else { "notAttached" } });
}

impl ProductControlPort for CliProductControlPort {
    fn invoke<'a>(&'a self, request: ProductControlRequest) -> ProductControlFuture<'a> {
        Box::pin(async move {
            let runtime = self
                .runtime
                .upgrade()
                .ok_or("CLI product host is unavailable")?;
            if targets_remote_device(request.target.as_deref()) {
                if self.dispatch_worker && request.action != ProductControlAction::Get {
                    return Err(
                        "product_control_dispatch_worker_readonly: A detached dispatch worker cannot mutate another device"
                            .into(),
                    );
                }
                let target = request.target.clone();
                return crate::fleet_host::forward_agent_product_control(
                    &runtime,
                    target.as_deref(),
                    request,
                )
                .await;
            }
            match request.action {
                ProductControlAction::List | ProductControlAction::Search => discover(&request),
                ProductControlAction::Get => {
                    let id = request
                        .capability_id
                        .as_deref()
                        .ok_or("capabilityId is required")?;
                    let mut result = global_shared_product_control_executor()
                        .await?
                        .inspect(id, ProductControlDeliveryProfile::Cli)
                        .await?;
                    let cap = capability(id)?;
                    let has_shared_ops = cap.operations.iter().any(|operation| {
                        matches!(
                            &operation.handler,
                            ProductCapabilityOperationHandler::Provider { provider_id, .. }
                                if is_capability_op_provider(provider_id)
                        )
                    });
                    if has_shared_ops {
                        let worker = self.dispatch_worker;
                        let mut any_available = false;
                        result["operationAvailability"] = Value::Object(
                            cap.operations
                                .iter()
                                .map(|operation| {
                                    let status = match &operation.handler {
                                        ProductCapabilityOperationHandler::Provider {
                                            provider_id,
                                            operation_id,
                                        } => match lookup_capability_op(provider_id, operation_id) {
                                            Some((true, _, readonly)) => {
                                                if worker && !readonly {
                                                    json!({"status":"unavailable", "reason":"A detached dispatch worker cannot execute mutating product operations"})
                                                } else {
                                                    any_available = true;
                                                    json!({"status":"available", "owner":"cli-host"})
                                                }
                                            }
                                            Some((false, _, _)) => json!({"status":"unavailable", "reason":"This operation requires the Desktop product host"}),
                                            None => json!({"status":"unavailable", "reason":"CLI has no provider for this operation"}),
                                        },
                                        ProductCapabilityOperationHandler::ProductAction { .. } => {
                                            json!({"status":"unavailable", "reason":"CLI has no live presentation surface"})
                                        }
                                    };
                                    (operation.id.clone(), status)
                                })
                                .collect(),
                        );
                        if any_available {
                            let availability = &mut result["controlAvailability"];
                            availability["status"] = json!("available");
                            availability["adapter"] = json!("cli-host");
                            availability["readBack"] = json!(true);
                            availability["actions"]["execute"] = json!({"status":"available"});
                        }
                    }
                    if id == "feature.detached-dispatch" {
                        let worker = self.dispatch_worker;
                        result["operationAvailability"] = Value::Object(
                            capability(id)?
                                .operations
                                .iter()
                                .map(|operation| {
                                    let status = if worker && operation.id == "submit" {
                                        json!({"status":"unavailable", "reason":"A detached dispatch job cannot dispatch further work"})
                                    } else {
                                        json!({"status":"available", "owner":"cli-host"})
                                    };
                                    (operation.id.clone(), status)
                                })
                                .collect(),
                        );
                        result["controlAvailability"] = json!({"status":"available", "adapter":"cli-host", "readBack":true, "actions":{"execute":{"status":"available"}}});
                    }
                    if id == FLEET_CONTROL_CAPABILITY {
                        let worker = self.dispatch_worker;
                        result["operationAvailability"] = Value::Object(
                            capability(id)?
                                .operations
                                .iter()
                                .map(|operation| {
                                    let status = if worker
                                        && operation.risk
                                            != openbitfun_product_domains::product_control::ProductControlRisk::Read
                                    {
                                        json!({"status":"unavailable", "reason":"A detached dispatch job may inspect the fleet but cannot execute mutating fleet operations"})
                                    } else {
                                        json!({"status":"available", "owner":"cli-host"})
                                    };
                                    (operation.id.clone(), status)
                                })
                                .collect(),
                        );
                        result["controlAvailability"] = json!({"status":"available", "adapter":"cli-host", "readBack":true, "actions":{"execute":{"status":"available"}}});
                    }
                    if id == "feature.remote-connect" {
                        result["operationAvailability"] = Value::Object(
                            capability(id)?
                                .operations
                                .iter()
                                .map(|operation| {
                                    (
                                        operation.id.clone(),
                                        json!({"status":"available", "owner":"cli-daemon"}),
                                    )
                                })
                                .collect(),
                        );
                        result["controlAvailability"] = json!({"status":"available", "adapter":"cli-daemon", "readBack":true, "actions":{"execute":{"status":"available"}}});
                        result["remoteConnect"] = match crate::daemon::control::invoke(
                            &runtime,
                            RemoteControlRequest::Status,
                        )
                        .await
                        {
                            Ok(status) => status,
                            Err(error) => {
                                json!({"status":"unavailable", "reason":error.to_string()})
                            }
                        };
                    }
                    Ok(result)
                }
                ProductControlAction::Configure => {
                    let mut outcome = global_shared_product_control_executor()
                        .await?
                        .configure(&request)
                        .await?;
                    notify_setting_applied(&request, &mut outcome);
                    Ok(outcome)
                }
                ProductControlAction::Open => Err(
                    "product_control_presentation_unavailable: CLI has no presentation surface"
                        .into(),
                ),
                ProductControlAction::Execute => {
                    let capability = capability(
                        request
                            .capability_id
                            .as_deref()
                            .ok_or("capabilityId is required")?,
                    )?;
                    let operation = capability
                        .operations
                        .iter()
                        .find(|op| Some(op.id.as_str()) == request.operation_id.as_deref())
                        .ok_or("Unknown product-control operation")?;
                    validate_operation_arguments(
                        &operation.input_schema,
                        request.arguments.as_ref(),
                    )?;
                    let ProductCapabilityOperationHandler::Provider {
                        provider_id,
                        operation_id,
                    } = &operation.handler
                    else {
                        return Err("product_control_native_operation_unavailable: CLI has no provider for this operation".into());
                    };
                    if provider_id == DETACHED_DISPATCH_CONTROL_PROVIDER {
                        let command = DetachedDispatchControlRequest::from_operation(
                            operation_id,
                            request.arguments.as_ref(),
                        )?;
                        if self.dispatch_worker {
                            command.ensure_allowed_in_dispatch_worker()?;
                        }
                        return crate::dispatch::outbound::execute_for_host(
                            runtime.account_runtime().clone(),
                            command,
                        )
                        .await
                        .map_err(|error| format!("{error:#}"));
                    }
                    if provider_id == FLEET_CONTROL_PROVIDER {
                        let command = FleetControlRequest::from_operation(
                            operation_id,
                            request.arguments.as_ref(),
                        )?;
                        if self.dispatch_worker {
                            command.ensure_allowed_in_dispatch_worker()?;
                        }
                        return crate::fleet_host::execute_agent_fleet_control(&runtime, command)
                            .await;
                    }
                    if is_capability_op_provider(provider_id) {
                        let command = ProductCapabilityOpRequest::from_provider_operation(
                            provider_id,
                            operation_id,
                            request.arguments.as_ref(),
                        )?;
                        if !command.is_cli_available() {
                            return Err(format!(
                                "product_control_native_operation_unavailable: '{provider_id}:{operation_id}' requires the Desktop host and is not available on headless CLI"
                            ));
                        }
                        if self.dispatch_worker {
                            command.ensure_allowed_in_dispatch_worker()?;
                        }
                        crate::peer_host::ensure_peer_host_ready(runtime.as_ref())
                            .await
                            .map_err(|error| format!("CLI host state is unavailable: {error:#}"))?;
                        let notify = capability.kind == openbitfun_product_domains::product_control::ProductCapabilityKind::Setting && !command.is_readonly();
                        let mut result = openbitfun_core::service::product_control_providers::execute_capability_op(
                            &CliCommandDispatcher,
                            command,
                        )
                        .await?;
                        if notify {
                            notify_setting_applied(&request, &mut result);
                        }
                        return Ok(result);
                    }
                    if provider_id != REMOTE_CONTROL_PROVIDER {
                        return Err("product_control_native_operation_unavailable: CLI has no provider for this operation".into());
                    }
                    let command = RemoteControlRequest::from_operation(
                        operation_id,
                        request.arguments.as_ref(),
                    )?;
                    crate::daemon::control::invoke(&runtime, command)
                        .await
                        .map_err(|error| error.to_string())
                }
            }
        })
    }
}

#[cfg(test)]
mod product_control_binding_tests {
    use openbitfun_product_domains::detached_dispatch_control::DETACHED_DISPATCH_CONTROL_PROVIDER;
    use openbitfun_product_domains::fleet_control::FLEET_CONTROL_PROVIDER;
    use openbitfun_product_domains::product_control::{
        ProductCapabilityOperationHandler, ProductControlDeliveryProfile, ProductControlRegistry,
    };
    use openbitfun_product_domains::remote_control::REMOTE_CONTROL_PROVIDER;

    #[test]
    fn every_cli_available_provider_operation_has_a_cli_binding() {
        let registry = ProductControlRegistry::global();
        let catalog = openbitfun_product_domains::product_control::catalog().unwrap();
        for capability in &catalog.capabilities {
            for operation in &capability.operations {
                let ProductCapabilityOperationHandler::Provider {
                    provider_id,
                    operation_id,
                } = &operation.handler
                else {
                    continue;
                };
                let definition = registry
                    .definition(&format!("{}:operation:{}", capability.id, operation.id))
                    .unwrap();
                if definition.availability[&ProductControlDeliveryProfile::Cli].available {
                    assert!(
                        provider_id == REMOTE_CONTROL_PROVIDER
                            || provider_id == DETACHED_DISPATCH_CONTROL_PROVIDER
                            || provider_id == FLEET_CONTROL_PROVIDER
                            || openbitfun_product_domains::product_capability_ops::lookup_capability_op(
                                provider_id,
                                operation_id,
                            )
                            .is_some_and(|(cli, _, _)| cli),
                        "CLI-available provider {provider_id} for {}:{} has no CLI binding",
                        capability.id,
                        operation.id
                    );
                }
            }
        }
    }
}
