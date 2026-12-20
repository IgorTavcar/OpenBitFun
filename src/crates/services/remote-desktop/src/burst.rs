//! Pace writes into the userspace TCP stack, independently of video rate control.
//!
//! Link has a 128 KiB send window. Older relays admit 32 ordinary packets
//! before dropping (the shared dispatcher must stay non-blocking).
//! A single keyframe or PNG can overflow that queue several times in one
//! poll and make the next input response wait for TCP retransmissions.
//! Leave headroom for headers and other streams. Reads, flush and shutdown
//! never wait on this budget. No second payload buffer or background task.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::{sleep_until, Instant, Sleep};

const PERIOD: Duration = Duration::from_micros(750);
const MEDIA: usize = 24 * 1024;
#[cfg(any(test, feature = "clipboard-io"))]
const CLIPBOARD: usize = 12 * 1024;

/// Capture and Link live in different processes. On modern Windows requesting
/// short waits in the encoder does not improve Tokio's wakeups in the Link
/// process. Hold the request only while a media socket is being forwarded.
#[cfg(all(windows, feature = "host"))]
struct MediaTimer(bool);

#[cfg(all(windows, feature = "host"))]
impl MediaTimer {
    fn begin(media: bool) -> Self {
        // SAFETY: constant period, no pointers. Pair each successful request on drop.
        Self(media && unsafe { windows::Win32::Media::timeBeginPeriod(1) } == 0)
    }
}

#[cfg(all(windows, feature = "host"))]
impl Drop for MediaTimer {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: we own one successful request with this period.
            unsafe {
                windows::Win32::Media::timeEndPeriod(1);
            }
        }
    }
}

pub(super) struct Paced<T> {
    #[cfg(all(windows, feature = "host"))]
    _timer: MediaTimer,
    inner: T,
    limit: usize,
    left: usize,
    reset: Instant,
    delay: Option<Pin<Box<Sleep>>>,
}

impl<T> Paced<T> {
    pub(super) fn media(inner: T) -> Self {
        Self::new(inner, MEDIA)
    }

    #[cfg(feature = "clipboard-io")]
    pub(super) fn clipboard(inner: T) -> Self {
        Self::new(inner, CLIPBOARD)
    }

    fn new(inner: T, limit: usize) -> Self {
        Self {
            #[cfg(all(windows, feature = "host"))]
            _timer: MediaTimer::begin(limit == MEDIA),
            inner,
            limit,
            left: limit,
            reset: Instant::now(),
            delay: None,
        }
    }

    fn budget(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        let now = Instant::now();
        if now < self.reset {
            if self.left > 0 {
                return Poll::Ready(());
            }
            let until = self.reset;
            let delay = self
                .delay
                .get_or_insert_with(|| Box::pin(sleep_until(until)));
            if delay.deadline() != until {
                delay.as_mut().reset(until);
            }
            std::task::ready!(delay.as_mut().poll(cx));
        }
        self.reset = Instant::now() + PERIOD;
        self.left = self.limit;
        Poll::Ready(())
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for Paced<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Paced<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        std::task::ready!(self.budget(cx));
        let n = self.left.min(buf.len());
        let written = std::task::ready!(Pin::new(&mut self.inner).poll_write(cx, &buf[..n]))?;
        self.left -= written;
        Poll::Ready(Ok(written))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn a_keyframe_yields_the_writer_without_holding_back_input_or_fin() {
        let (local, mut remote) = duplex(4 * MEDIA);
        let mut paced = Paced::media(local);
        let data: Vec<_> = (0..MEDIA * 3 + 13).map(|n| n as u8).collect();
        assert_eq!(paced.write(&data).await.unwrap(), MEDIA);
        remote.write_u8(73).await.unwrap();
        // An exhausted rate budget must not affect the reverse direction.
        paced.reset = Instant::now() + Duration::from_secs(60);
        let input = tokio::time::timeout(Duration::from_secs(1), paced.read_u8())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(input, 73);
        paced.reset = Instant::now();
        paced.write_all(&data[MEDIA..]).await.unwrap();
        paced.shutdown().await.unwrap();
        let mut delivered = Vec::new();
        remote.read_to_end(&mut delivered).await.unwrap();
        assert_eq!(delivered, data);
    }

    #[tokio::test]
    async fn a_partial_write_charges_only_the_bytes_accepted() {
        let (local, mut remote) = duplex(53);
        let mut paced = Paced::new(local, CLIPBOARD);
        assert_eq!(paced.write(&[3; 2048]).await.unwrap(), 53);
        assert_eq!(paced.left, CLIPBOARD - 53);
        remote.read_exact(&mut [0; 53]).await.unwrap();
        drop(remote);
        assert!(paced.write_all(&[5]).await.is_err());
    }
}
