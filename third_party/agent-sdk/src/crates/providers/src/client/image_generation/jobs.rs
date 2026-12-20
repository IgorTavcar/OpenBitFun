use super::catalog::{self, Protocol};
use super::providers::{array_at, image_url, read_json, with_custom_headers};
use super::{ImageGenerationError, ImageGenerationErrorKind, ImageSource, REQUEST_TIMEOUT_SECS};
use reqwest::{Client, Url};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

pub(super) fn is_async(protocol: Protocol) -> bool {
    matches!(
        protocol,
        Protocol::Flux
            | Protocol::Kling
            | Protocol::Baidu
            | Protocol::Fal
            | Protocol::Replicate
            | Protocol::Leonardo
            | Protocol::Adobe
    )
}

struct Job {
    id: String,
    status: Url,
    result: Option<Url>,
}

fn field<'a>(value: &'a Value, path: &str) -> Result<&'a str, ImageGenerationError> {
    value
        .pointer(path)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ImageGenerationError::new(
                ImageGenerationErrorKind::Provider,
                format!("Provider task response is missing {path}"),
            )
        })
}

fn same_origin_url(endpoint: &Url, supplied: &str) -> Result<Url, ImageGenerationError> {
    let joined = endpoint
        .join(supplied)
        .map_err(|_| ImageGenerationError::config("Invalid provider task URL"))?;
    let url = catalog::parse_url(joined.as_str())?;
    if url.origin() != endpoint.origin() {
        return Err(ImageGenerationError::config(
            "Provider task URL points to a different server",
        ));
    }
    Ok(url)
}

fn append_id(endpoint: &Url, id: &str) -> Result<Url, ImageGenerationError> {
    if matches!(id, "." | "..") || id.is_empty() {
        return Err(ImageGenerationError::config("Invalid provider task ID"));
    }
    let mut url = endpoint.clone();
    url.path_segments_mut()
        .map_err(|_| ImageGenerationError::config("Invalid provider task path"))?
        .pop_if_empty()
        .push(id);
    Ok(url)
}

fn job(protocol: Protocol, endpoint: &Url, value: &Value) -> Result<Job, ImageGenerationError> {
    let (id, status, result) = match protocol {
        Protocol::Flux => (
            field(value, "/id")?,
            same_origin_url(endpoint, field(value, "/polling_url")?)?,
            None,
        ),
        Protocol::Kling => {
            let id = field(value, "/data/id")?;
            let mut status = same_origin_url(endpoint, "/tasks")?;
            status.query_pairs_mut().append_pair("task_ids", id);
            (id, status, None)
        }
        Protocol::Baidu => {
            let id = field(value, "/data/task_id")?;
            let mut status = endpoint.clone();
            status.query_pairs_mut().append_pair("task_id", id);
            (id, status, None)
        }
        Protocol::Fal => (
            field(value, "/request_id")?,
            same_origin_url(endpoint, field(value, "/status_url")?)?,
            Some(same_origin_url(endpoint, field(value, "/response_url")?)?),
        ),
        Protocol::Replicate => (
            field(value, "/id")?,
            same_origin_url(endpoint, field(value, "/urls/get")?)?,
            None,
        ),
        Protocol::Leonardo => {
            let id = field(value, "/sdGenerationJob/generationId")
                .or_else(|_| field(value, "/generationId"))?;
            (id, append_id(endpoint, id)?, None)
        }
        Protocol::Adobe => {
            let id = field(value, "/jobId")?;
            let base = same_origin_url(endpoint, "/v3/status")?;
            (id, append_id(&base, id)?, None)
        }
        _ => {
            return Err(ImageGenerationError::config(
                "This image provider does not return jobs",
            ))
        }
    };
    Ok(Job {
        id: id.to_owned(),
        status,
        result,
    })
}

fn sources_at(value: &Value, path: &str, image_path: &str) -> Vec<ImageSource> {
    array_at(value, path)
        .filter_map(|item| item.pointer(image_path).and_then(image_url))
        .collect()
}

fn sources(protocol: Protocol, value: &Value) -> Vec<ImageSource> {
    match protocol {
        Protocol::Flux => value
            .pointer("/result/sample")
            .and_then(image_url)
            .into_iter()
            .collect(),
        Protocol::Kling => sources_at(value, "/data/0/outputs", "/url"),
        Protocol::Baidu => sources_at(value, "/data/task_result/images", "/url"),
        Protocol::Fal => sources_at(value, "/images", "/url"),
        Protocol::Replicate => match value.get("output") {
            Some(Value::Array(items)) => items.iter().filter_map(image_url).collect(),
            Some(output) => image_url(output).into_iter().collect(),
            None => Vec::new(),
        },
        Protocol::Leonardo => sources_at(value, "/generations_by_pk/generated_images", "/url"),
        Protocol::Adobe => sources_at(value, "/result/outputs", "/image/url"),
        _ => Vec::new(),
    }
}

fn status(protocol: Protocol, value: &Value) -> Option<&str> {
    let key = match protocol {
        Protocol::Kling => {
            if value.get("data").is_some_and(Value::is_array) {
                "/data/0/status"
            } else {
                "/data/status"
            }
        }
        Protocol::Baidu => "/data/task_status",
        Protocol::Leonardo => "/generations_by_pk/status",
        _ => "/status",
    };
    value.pointer(key).and_then(Value::as_str)
}

fn terminal_status_error(
    protocol: Protocol,
    value: &Value,
    id: &str,
) -> Option<ImageGenerationError> {
    let status = status(protocol, value)?;
    let normalized = status.to_ascii_lowercase();
    if matches!(
        normalized.as_str(),
        "pending"
            | "queued"
            | "in_queue"
            | "in_progress"
            | "processing"
            | "starting"
            | "running"
            | "ready"
            | "submitted"
            | "created"
            | "success"
            | "succeed"
            | "succeeded"
            | "complete"
            | "completed"
            | "task not found"
    ) {
        return None;
    }
    let details = [
        "/data/0/message",
        "/data/task_status_msg",
        "/data/task_status_message",
        "/error/message",
        "/error",
        "/message",
    ]
    .into_iter()
    .find_map(|key| value.pointer(key).and_then(Value::as_str))
    .unwrap_or(status);
    let kind = if super::looks_like_content_filter(details) || normalized == "content moderated" {
        ImageGenerationErrorKind::ContentFiltered
    } else {
        ImageGenerationErrorKind::Provider
    };
    Some(ImageGenerationError::new(
        kind,
        format!("Image job {id}: {details}"),
    ))
}

async fn poll(
    protocol: Protocol,
    client: &Client,
    key: &str,
    client_id: Option<&str>,
    custom_headers: Option<&HashMap<String, String>>,
    job: &Job,
) -> Result<Vec<ImageSource>, ImageGenerationError> {
    loop {
        tokio::time::sleep(Duration::from_secs(2)).await;
        // Only GET requests are retried. The billed submission is issued once.
        let request =
            catalog::authorization(protocol, client.get(job.status.clone()), key, client_id)?;
        let value = match read_json(with_custom_headers(request, custom_headers), protocol).await {
            Ok(value) => value,
            Err(error)
                if matches!(
                    error.kind,
                    ImageGenerationErrorKind::RateLimited
                        | ImageGenerationErrorKind::Transport
                        | ImageGenerationErrorKind::Timeout
                ) =>
            {
                continue
            }
            Err(error) => return Err(error),
        };
        if protocol == Protocol::Kling && field(&value, "/data/0/id")? != job.id {
            return Err(ImageGenerationError::new(
                ImageGenerationErrorKind::Provider,
                "Kling returned an unexpected task ID",
            ));
        }
        if let Some(error) = terminal_status_error(protocol, &value, &job.id) {
            return Err(error);
        }
        let images = sources(protocol, &value);
        if !images.is_empty() {
            return Ok(images);
        }
        if let Some(state) = status(protocol, &value) {
            if matches!(
                state.to_ascii_lowercase().as_str(),
                "ready" | "success" | "succeed" | "succeeded" | "complete" | "completed"
            ) {
                if let Some(result) = &job.result {
                    let request = catalog::authorization(
                        protocol,
                        client.get(result.clone()),
                        key,
                        client_id,
                    )?;
                    let value =
                        read_json(with_custom_headers(request, custom_headers), protocol).await?;
                    return Ok(sources(protocol, &value));
                }
                return Ok(images);
            }
        } else {
            return Err(ImageGenerationError::new(
                ImageGenerationErrorKind::Provider,
                format!("Image job {} returned no status", job.id),
            ));
        }
    }
}

pub(super) async fn collect(
    protocol: Protocol,
    client: &Client,
    endpoint: &Url,
    key: &str,
    client_id: Option<&str>,
    custom_headers: Option<&HashMap<String, String>>,
    submission: Value,
) -> Result<Vec<ImageSource>, ImageGenerationError> {
    let images = sources(protocol, &submission);
    if !images.is_empty() {
        return Ok(images);
    }
    let job = job(protocol, endpoint, &submission)?;
    if let Some(error) = terminal_status_error(protocol, &submission, &job.id) {
        return Err(error);
    }
    tokio::time::timeout(
        Duration::from_secs(REQUEST_TIMEOUT_SECS),
        poll(protocol, client, key, client_id, custom_headers, &job),
    )
    .await
    .map_err(|_| {
        ImageGenerationError::new(
            ImageGenerationErrorKind::Timeout,
            format!(
                "The provider did not complete image job {} within the wait budget",
                job.id
            ),
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn job_protocols_extract_documented_success_results() {
        let image = "https://images.example.test/test.png";
        let cases = [
            (
                Protocol::Flux,
                json!({"status":"Ready","result":{"sample":image}}),
            ),
            (
                Protocol::Kling,
                json!({"data":[{"id":"job","status":"succeeded","outputs":[{"type":"image","url":image}]}]}),
            ),
            (
                Protocol::Baidu,
                json!({"data":{"task_status":"succeed","task_result":{"images":[{"url":image}]}}}),
            ),
            (Protocol::Fal, json!({"images":[{"url":image}]})),
            (
                Protocol::Replicate,
                json!({"status":"succeeded","output":[image]}),
            ),
            (
                Protocol::Leonardo,
                json!({"generations_by_pk":{"status":"COMPLETE","generated_images":[{"url":image}]}}),
            ),
            (
                Protocol::Adobe,
                json!({"status":"succeeded","result":{"outputs":[{"image":{"url":image}}]}}),
            ),
        ];
        for (protocol, value) in cases {
            assert!(
                terminal_status_error(protocol, &value, "job").is_none(),
                "{protocol:?}"
            );
            assert!(
                matches!(sources(protocol, &value).as_slice(), [ImageSource::Remote(url)] if url == image),
                "{protocol:?}"
            );
        }
    }

    #[test]
    fn provider_task_routes_follow_the_documented_query_contracts() {
        let kling =
            Url::parse("https://api-singapore.klingai.com/image-generation/kling-4.0").unwrap();
        let adobe = Url::parse("https://firefly-api.adobe.io/v3/images/generate-async").unwrap();
        let qianfan =
            Url::parse("https://qianfan.baidubce.com/beta/image/qianfan-image-v1").unwrap();
        assert_eq!(
            job(Protocol::Kling, &kling, &json!({"data":{"id":"my-id"}}))
                .unwrap()
                .status
                .as_str(),
            "https://api-singapore.klingai.com/tasks?task_ids=my-id"
        );
        assert_eq!(
            job(
                Protocol::Adobe,
                &adobe,
                &json!({"jobId":"urn:ff:jobs:fixture"})
            )
            .unwrap()
            .status
            .as_str(),
            "https://firefly-api.adobe.io/v3/status/urn:ff:jobs:fixture"
        );
        assert_eq!(
            job(
                Protocol::Baidu,
                &qianfan,
                &json!({"data":{"task_id":"my-id"}})
            )
            .unwrap()
            .status
            .as_str(),
            "https://qianfan.baidubce.com/beta/image/qianfan-image-v1?task_id=my-id"
        );
    }
}
