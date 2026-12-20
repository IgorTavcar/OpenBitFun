//! A Docker upload is complete only after the container writer exits successfully.
use crate::remote_ssh::transport::{WorkspaceStdio, WorkspaceWriter};
use std::{
    future::Future,
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};

struct ContainerWriter {
    stdin: WorkspaceWriter,
    completion: Pin<Box<dyn Future<Output = io::Result<()>> + Send>>,
    closed: bool,
}

pub(super) async fn open(
    transport: WorkspaceStdio,
) -> anyhow::Result<openbitfun_runtime_ports::WorkspaceWriter> {
    let (mut stdin, mut stdout, stderr, control, completion) = transport.into_parts();
    let ready = stdout.read_u8().await;
    if !matches!(ready, Ok(b'R')) {
        stdin.shutdown().await?;
        let diagnostics = super::drain_workspace_diagnostics(stderr).await?;
        anyhow::bail!(
            "Could not create exclusive container upload file: {}",
            String::from_utf8_lossy(&diagnostics)
        );
    }
    let completion = Box::pin(async move {
        let _control = control;
        let (_, diagnostics) = tokio::try_join!(
            async { tokio::io::copy(&mut stdout, &mut tokio::io::sink()).await },
            super::drain_workspace_diagnostics(stderr),
        )?;
        if completion.wait().await.exit_code != Some(0) {
            return Err(io::Error::other(format!(
                "Container upload failed: {}",
                String::from_utf8_lossy(&diagnostics)
            )));
        }
        Ok(())
    });
    Ok(Box::new(ContainerWriter {
        stdin,
        completion,
        closed: false,
    }))
}

impl AsyncWrite for ContainerWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.stdin.as_mut().poll_write(cx, bytes)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.stdin.as_mut().poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if !self.closed {
            std::task::ready!(self.stdin.as_mut().poll_shutdown(cx))?;
            let result = std::task::ready!(self.completion.as_mut().poll(cx));
            self.closed = true;
            result?;
        }
        Poll::Ready(Ok(()))
    }
}
