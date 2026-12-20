//! One loopback viewer per desktop or mobile session. The browser may open
//! parallel connections for modules, the decoder, audio and the media socket.
//! Dropping the tunnel cancels its entire group, including in-progress dials.
use std::future::Future;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use openbitfun_link::{Link, LinkStream};
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{sleep, timeout_at, Instant};

use crate::ports::is_viewer_port;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_CONNECTIONS: usize = 24;

pub struct ViewerTunnel {
    port: u16,
    listener: Option<JoinHandle<()>>,
}

impl Drop for ViewerTunnel {
    fn drop(&mut self) {
        if let Some(listener) = self.listener.take() {
            listener.abort();
        }
    }
}

impl ViewerTunnel {
    #[cfg(all(test, feature = "viewer"))]
    pub(crate) fn test_listener(listener: JoinHandle<()>) -> Self {
        Self {
            port: 0,
            listener: Some(listener),
        }
    }

    pub fn validate_target(device: &str, port: u16) -> Result<(), String> {
        if !openbitfun_link::handshake::valid_device_id(device) {
            return Err("unsupported: invalid target device id for remote desktop tunnel".into());
        }
        if !is_viewer_port(port) {
            return Err(format!(
                "unsupported: remote desktop tunnel port {port} is not a viewer endpoint"
            ));
        }
        Ok(())
    }

    pub async fn open(link: Arc<Link>, device: String, port: u16) -> Result<Self, String> {
        Self::validate_target(&device, port)?;
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "viewer_bind_failed")?;
        let local_port = listener
            .local_addr()
            .map_err(|_| "viewer_bind_failed")?
            .port();
        let listener = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    _ = connections.join_next(), if !connections.is_empty() => {}
                    accepted = listener.accept() => {
                        let Ok((mut local, _)) = accepted else { break };
                        if connections.len() >= MAX_CONNECTIONS { continue; }
                        let link = link.clone();
                        let device = device.clone();
                        connections.spawn(async move {
                            let _ = local.set_nodelay(true);
                            let dial = connect(&link, &device, port);
                            let remote = if crate::ports::STREAM_SLOTS.contains(&port) {
                                dial_while_open(&mut local, dial).await
                            } else {
                                dial.await.ok()
                            };
                            if let Some(mut remote) = remote {
                                let _ = tokio::io::copy_bidirectional_with_sizes(
                                    &mut local, &mut remote, 16 * 1024, 64 * 1024,
                                ).await;
                            }
                        });
                    }
                }
            }
        });
        Ok(Self {
            port: local_port,
            listener: Some(listener),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn shutdown(&mut self) {
        if let Some(listener) = self.listener.take() {
            listener.abort();
            let _ = listener.await;
        }
    }
}

/// A WebSocket can be abandoned while Link is still looking up the route.
/// Drain the initial HTTP request into a bounded buffer so EOF cancels that
/// specific dial. Otherwise an obsolete upgrade can reach the host *after*
/// a replacement socket. Never resend bytes following a failed write.
async fn dial_while_open<T: tokio::io::AsyncWrite + Unpin>(
    local: &mut (impl tokio::io::AsyncRead + Unpin),
    dial: impl Future<Output = Result<T, String>>,
) -> Option<T> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut request = Vec::with_capacity(8192);
    tokio::pin!(dial);
    loop {
        tokio::select! {
            biased;
            result = local.read_buf(&mut request), if request.len() < request.capacity() => {
                if result.ok()? == 0 {
                    return None;
                }
            }
            result = &mut dial => {
                let mut remote = result.ok()?;
                remote.write_all(&request).await.ok()?;
                return Some(remote);
            }
        }
    }
}

pub(crate) async fn connect(link: &Link, device: &str, port: u16) -> Result<LinkStream, String> {
    retry_dial(CONNECT_TIMEOUT, |remaining| {
        link.connect(device, port, remaining)
    })
    .await
}

/// A newly announced virtual listener can refuse the first SYN while the
/// route converges. Only retry an unopened Link transport. Never retry an
/// authentication failure or replay any viewer, file or clipboard data.
async fn retry_dial<T, Fut>(
    timeout: Duration,
    mut dial: impl FnMut(Duration) -> Fut,
) -> Result<T, String>
where
    Fut: Future<Output = Result<T, String>>,
{
    let deadline = Instant::now() + timeout;
    let mut delays = [40, 100, 250, 500, 1000]
        .into_iter()
        .map(Duration::from_millis);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let result = timeout_at(deadline, dial(remaining))
            .await
            .map_err(|_| "mesh_unreachable: viewer connection timed out")?;
        let Err(error) = result else { return result };
        if !error.starts_with("mesh_unreachable:") {
            return Err(error);
        }
        let Some(delay) = delays.next() else {
            return Err(error);
        };
        if Instant::now() + delay >= deadline {
            return Err(error);
        }
        sleep(delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn abandoning_a_loopback_upgrade_cancels_its_pending_dial() {
        use tokio::io::{duplex, AsyncWriteExt, DuplexStream};
        let (mut browser, mut tunnel) = duplex(1024);
        browser
            .write_all(b"GET /stream HTTP/1.1\r\n\r\n")
            .await
            .unwrap();
        drop(browser);
        let dial = std::future::pending::<Result<DuplexStream, String>>();
        let result =
            tokio::time::timeout(Duration::from_secs(1), dial_while_open(&mut tunnel, dial))
                .await
                .unwrap();
        assert!(result.is_none());
    }

    #[tokio::test]
    async fn pending_upgrade_is_forwarded_once_and_in_order_across_buffer_limit() {
        use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};
        for size in [700, 9000] {
            let (mut browser, mut tunnel) = duplex(10000);
            let (remote, mut host) = duplex(10000);
            let request: Vec<u8> = (0..size).map(|n| (n % 251) as u8).collect();
            browser.write_all(&request).await.unwrap();
            let mut socket = dial_while_open(&mut tunnel, std::future::ready(Ok(remote)))
                .await
                .unwrap();
            drop(browser);
            tokio::io::copy(&mut tunnel, &mut socket).await.unwrap();
            drop(socket);
            let mut received = Vec::new();
            host.read_to_end(&mut received).await.unwrap();
            assert_eq!(request, received);
        }
    }

    #[tokio::test]
    async fn listener_can_become_reachable_within_one_deadline() {
        let mut attempts = 0;
        let mut previous = Duration::MAX;
        let result = retry_dial(Duration::from_secs(2), |remaining| {
            attempts += 1;
            assert!(remaining < previous);
            previous = remaining;
            std::future::ready(if attempts == 1 {
                Err("mesh_unreachable: connection refused".into())
            } else {
                Ok(123)
            })
        })
        .await;
        assert_eq!(result, Ok(123));
        assert_eq!(attempts, 2);
    }

    #[tokio::test]
    async fn stops_immediately_for_account_errors_and_respects_total_deadline() {
        for (error, timeout) in [
            ("mesh_signed_out: unavailable", Duration::from_secs(2)),
            ("mesh_controller: not a host", Duration::from_secs(2)),
            ("mesh_unreachable: offline", Duration::from_millis(5)),
        ] {
            let mut attempts = 0;
            let result = retry_dial(timeout, |_| {
                attempts += 1;
                std::future::ready(Err::<(), _>(error.to_string()))
            })
            .await;
            assert_eq!(result, Err(error.to_string()));
            assert_eq!(attempts, 1);
        }
        let stalled =
            retry_dial::<(), _>(Duration::from_millis(10), |_| std::future::pending()).await;
        assert!(stalled.unwrap_err().contains("timed out"));
    }
}
