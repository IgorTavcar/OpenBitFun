//! Bridge the product command DTOs to the SDK provider.
use openbitfun_ai_adapters::{types::magpie as sdk, ProxyConfig};
use openbitfun_core_types::magpie as product;

pub use openbitfun_ai_adapters::magpie::reasoning_catalog;

pub async fn probe(
    request: product::MagpieProbeRequest,
    proxy: Option<ProxyConfig>,
) -> product::MagpieProbeResult {
    let request = sdk::MagpieProbeRequest {
        base_url: request.base_url,
        api_key: request.api_key,
    };
    let result = openbitfun_ai_adapters::magpie::probe(request, proxy).await;
    use product::MagpieProbeStatus as Status;
    use sdk::MagpieProbeStatus as SdkStatus;
    product::MagpieProbeResult {
        status: match result.status {
            SdkStatus::Ready => Status::Ready,
            SdkStatus::Empty => Status::Empty,
            SdkStatus::Unreachable => Status::Unreachable,
            SdkStatus::AccessDenied => Status::AccessDenied,
            SdkStatus::Unrecognized => Status::Unrecognized,
            SdkStatus::CatalogError => Status::CatalogError,
            SdkStatus::InvalidAddress => Status::InvalidAddress,
        },
        base_url: result.base_url,
        version: result.version,
        models: result
            .models
            .into_iter()
            .map(|m| product::MagpieModel {
                id: m.id,
                display_name: m.display_name,
                owned_by: m.owned_by,
                context_window: m.context_window,
                max_output_tokens: m.max_output_tokens,
                tool_call: m.tool_call,
                reasoning: m.reasoning,
                reasoning_levels: m.reasoning_levels,
                modalities: m.modalities.map(|v| product::MagpieModalities {
                    input: v.input,
                    output: v.output,
                }),
            })
            .collect(),
    }
}
