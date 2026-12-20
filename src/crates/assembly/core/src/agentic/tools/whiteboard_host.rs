//! Optional host-owned drawing surface. Headless runtimes keep their own renderer.
use async_trait::async_trait;
use serde_json::Value;
use std::sync::{Arc, RwLock};

#[async_trait]
pub trait WhiteboardSceneRenderer: Send + Sync {
    async fn render_scene(&self, request: Value) -> Result<Value, String>;
}

static RENDERER: RwLock<Option<Arc<dyn WhiteboardSceneRenderer>>> = RwLock::new(None);

pub fn set_whiteboard_scene_renderer(renderer: Arc<dyn WhiteboardSceneRenderer>) {
    *RENDERER.write().unwrap_or_else(|e| e.into_inner()) = Some(renderer);
}

pub(crate) fn whiteboard_scene_renderer() -> Option<Arc<dyn WhiteboardSceneRenderer>> {
    RENDERER.read().unwrap_or_else(|e| e.into_inner()).clone()
}
