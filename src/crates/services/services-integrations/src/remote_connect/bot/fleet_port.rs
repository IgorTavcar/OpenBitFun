//! Fleet read/call/deliver port for running IM bots (`command_router`,
//! `bot_channel_run_turn`, and proactive cross-device delivery).
//!
//! Runtime hosts (Desktop and CLI daemon) install an implementation backed by
//! their `FleetHost`, so every runtime device in the account can read live
//! device topology (`fleet_navigator`), account-wide model catalogs
//! (`fleet_models`), account-wide bot bindings (`fleet_bots`), and push
//! messages directly to any account-level IM channel (`fleet_bot_deliver`).

use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use openbitfun_product_domains::fleet::{
    BotChannelDeliverRequest, BotChannelDeliverResponse, FleetBotsResponse, FleetModels,
    FleetNavigator,
};
use serde_json::Value;

#[async_trait]
pub trait BotFleetPort: Send + Sync {
    async fn local_device_id(&self) -> Option<String>;

    async fn navigator(&self) -> Option<FleetNavigator>;

    async fn models(&self, target_device_id: Option<&str>) -> Option<FleetModels>;

    async fn bots(&self) -> Option<FleetBotsResponse>;

    async fn deliver_to_channel(
        &self,
        request: BotChannelDeliverRequest,
    ) -> Result<BotChannelDeliverResponse, String>;

    async fn call_fleet(
        &self,
        target_device_id: &str,
        command: &str,
        args: Value,
    ) -> Result<Value, String>;
}

static PORT: RwLock<Option<Arc<dyn BotFleetPort>>> = RwLock::new(None);

/// Installs the process-wide Fleet port for IM bots (Desktop & CLI startup).
pub fn install_bot_fleet_port(port: Arc<dyn BotFleetPort>) {
    *PORT
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(port);
}

/// Returns the installed Fleet port, if any.
pub fn bot_fleet_port() -> Option<Arc<dyn BotFleetPort>> {
    PORT.read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}
