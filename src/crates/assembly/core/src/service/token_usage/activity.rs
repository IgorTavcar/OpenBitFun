//! Optional breakdown for the same device, records and local days as the calendar.
use super::{
    TimeRange, TokenUsageActivity, TokenUsageActivityRequest, TokenUsageQuery, TokenUsageRecord,
    TokenUsageService, UsageAttributionResolver, UsageGranularity, UsageStatisticsEntry,
};
use openbitfun_services_core::token_usage::{
    aggregate_statistics_with_time_zone, build_usage_activity, ActivityWindow,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageActivityReportRequest {
    #[serde(flatten)]
    window: TokenUsageActivityRequest,
    #[serde(default)]
    include_statistics: bool,
}

#[derive(Debug, Serialize)]
pub struct UsageActivityReport {
    #[serde(flatten)]
    activity: TokenUsageActivity,
    #[serde(skip_serializing_if = "Option::is_none")]
    statistics: Option<ActivityStatistics>,
}

// Keep the activity response aggregate-only. In particular, do not include
// account identifiers or the request/session context of recent attempts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActivityStatistics {
    total_requests: u32,
    unknown_usage_requests: u32,
    failed_requests: u32,
    total_input_tokens: u64,
    total_output_tokens: u64,
    total_cached_tokens: u64,
    total_cache_write_tokens: u64,
    total_cache_reported_input_tokens: u64,
    by_model: Vec<UsageStatisticsEntry>,
    by_group: Vec<UsageStatisticsEntry>,
    by_endpoint: Vec<UsageStatisticsEntry>,
}

impl TokenUsageService {
    pub async fn get_activity_report(
        &self,
        request: UsageActivityReportRequest,
    ) -> anyhow::Result<UsageActivityReport> {
        if !request.include_statistics {
            return Ok(UsageActivityReport {
                activity: self.get_activity(request.window).await?,
                statistics: None,
            });
        }

        let window = request
            .window
            .window_at(chrono::Utc::now())
            .map_err(anyhow::Error::msg)?;
        let (start, end) = window.utc_bounds().map_err(anyhow::Error::msg)?;
        let records = self
            .query_records(TokenUsageQuery {
                model_id: None,
                session_id: None,
                time_range: TimeRange::Custom { start, end },
                time_zone: Some(window.time_zone.name().to_string()),
                limit: None,
                offset: None,
                include_subagent: request.window.include_subagent,
            })
            .await?;
        Ok(activity_report(
            records,
            window,
            &Self::usage_resolver().await?,
        ))
    }
}

fn activity_report(
    mut records: Vec<TokenUsageRecord>,
    window: ActivityWindow,
    resolver: &UsageAttributionResolver,
) -> UsageActivityReport {
    let stats = aggregate_statistics_with_time_zone(
        &records,
        UsageGranularity::Day,
        Some(window.time_zone.name()),
        |record| resolver.attribute(record),
    );
    // Unknown attempts count as requests but must not shade a day or add tokens.
    if stats.unknown_usage_requests > 0 {
        records.retain(TokenUsageRecord::usage_is_known);
    }
    UsageActivityReport {
        activity: build_usage_activity(&records, window),
        statistics: Some(ActivityStatistics {
            total_requests: stats.total_requests,
            unknown_usage_requests: stats.unknown_usage_requests,
            failed_requests: stats.failed_requests,
            total_input_tokens: stats.total_input_tokens,
            total_output_tokens: stats.total_output_tokens,
            total_cached_tokens: stats.total_cached_tokens,
            total_cache_write_tokens: stats.total_cache_write_tokens,
            total_cache_reported_input_tokens: stats.total_cache_reported_input_tokens,
            by_model: stats.by_model,
            by_group: stats.by_group,
            by_endpoint: stats.by_endpoint,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn old_activity_request_and_response_round_trip_without_statistics() {
        let original = json!({"timeZone":"Asia/Shanghai", "months":6});
        let request: UsageActivityReportRequest = serde_json::from_value(original).unwrap();
        assert!(!request.include_statistics);
        assert!(request.window.include_subagent);
        let window = request.window.window_at(chrono::Utc::now()).unwrap();
        let activity = build_usage_activity(&[], window);
        let payload = serde_json::to_value(UsageActivityReport {
            activity: activity.clone(),
            statistics: None,
        })
        .unwrap();
        assert_eq!(payload, serde_json::to_value(&activity).unwrap());
        assert_eq!(
            serde_json::from_value::<TokenUsageActivity>(payload).unwrap(),
            activity
        );
    }

    #[test]
    fn calendar_and_breakdown_share_the_same_window_and_hide_attempts() {
        let request: UsageActivityReportRequest = serde_json::from_value(json!({
            "months": 6, "timeZone": "Asia/Shanghai", "includeSubagent": false, "includeStatistics": true
        })).unwrap();
        assert!(request.include_statistics);
        assert!(!request.window.include_subagent);
        let window = request
            .window
            .window_at("2026-12-12T10:00:00Z".parse().unwrap())
            .unwrap();
        let (start, end) = window.utc_bounds().unwrap();
        assert_eq!(start.to_rfc3339(), "2026-06-12T16:00:00+00:00");
        let records = [start, end - chrono::Duration::seconds(1)]
            .into_iter()
            .map(|timestamp| TokenUsageRecord {
                model_config_id: "model".into(),
                effective_model_name: "test".into(),
                session_id: "private-session".into(),
                turn_id: "turn".into(),
                timestamp,
                input_tokens: 10,
                output_tokens: 4,
                total_tokens: 14,
                cached_tokens: 2,
                cached_tokens_available: true,
                cache_write_tokens: 0,
                token_details: None,
                is_subagent: false,
            })
            .collect();
        let report = activity_report(records, window, &UsageAttributionResolver::default());
        let payload = serde_json::to_value(report).unwrap();
        let stats = &payload["statistics"];
        assert_eq!(stats["totalRequests"], 2);
        assert_eq!(stats["totalInputTokens"], 20);
        assert_eq!(stats["totalOutputTokens"], 8);
        assert_eq!(stats["totalCachedTokens"], 4);
        assert_eq!(stats["byModel"][0]["tokens"], 28);
        assert!(stats.get("recentAttempts").is_none());
        assert!(stats.get("byAccount").is_none());
        let grid = serde_json::from_value::<TokenUsageActivity>(payload).unwrap();
        assert_eq!(grid.active_days, 2);
        assert_eq!(grid.total_tokens, 28);
    }
}
