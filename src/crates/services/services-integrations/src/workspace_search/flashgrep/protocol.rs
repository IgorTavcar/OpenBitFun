use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(test)]
pub(crate) use flashgrep::daemon::protocol::LineMatch;
pub(crate) use flashgrep::daemon::protocol::Response;
use flashgrep::daemon::protocol::{ErrorResponse, GlobParams, OpenRepoParams, SearchParams};

fn default_jsonrpc_version() -> String {
    "2.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RequestEnvelope {
    #[serde(default = "default_jsonrpc_version")]
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    #[serde(flatten)]
    pub request: Request,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case")]
pub(crate) enum Request {
    Initialize {
        params: InitializeParams,
    },
    Initialized,
    Ping,
    #[serde(rename = "base_snapshot/build")]
    BaseSnapshotBuild {
        params: RepoRef,
    },
    #[serde(rename = "base_snapshot/rebuild")]
    BaseSnapshotRebuild {
        params: RepoRef,
    },
    #[serde(rename = "task/status")]
    TaskStatus {
        params: TaskRef,
    },
    OpenRepo {
        params: OpenRepoParams,
    },
    GetRepoStatus {
        params: RepoRef,
    },
    RefreshRepo {
        params: RefreshRepoParams,
    },
    Search {
        params: SearchParams,
    },
    #[serde(rename = "search/grouped_line_matches")]
    SearchGroupedLineMatches {
        params: SearchParams,
    },
    Glob {
        params: GlobParams,
    },
    CloseRepo {
        params: RepoRef,
    },
    Shutdown,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct InitializeParams {
    #[serde(default)]
    pub client_info: Option<ClientInfo>,
    #[serde(default)]
    pub capabilities: ClientCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ClientInfo {
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct ClientCapabilities {
    #[serde(default)]
    pub progress: bool,
    #[serde(default)]
    pub status_notifications: bool,
    #[serde(default)]
    pub task_notifications: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RepoRef {
    pub repo_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct TaskRef {
    pub task_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct RefreshRepoParams {
    pub repo_id: String,
    /// `false` lets the daemon skip the walk when it already considers its view current; `true`
    /// forces a reconcile regardless.
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ResponseEnvelope {
    #[serde(default = "default_jsonrpc_version")]
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Response>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorResponse>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct NotificationEnvelope {
    #[serde(default = "default_jsonrpc_version")]
    pub jsonrpc: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum ServerMessage {
    Response(ResponseEnvelope),
    Notification(NotificationEnvelope),
}
