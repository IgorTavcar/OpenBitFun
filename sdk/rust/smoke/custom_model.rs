//! External consumer with the built-in model transports disabled.
mod turn_handle;

use anyhow::Result;

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct TicketArgs {
    ticket: String,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let root = std::env::current_dir()?;
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace)?;
    turn_handle::exercise(&workspace, &root.join("data")).await
}
