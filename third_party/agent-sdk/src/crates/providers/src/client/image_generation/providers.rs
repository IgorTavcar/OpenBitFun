use super::catalog::{self, ImageProviderTarget, Protocol};
use super::jobs;
use super::{
    classify_status, classify_transport, error_from_response, finish_images, normalize_size,
    openai_body, parse_image_array, siliconflow_body, sniff_mime, GeneratedImage,
    ImageGenerationError, ImageGenerationErrorKind, ImageGenerationRequest,
    ImageGenerationResponse, ImageGenerationTarget, ImageSource, BASE64_STANDARD, DEFAULT_MIME,
    MAX_BODY_BYTES, REQUEST_TIMEOUT_SECS,
};
use base64::Engine as _;
use reqwest::{Client, RequestBuilder};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

pub(super) fn set<T: Serialize>(object: &mut Value, key: &str, value: Option<T>) {
    if let Some(value) = value {
        object[key] = json!(value);
    }
}

fn dimensions(size: Option<&str>) -> Result<Option<(u32, u32)>, ImageGenerationError> {
    let Some(raw) = size else { return Ok(None) };
    let normalized = normalize_size(raw, 'x');
    let dimensions = normalized.split_once('x').and_then(|(width, height)| {
        Some((width.parse::<u32>().ok()?, height.parse::<u32>().ok()?))
    });
    dimensions
        .filter(|&(width, height)| width > 0 && height > 0)
        .map(Some)
        .ok_or_else(|| ImageGenerationError::config("Enter the image size as width x height"))
}

pub(super) fn body(
    protocol: Protocol,
    target: &ImageGenerationTarget<'_>,
    request: &ImageGenerationRequest,
) -> Result<Value, ImageGenerationError> {
    let model = target.model.trim();
    let prompt = request.prompt.trim();
    let size = request
        .size
        .as_deref()
        .map(|size| normalize_size(size, 'x'));
    let ratio = request.aspect_ratio.as_deref();
    let resolution = request.resolution.as_deref();
    let n = request.n.unwrap_or(1).clamp(1, 10);
    let mut payload = json!({ "model": model, "prompt": prompt });
    match protocol {
        Protocol::Azure => return Ok(openai_body(target, request)),
        Protocol::SiliconFlow => return Ok(siliconflow_body(target, request)),
        Protocol::Seedream | Protocol::Zhipu | Protocol::Recraft => {
            set(&mut payload, "size", size);
            if protocol == Protocol::Recraft {
                payload["n"] = json!(n);
            }
        }
        Protocol::Xai => {
            payload["n"] = json!(n);
            set(&mut payload, "aspect_ratio", ratio);
            set(&mut payload, "resolution", resolution);
        }
        Protocol::Together
        | Protocol::Flux
        | Protocol::Leonardo
        | Protocol::Fal
        | Protocol::Adobe => {
            let dimensions = dimensions(size.as_deref())?;
            match protocol {
                Protocol::Together => {
                    payload["n"] = json!(n);
                    set(&mut payload, "steps", target.num_inference_steps);
                    set(&mut payload, "guidance_scale", target.guidance_scale);
                    set(
                        &mut payload,
                        "negative_prompt",
                        request.negative_prompt.as_deref(),
                    );
                }
                Protocol::Leonardo => {
                    let (width, height) = dimensions.unwrap_or((1024, 1024));
                    let limit = if width > 768 || height > 768 { 4 } else { 8 };
                    payload = json!({
                        "prompt": prompt, "modelId": model, "num_images": n.min(limit),
                        "width": width, "height": height, "public": false,
                    });
                }
                Protocol::Flux | Protocol::Fal | Protocol::Adobe => {
                    payload = json!({ "prompt": prompt });
                }
                _ => unreachable!(),
            }
            if let Some((width, height)) = dimensions {
                match protocol {
                    Protocol::Fal => {
                        payload["image_size"] = json!({ "width": width, "height": height })
                    }
                    Protocol::Adobe => {
                        payload["size"] = json!({ "width": width, "height": height })
                    }
                    _ => {
                        payload["width"] = json!(width);
                        payload["height"] = json!(height);
                    }
                }
            }
            if matches!(
                protocol,
                Protocol::Together | Protocol::Flux | Protocol::Fal
            ) {
                set(&mut payload, "seed", request.seed);
            }
            if protocol == Protocol::Fal {
                payload["num_images"] = json!(n.clamp(1, 4));
            }
        }
        Protocol::Gemini => {
            payload = json!({ "model": model, "input": [{ "type": "text", "text": prompt }] });
            if ratio.is_some() || resolution.is_some() {
                let mut format = json!({ "type": "image" });
                set(&mut format, "aspect_ratio", ratio);
                set(&mut format, "image_size", resolution);
                payload["response_format"] = format;
            }
        }
        Protocol::Imagen => {
            let mut parameters = json!({ "sampleCount": n.clamp(1, 4) });
            set(&mut parameters, "aspectRatio", ratio);
            payload = json!({ "instances": [{ "prompt": prompt }], "parameters": parameters });
        }
        Protocol::MiniMax => {
            payload["response_format"] = json!("url");
            set(&mut payload, "aspect_ratio", ratio);
            set(&mut payload, "n", request.n.map(|count| count.clamp(1, 9)));
        }
        Protocol::Tencent => {
            payload = json!({
                "model": model, "messages": [{ "role": "user", "content": [{ "type": "text", "text": prompt }] }]
            });
            set(&mut payload, "size", size);
            set(&mut payload, "seed", request.seed);
        }
        Protocol::Ideogram => {
            payload = json!({ "prompt": prompt });
            set(
                &mut payload,
                "aspect_ratio",
                ratio.map(|ratio| ratio.replace(':', "x")),
            );
        }
        Protocol::OpenRouter => {
            payload["response_format"] = json!("url");
            set(&mut payload, "aspect_ratio", ratio);
            set(&mut payload, "resolution", resolution);
            set(&mut payload, "seed", request.seed);
        }
        Protocol::Kling => {
            let mut settings = json!({ "result_type": "single", "n": n });
            set(&mut settings, "aspect_ratio", ratio);
            set(
                &mut settings,
                "resolution",
                resolution.map(str::to_ascii_lowercase),
            );
            payload =
                json!({ "contents": [{ "type": "prompt", "text": prompt }], "settings": settings });
        }
        Protocol::Baidu => {
            let mut parameters = json!({ "prompt": prompt });
            set(&mut parameters, "aspect_ratio", ratio);
            set(
                &mut parameters,
                "resolution",
                resolution.map(str::to_ascii_lowercase),
            );
            set(
                &mut parameters,
                "negative_prompt",
                request.negative_prompt.as_deref(),
            );
            set(&mut parameters, "n", request.n);
            payload = json!({ "model": "v3-base", "type": "generations", "model_parameters": parameters });
        }
        Protocol::Replicate => {
            let mut input = json!({ "prompt": prompt });
            set(&mut input, "aspect_ratio", ratio);
            set(&mut input, "seed", request.seed);
            payload = json!({ "input": input });
        }
        Protocol::StableImage => {
            payload = json!({ "prompt": prompt });
            set(&mut payload, "aspect_ratio", ratio);
            set(&mut payload, "seed", request.seed);
            set(
                &mut payload,
                "negative_prompt",
                request.negative_prompt.as_deref(),
            );
            set(
                &mut payload,
                "output_format",
                request.output_format.as_deref(),
            );
        }
        Protocol::Unavailable => {
            return Err(ImageGenerationError::config("Provider has no public API"))
        }
    }
    Ok(payload)
}

pub(super) fn image_url(value: &Value) -> Option<ImageSource> {
    let url = value.as_str()?;
    let parsed = catalog::parse_url(url).ok()?;
    Some(ImageSource::Remote(parsed.into()))
}

fn inline_image(encoded: &str, mime: Option<&str>) -> Result<ImageSource, ImageGenerationError> {
    let bytes = BASE64_STANDARD.decode(encoded.trim()).map_err(|_| {
        ImageGenerationError::new(
            ImageGenerationErrorKind::Provider,
            "Invalid base64 image from provider",
        )
    })?;
    let mime = sniff_mime(&bytes)
        .or(mime.filter(|mime| mime.starts_with("image/")))
        .unwrap_or(DEFAULT_MIME)
        .to_owned();
    Ok(ImageSource::Inline { bytes, mime })
}

pub(super) fn array_at<'a>(value: &'a Value, path: &str) -> impl Iterator<Item = &'a Value> {
    value
        .pointer(path)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

pub(super) fn read_images(
    protocol: Protocol,
    value: &Value,
) -> Result<Vec<ImageSource>, ImageGenerationError> {
    let images = match protocol {
        Protocol::MiniMax => array_at(value, "/data/image_urls")
            .filter_map(image_url)
            .collect(),
        Protocol::Tencent => array_at(value, "/choices")
            .filter_map(|choice| choice.pointer("/delta/image/url").and_then(image_url))
            .collect(),
        Protocol::Gemini => {
            if let Some(data) = value.pointer("/output_image/data").and_then(Value::as_str) {
                return Ok(vec![inline_image(
                    data,
                    value
                        .pointer("/output_image/mime_type")
                        .and_then(Value::as_str),
                )?]);
            }
            array_at(value, "/steps")
                .flat_map(|step| array_at(step, "/content"))
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("image"))
                .filter_map(|part| {
                    Some((
                        part.get("data")?.as_str()?,
                        part.get("mime_type").and_then(Value::as_str),
                    ))
                })
                .map(|(data, mime)| inline_image(data, mime))
                .collect::<Result<_, _>>()?
        }
        Protocol::Imagen => array_at(value, "/predictions")
            .filter_map(|item| {
                Some((
                    item.get("bytesBase64Encoded")?.as_str()?,
                    item.get("mimeType").and_then(Value::as_str),
                ))
            })
            .map(|(data, mime)| inline_image(data, mime))
            .collect::<Result<_, _>>()?,
        Protocol::SiliconFlow if value.get("images").is_some() => {
            return parse_image_array(value, "images")
        }
        _ => return parse_image_array(value, "data"),
    };
    Ok(images)
}

pub(super) async fn read_response(
    builder: RequestBuilder,
) -> Result<(reqwest::StatusCode, Vec<u8>), ImageGenerationError> {
    let mut response = builder
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .send()
        .await
        .map_err(classify_transport)?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(classify_transport)? {
        if bytes.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(ImageGenerationError::new(
                ImageGenerationErrorKind::Provider,
                "Provider response exceeds the image size limit",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((status, bytes))
}

pub(super) async fn read_json(
    builder: RequestBuilder,
    protocol: Protocol,
) -> Result<Value, ImageGenerationError> {
    let (status, bytes) = read_response(builder).await?;
    if !status.is_success() {
        let value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "message": format!("HTTP {status}") }));
        return Err(error_from_response(status, &value));
    }
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) if protocol == Protocol::Tencent => {
            // TokenHub can return a sequence of image deltas. The final image
            // frame is authoritative even without an explicit finish reason.
            let text = String::from_utf8_lossy(&bytes);
            let mut frames = text
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok());
            frames
                .find(|frame| {
                    frame.get("error").is_some_and(|x| !x.is_null())
                        || frame.pointer("/choices/0/delta/image/url").is_some()
                })
                .ok_or_else(|| {
                    ImageGenerationError::empty_result("TokenHub returned no image event")
                })?
        }
        Err(error) => {
            return Err(ImageGenerationError::new(
                classify_status(status),
                format!("Invalid provider JSON: {error}"),
            ))
        }
    };
    let failure = value.get("error").is_some_and(|error| !error.is_null())
        || (matches!(protocol, Protocol::Kling | Protocol::Baidu)
            && value
                .get("code")
                .and_then(Value::as_i64)
                .is_some_and(|code| code != 0))
        || (protocol == Protocol::MiniMax
            && value
                .pointer("/base_resp/status_code")
                .and_then(Value::as_i64)
                .is_some_and(|code| code != 0));
    if failure {
        let failure_body = value
            .get("base_resp")
            .map(|body| {
                json!({
                    "code": body["status_code"],
                    "message": body["status_msg"],
                })
            })
            .unwrap_or(value);
        return Err(error_from_response(status, &failure_body));
    }
    Ok(value)
}

pub(super) fn with_custom_headers(
    mut builder: RequestBuilder,
    headers: Option<&std::collections::HashMap<String, String>>,
) -> RequestBuilder {
    if let Some(headers) = headers {
        for (name, value) in headers {
            if !matches!(
                name.to_ascii_lowercase().as_str(),
                "authorization"
                    | "api-key"
                    | "x-api-key"
                    | "x-goog-api-key"
                    | "x-key"
                    | "api-revision"
                    | "content-type"
                    | "content-length"
                    | "host"
            ) {
                builder = builder.header(name.as_str(), value.as_str());
            }
        }
    }
    builder
}

async fn adobe_token(
    client: &Client,
    client_id: &str,
    client_secret: &str,
) -> Result<String, ImageGenerationError> {
    let reply = read_json(
        client
            .post("https://ims-na1.adobelogin.com/ims/token/v3")
            .form(&[
                ("client_id", client_id),
                ("client_secret", client_secret),
                ("grant_type", "client_credentials"),
                (
                    "scope",
                    "openid,AdobeID,session,additional_info,read_organizations,firefly_api,ff_apis",
                ),
            ]),
        Protocol::Adobe,
    )
    .await?;
    reply
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            ImageGenerationError::new(
                ImageGenerationErrorKind::Auth,
                "Adobe did not return an access token",
            )
        })
}

pub(super) async fn generate(
    binding: &ImageProviderTarget<'_>,
    target: &ImageGenerationTarget<'_>,
    request: &ImageGenerationRequest,
) -> Result<ImageGenerationResponse, ImageGenerationError> {
    let provider = catalog::provider(binding.id)?;
    let model = target.model.trim();
    if provider.preset.model_required && model.is_empty() {
        return Err(ImageGenerationError::config(
            "This image service requires a model ID",
        ));
    }
    let api_key = target.api_key.trim();
    if api_key.is_empty() {
        return Err(ImageGenerationError::new(
            ImageGenerationErrorKind::Auth,
            "Enter the image provider credentials",
        ));
    }
    let url = catalog::endpoint(provider, binding.endpoint, model)?;
    let protocol = provider.protocol;
    let payload = body(protocol, target, request)?;
    if request.n.is_some_and(|count| count > 1) && !provider.preset.fields.contains(&"n") {
        return Err(ImageGenerationError::config(
            "This image provider supports one image per request",
        ));
    }
    let client = crate::client::http::create_image_service_http_client(
        target.proxy.clone(),
        target.skip_ssl_verify,
        url.as_str(),
    );
    let adobe_token = if protocol == Protocol::Adobe {
        let client_id = binding
            .client_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ImageGenerationError::config("Enter the Adobe Firefly client ID"))?;
        if url.origin() != catalog::parse_url(provider.endpoint)?.origin() {
            return Err(ImageGenerationError::config(
                "Adobe credentials can only be used with the Firefly API",
            ));
        }
        Some(adobe_token(&client, client_id, api_key).await?)
    } else {
        None
    };
    let api_key = adobe_token.as_deref().unwrap_or(api_key);
    let builder = catalog::authorization(
        protocol,
        client.post(url.clone()),
        api_key,
        binding.client_id,
    )?;
    let mut builder = with_custom_headers(builder, target.custom_headers);
    if protocol == Protocol::StableImage {
        let mut form = reqwest::multipart::Form::new();
        for (name, value) in payload
            .as_object()
            .expect("Stable Image fields form an object")
        {
            let value = value
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| value.to_string());
            form = form.text(name.clone(), value);
        }
        let (status, bytes) =
            read_response(builder.header("Accept", "image/*").multipart(form)).await?;
        if !status.is_success() {
            let value = serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| json!({ "message": format!("HTTP {status}") }));
            return Err(error_from_response(status, &value));
        }
        let mime = sniff_mime(&bytes).ok_or_else(|| {
            ImageGenerationError::empty_result("Stable Image returned no raster image")
        })?;
        return Ok(ImageGenerationResponse {
            images: vec![GeneratedImage {
                bytes,
                mime: mime.into(),
            }],
        });
    }
    if protocol == Protocol::Replicate {
        builder = builder.header("Prefer", "wait=5");
    }
    let value = read_json(builder.json(&payload), protocol).await?;
    let sources = if jobs::is_async(protocol) {
        jobs::collect(
            protocol,
            &client,
            &url,
            api_key,
            binding.client_id,
            target.custom_headers,
            value,
        )
        .await?
    } else {
        read_images(protocol, &value)?
    };
    let download_client = crate::client::http::create_model_http_client(
        target.proxy.clone(),
        target.skip_ssl_verify,
        url.as_str(),
    );
    finish_images(&download_client, sources).await
}
