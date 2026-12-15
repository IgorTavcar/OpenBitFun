//! Image context provider and shared in-memory image storage.
//!
//! Through dependency injection mode, tools can access image context without
//! directly depending on specific implementations.

pub mod upload;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Image context data
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageContextData {
    pub id: String,
    pub image_path: Option<String>,
    pub data_url: Option<String>,
    pub mime_type: String,
    pub image_name: String,
    pub file_size: usize,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub source: String,
}

static IMAGE_STORAGE: LazyLock<DashMap<String, (ImageContextData, u64)>> =
    LazyLock::new(DashMap::new);
const DEFAULT_IMAGE_MAX_AGE_SECS: u64 = 300;
const MAX_STORED_IMAGES: usize = 32;
const MAX_STORED_IMAGE_BYTES: usize = 64 * 1024 * 1024;

fn estimated_image_bytes(image: &ImageContextData) -> usize {
    let data_url_bytes = image.data_url.as_ref().map_or(0, String::len);
    data_url_bytes.max(image.file_size) + image.id.len() + image.image_name.len() + 128
}

/// Image context provider trait
///
/// Types that implement this trait can provide image data access capabilities to tools
pub trait ImageContextProvider: Send + Sync + std::fmt::Debug {
    /// Get image context data by image_id
    fn get_image(&self, image_id: &str) -> Option<ImageContextData>;

    /// Optional: delete image context (clean up after use)
    fn remove_image(&self, image_id: &str) {
        // Default implementation: do nothing
        let _ = image_id;
    }
}

/// Optional wrapper type, for convenience
pub type ImageContextProviderRef = Arc<dyn ImageContextProvider>;

pub fn store_image_context(image: ImageContextData) {
    let image_id = image.id.clone();
    let timestamp = current_unix_timestamp();
    IMAGE_STORAGE.insert(image_id.clone(), (image, timestamp));
    cleanup_expired_images(DEFAULT_IMAGE_MAX_AGE_SECS);
    enforce_image_storage_budget(&image_id);
}

pub fn store_image_contexts(images: Vec<ImageContextData>) {
    for image in images {
        store_image_context(image);
    }
}

pub fn get_image_context(image_id: &str) -> Option<ImageContextData> {
    let now = current_unix_timestamp();
    let result = IMAGE_STORAGE.get(image_id).map(|entry| {
        let (image, ts) = entry.value();
        (
            image.clone(),
            now.saturating_sub(*ts) > DEFAULT_IMAGE_MAX_AGE_SECS,
        )
    });
    match result {
        Some((_, true)) => {
            IMAGE_STORAGE.remove(image_id);
            None
        }
        Some((image, false)) => Some(image),
        None => None,
    }
}

pub fn remove_image_context(image_id: &str) {
    IMAGE_STORAGE.remove(image_id);
}

pub fn format_image_context_reference(image: &ImageContextData) -> String {
    let size_label = if image.file_size > 0 {
        format!(" ({:.1}KB)", image.file_size as f64 / 1024.0)
    } else {
        String::new()
    };

    if let Some(image_path) = &image.image_path {
        format!(
            "[Image: {}{}]\nPath: {}",
            image.image_name, size_label, image_path
        )
    } else {
        format!(
            "[Image: {}{} (from clipboard)]\nImage ID: {}",
            image.image_name, size_label, image.id
        )
    }
}

#[derive(Debug)]
pub struct GlobalImageContextProvider;

impl ImageContextProvider for GlobalImageContextProvider {
    fn get_image(&self, image_id: &str) -> Option<ImageContextData> {
        get_image_context(image_id)
    }

    fn remove_image(&self, image_id: &str) {
        remove_image_context(image_id);
    }
}

pub fn create_image_context_provider() -> GlobalImageContextProvider {
    GlobalImageContextProvider
}

fn cleanup_expired_images(max_age_secs: u64) {
    let now = current_unix_timestamp();
    let expired_keys: Vec<String> = IMAGE_STORAGE
        .iter()
        .filter(|entry| now.saturating_sub(entry.value().1) > max_age_secs)
        .map(|entry| entry.key().clone())
        .collect();

    for key in expired_keys {
        IMAGE_STORAGE.remove(&key);
    }
}

fn enforce_image_storage_budget(keep_id: &str) {
    let mut entries: Vec<(String, u64, usize)> = IMAGE_STORAGE
        .iter()
        .map(|entry| {
            let (image, ts) = entry.value();
            (entry.key().clone(), *ts, estimated_image_bytes(image))
        })
        .collect();
    let mut total_bytes: usize = entries.iter().map(|(_, _, bytes)| *bytes).sum();
    if entries.len() <= MAX_STORED_IMAGES && total_bytes <= MAX_STORED_IMAGE_BYTES {
        return;
    }
    // Evict oldest images first, preserving the just-inserted entry.
    entries.sort_unstable_by_key(|(_, ts, _)| *ts);
    let mut remaining = entries.len();
    for (key, _, bytes) in entries {
        if remaining <= MAX_STORED_IMAGES && total_bytes <= MAX_STORED_IMAGE_BYTES {
            break;
        }
        if key == keep_id {
            continue;
        }
        if IMAGE_STORAGE.remove(&key).is_some() {
            remaining = remaining.saturating_sub(1);
            total_bytes = total_bytes.saturating_sub(bytes);
        }
    }
}

fn current_unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_storage_enforces_count_budget() {
        let prefix = format!("memtest-img-{}-", current_unix_timestamp());
        for idx in 0..(MAX_STORED_IMAGES + 8) {
            store_image_context(ImageContextData {
                id: format!("{prefix}{idx}"),
                image_path: None,
                data_url: Some("data:image/png;base64,AAAA".to_string()),
                mime_type: "image/png".to_string(),
                image_name: format!("img-{idx}.png"),
                file_size: 4,
                width: Some(1),
                height: Some(1),
                source: "test".to_string(),
            });
        }
        assert!(IMAGE_STORAGE.len() <= MAX_STORED_IMAGES);
        let newest = format!("{prefix}{}", MAX_STORED_IMAGES + 7);
        assert!(get_image_context(&newest).is_some());
        for idx in 0..(MAX_STORED_IMAGES + 8) {
            remove_image_context(&format!("{prefix}{idx}"));
        }
    }
}
