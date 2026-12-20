//! Token usage tracking service
//!
//! Tracks and persists token consumption statistics per model, session, and turn.

mod activity;
mod service;
mod statistics;
mod subscriber;

pub use activity::{UsageActivityReport, UsageActivityReportRequest};
pub use openbitfun_services_core::token_usage::types;
pub use openbitfun_services_core::token_usage::{
    aggregate_statistics, ModelTokenStats, SessionTokenStats, TimeRange, TokenUsageActivity,
    TokenUsageActivityRequest, TokenUsageQuery, TokenUsageRecord, TokenUsageStatisticsRequest,
    TokenUsageSummary, UsageActivityDay, UsageActivityMonthHeader, UsageAttribution,
    UsageAttributionStatus, UsageDimensionAttribution, UsageGranularity, UsageStatistics,
    UsageStatisticsEntry, UsageStatisticsFilter, UsageStatisticsFilterKind, UsageTrendPoint,
};
pub use service::{
    get_global_token_usage_service, set_global_token_usage_service, TokenUsageService,
};
pub use statistics::UsageAttributionResolver;
pub use subscriber::TokenUsageSubscriber;
