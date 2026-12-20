use super::{
    bounded_error_message, classify_http_status, normalize_results, post_keyed_search,
    validate_search_request,
};
use async_trait::async_trait;
use openbitfun_runtime_ports::{
    WebSearchError, WebSearchErrorKind, WebSearchProvider, WebSearchProviderId, WebSearchRequest,
    WebSearchResponse, WebSearchResult,
};
use reqwest::StatusCode;
use serde::Deserialize;
use serde_json::json;

pub struct OctenSearchProvider {
    api_key: String,
    endpoint: String,
}

impl OctenSearchProvider {
    pub const ID: &'static str = "octen";

    pub fn new(api_key: String) -> Self {
        Self {
            api_key,
            endpoint: "https://api.octen.ai/search".into(),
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
    code: u32,
    msg: Option<String>,
    request_id: Option<String>,
    data: Option<SearchData>,
}

#[derive(Deserialize)]
struct SearchData {
    results: Vec<SearchResult>,
}

#[derive(Deserialize)]
struct SearchResult {
    title: String,
    url: String,
    time_published: Option<String>,
    authors: Option<String>,
}

#[async_trait]
impl WebSearchProvider for OctenSearchProvider {
    fn id(&self) -> WebSearchProviderId {
        WebSearchProviderId::new(Self::ID)
    }

    async fn search(&self, request: WebSearchRequest) -> Result<WebSearchResponse, WebSearchError> {
        let provider = self.id();
        validate_search_request(provider.clone(), &request)?;
        if request.query.chars().count() > 500 {
            return Err(WebSearchError::new(
                provider,
                WebSearchErrorKind::InvalidRequest,
                "Octen Search query must contain at most 500 Unicode characters",
            ));
        }
        let payload = json!({
            "query": request.query,
            "count": request.max_results,
            "highlight": { "enable": false },
            "full_content": { "enable": false },
        });
        let (status, headers, body) =
            post_keyed_search(&provider, &self.endpoint, &self.api_key, &payload).await?;
        let response = serde_json::from_slice::<SearchResponse>(&body);
        if !status.is_success() {
            let mut error = classify_http_status(provider, status, &headers, &body);
            if status == StatusCode::FORBIDDEN {
                error.kind = WebSearchErrorKind::QuotaExhausted;
            }
            if let Ok(response) = response {
                if let Some(message) = response.msg {
                    error.message = bounded_error_message(&message);
                }
                error.request_id = response.request_id;
            }
            return Err(error);
        }
        let response = response.map_err(|error| {
            WebSearchError::new(
                provider.clone(),
                WebSearchErrorKind::InvalidResponse,
                format!("Failed to parse Octen Search response: {error}"),
            )
        })?;
        if response.code != 0 {
            let message = response.msg.as_deref().unwrap_or("Unknown provider error");
            return Err(WebSearchError::new(
                provider,
                WebSearchErrorKind::InvalidResponse,
                format!(
                    "Octen Search error {}: {}",
                    response.code,
                    bounded_error_message(message)
                ),
            )
            .with_request_id(response.request_id));
        }
        let data = response.data.ok_or_else(|| {
            WebSearchError::new(
                provider.clone(),
                WebSearchErrorKind::InvalidResponse,
                "Octen Search response is missing data",
            )
            .with_request_id(response.request_id.clone())
        })?;
        let results = data
            .results
            .into_iter()
            .map(|item| WebSearchResult {
                title: item.title,
                url: item.url,
                published_at: item.time_published,
                author: item.authors,
            })
            .collect();
        let results = normalize_results(provider.clone(), results, request.max_results)
            .map_err(|error| error.with_request_id(response.request_id))?;
        Ok(WebSearchResponse { provider, results })
    }
}
