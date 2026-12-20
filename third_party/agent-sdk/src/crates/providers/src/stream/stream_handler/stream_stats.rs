use crate::stream::types::unified::{UnifiedResponse, UnifiedTokenUsage};
use log::{debug, trace};
use std::collections::BTreeMap;
use std::time::Instant;

#[derive(Debug)]
pub(super) struct StreamStats {
    provider: &'static str,
    started_at: Instant,
    first_event_at: Option<Instant>,
    total_sse_events: usize,
    total_unified_responses: usize,
    last_usage: Option<UnifiedTokenUsage>,
    counters: Option<BTreeMap<&'static str, usize>>,
}

impl StreamStats {
    pub(super) fn new(provider: &'static str) -> Self {
        Self {
            provider,
            started_at: Instant::now(),
            first_event_at: None,
            total_sse_events: 0,
            total_unified_responses: 0,
            last_usage: None,
            counters: log::log_enabled!(target: "ai::stream_stats", log::Level::Trace)
                .then(BTreeMap::new),
        }
    }

    pub(super) fn record_sse_event(&mut self) {
        self.first_event_at.get_or_insert_with(Instant::now);
        self.total_sse_events += 1;
    }

    pub(super) fn increment(&mut self, label: &'static str) {
        if let Some(counters) = &mut self.counters {
            *counters.entry(label).or_default() += 1;
        }
    }

    pub(super) fn record_unified_response(&mut self, response: &UnifiedResponse) {
        self.total_unified_responses += 1;

        if let Some(usage) = response.usage.as_ref() {
            self.last_usage = Some(usage.clone());
        }
        if self.counters.is_none() {
            return;
        }
        let mut classified = false;

        if response.text.is_some() {
            self.increment("out:text");
            classified = true;
        }
        if response.reasoning_content.is_some() {
            self.increment("out:reasoning");
            classified = true;
        }
        if response.tool_call.is_some() {
            self.increment("out:tool_call");
            classified = true;
        }
        if response.usage.is_some() {
            self.increment("out:usage");
            classified = true;
        }
        if response.finish_reason.is_some() {
            self.increment("out:finish_reason");
            classified = true;
        }
        if response.thinking_signature.is_some() {
            self.increment("out:thinking_signature");
            classified = true;
        }
        if response.provider_metadata.is_some() {
            self.increment("out:provider_metadata");
            classified = true;
        }

        if !classified {
            self.increment("out:other");
        }
    }

    pub(super) fn log_summary(&self, reason: &str) {
        debug!(
            target: "ai::stream_stats",
            "{} stream ended: reason={}, sse_events={}, responses={}, first_event_ms={:?}, duration_ms={}, input_tokens={:?}, output_tokens={:?}",
            self.provider,
            reason,
            self.total_sse_events,
            self.total_unified_responses,
            self.first_event_at.map(|first| first.duration_since(self.started_at).as_millis()),
            self.started_at.elapsed().as_millis(),
            self.last_usage.as_ref().map(|usage| usage.prompt_token_count),
            self.last_usage.as_ref().map(|usage| usage.candidates_token_count)
        );
        if let Some(counters) = &self.counters {
            trace!(target: "ai::stream_stats", "{} stream counters: {:?}", self.provider, counters);
        }
    }
}
