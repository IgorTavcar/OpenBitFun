use super::{classify_http_status, normalize_results, post_keyed_search, validate_search_request};
use async_trait::async_trait;
use openbitfun_runtime_ports::{
    WebSearchError, WebSearchErrorKind, WebSearchProvider, WebSearchProviderId, WebSearchRequest,
    WebSearchResponse, WebSearchResult,
};
use serde::Deserialize;
use serde_json::json;

pub struct ParallelSearchProvider {
    api_key: String,
    endpoint: String,
}

impl ParallelSearchProvider {
    pub const ID: &'static str = "parallel";

    pub fn new(api_key: String) -> Self {
        Self {
            api_key,
            endpoint: "https://api.parallel.ai/v1/search".into(),
        }
    }

    #[cfg(test)]
    pub(super) fn with_endpoint(api_key: &str, endpoint: String) -> Self {
        Self {
            api_key: api_key.into(),
            endpoint,
        }
    }
}

#[derive(Deserialize)]
struct SearchResponse {
    results: Vec<SearchResult>,
}

#[derive(Deserialize)]
struct SearchResult {
    title: Option<String>,
    url: String,
    publish_date: Option<String>,
}

#[async_trait]
impl WebSearchProvider for ParallelSearchProvider {
    fn id(&self) -> WebSearchProviderId {
        WebSearchProviderId::new(Self::ID)
    }

    async fn search(&self, request: WebSearchRequest) -> Result<WebSearchResponse, WebSearchError> {
        let provider = self.id();
        validate_search_request(provider.clone(), &request)?;
        let payload = json!({
            "mode": "fast",
            "search_queries": [request.query],
            "advanced_settings": { "max_results": request.max_results },
        });
        let (status, headers, body) =
            post_keyed_search(&provider, &self.endpoint, &self.api_key, &payload).await?;
        if !status.is_success() {
            return Err(classify_http_status(provider, status, &headers, &body));
        }
        let response: SearchResponse = serde_json::from_slice(&body).map_err(|error| {
            WebSearchError::new(
                provider.clone(),
                WebSearchErrorKind::InvalidResponse,
                format!("Failed to parse Parallel Search response: {error}"),
            )
        })?;
        let results = response
            .results
            .into_iter()
            .map(|item| WebSearchResult {
                title: item.title.unwrap_or_default(),
                url: item.url,
                published_at: item.publish_date,
                author: None,
            })
            .collect();
        let results = normalize_results(provider.clone(), results, request.max_results)?;
        Ok(WebSearchResponse { provider, results })
    }
}
