//! Limit large unflushed OBP writes on older relays. A 128 KiB userspace
//! TCP window can fill the relay's 32-packet writer several times before
//! its first yield. Each loss then stalls later control replies behind TCP
//! retransmissions. No payload copy, background task, or wire format change.

use std::future::Future;
use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::AsyncWrite;
use tokio::sync::watch;
use tokio::time::{sleep_until, Instant, Sleep};

use crate::{MeshPath, MeshStatus};

// About 27 packets at the Link MTU with headroom for other streams. The
// window is per flush so small independent commands never pay a timer tick.
const BURST: usize = 32 * 1024;
const INTERVAL: Duration = Duration::from_micros(750);

pub(super) struct RelayWindow {
    routes: watch::Receiver<MeshStatus>,
    peer: IpAddr,
    direct: Option<bool>,
    remaining: usize,
    deadline: Instant,
    timer: Option<Pin<Box<Sleep>>>,
}

impl RelayWindow {
    pub(super) fn new(routes: watch::Receiver<MeshStatus>, peer: IpAddr) -> Self {
        Self {
            routes,
            peer,
            direct: None,
            remaining: 0,
            deadline: Instant::now(),
            timer: None,
        }
    }

    pub(super) fn flushed(&mut self) {
        self.deadline = Instant::now();
    }

    fn is_direct(&mut self) -> bool {
        if let Some(direct) = self.direct {
            if !self.routes.has_changed().unwrap_or(true) {
                return direct;
            }
        }
        // Opening by IP is common on mobile and in the fleet adapter.
        // Do not lock, clone status or wait on the node during writes.
        let direct =
            self.routes.borrow_and_update().peers.iter().any(|p| {
                p.path == MeshPath::P2p && p.virtual_ip.parse::<IpAddr>() == Ok(self.peer)
            });
        self.direct = Some(direct);
        direct
    }

    pub(super) fn poll_write<W: AsyncWrite + Unpin>(
        &mut self,
        cx: &mut Context<'_>,
        writer: &mut W,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() || self.is_direct() {
            return Pin::new(writer).poll_write(cx, buf);
        }
        if Instant::now() >= self.deadline {
            self.remaining = BURST;
            self.deadline = Instant::now() + INTERVAL;
        } else if self.remaining == 0 {
            let timer = self
                .timer
                .get_or_insert_with(|| Box::pin(sleep_until(self.deadline)));
            if timer.deadline() != self.deadline {
                timer.as_mut().reset(self.deadline);
            }
            std::task::ready!(timer.as_mut().poll(cx));
            self.remaining = BURST;
            self.deadline = Instant::now() + INTERVAL;
        }
        let offered = &buf[..buf.len().min(self.remaining)];
        let written = std::task::ready!(Pin::new(writer).poll_write(cx, offered))?;
        self.remaining -= written;
        Poll::Ready(Ok(written))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MeshPeer, MeshState};
    use std::future::poll_fn;

    #[tokio::test]
    async fn live_route_switch_clears_limits_for_direct_even_without_a_device_name() {
        let peer: MeshPeer = serde_json::from_value(serde_json::json!({
            "peerId": "42", "hostname": "test", "virtualIp": "10.3.0.7",
            "path": "relayed", "hops": 2
        }))
        .unwrap();
        let mut status = MeshStatus::new(MeshState::Running, None);
        status.peers.push(peer);
        let (routes, recv) = watch::channel(status);
        let mut window = RelayWindow::new(recv.clone(), "10.3.0.7".parse().unwrap());
        let mut other = RelayWindow::new(recv, "10.3.0.8".parse().unwrap());
        let buf = vec![37; BURST * 3];
        let mut sink = Vec::new();
        let written = poll_fn(|cx| window.poll_write(cx, &mut sink, &buf))
            .await
            .unwrap();
        assert_eq!(written, BURST);
        routes.send_modify(|s| s.peers[0].path = MeshPath::P2p);
        let written = poll_fn(|cx| window.poll_write(cx, &mut sink, &buf))
            .await
            .unwrap();
        assert_eq!(written, buf.len());
        assert!(!other.is_direct());
        routes.send_modify(|s| s.peers[0].path = MeshPath::Relayed);
        window.flushed();
        let written = poll_fn(|cx| window.poll_write(cx, &mut sink, &buf))
            .await
            .unwrap();
        assert_eq!(written, BURST);
        let mut sent = written;
        while sent < buf.len() {
            sent += poll_fn(|cx| window.poll_write(cx, &mut sink, &buf[sent..]))
                .await
                .unwrap();
        }
        assert_eq!(sink, vec![37; BURST + 2 * buf.len()]);
    }
}
