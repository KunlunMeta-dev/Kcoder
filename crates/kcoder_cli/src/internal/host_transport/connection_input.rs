//! Observe EOF independently of a request waiting on an external MCP handshake.
use super::protocol_io::{JsonRpcLine, JsonRpcLineState};
use anyhow::{Context, Result, ensure};
use tokio::io::{AsyncBufRead, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub struct ConnectionInput {
    receiver: mpsc::Receiver<Result<JsonRpcLine>>,
    input: mpsc::WeakSender<Result<JsonRpcLine>>,
    ended: CancellationToken,
    worker: tokio::task::JoinHandle<()>,
    buffered: Option<JsonRpcLine>,
}

impl ConnectionInput {
    pub fn stdin() -> Self {
        Self::new(BufReader::new(tokio::io::stdin()))
    }

    pub fn new<R: AsyncBufRead + Unpin + Send + 'static>(reader: R) -> Self {
        Self::spawn(Box::new(reader))
    }

    fn spawn(mut reader: Box<dyn AsyncBufRead + Unpin + Send>) -> Self {
        let (sender, receiver) = mpsc::channel(4);
        let input = sender.downgrade();
        let ended = CancellationToken::new();
        let owner = ended.clone().drop_guard();
        let worker = tokio::spawn(async move {
            let _owner = owner;
            let mut state = JsonRpcLineState::default();
            loop {
                match state
                    .read(&mut reader)
                    .await
                    .context("failed to read app-server stdin")
                {
                    Ok(Some(frame)) => {
                        if sender.send(Ok(frame)).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(error) => {
                        let _ = sender.send(Err(error)).await;
                        break;
                    }
                }
            }
        });
        Self {
            receiver,
            input,
            ended,
            worker,
            buffered: None,
        }
    }

    pub fn ended(&self) -> CancellationToken {
        self.ended.clone()
    }
    /// Observe the owned input queue without keeping its producer alive.
    pub fn idle_check(&self) -> impl Fn() -> bool + Send + Sync + use<> {
        let input = self.input.clone();
        move || {
            input.upgrade().is_some_and(|sender| {
                !sender.is_closed() && sender.capacity() == sender.max_capacity()
            })
        }
    }
    pub async fn read(&mut self) -> Result<Option<JsonRpcLine>> {
        if let Some(frame) = self.buffered.take() {
            return Ok(Some(frame));
        }
        self.receiver.recv().await.transpose()
    }

    pub fn has_buffered(&self) -> bool {
        self.buffered.is_some()
    }

    /// Hold one undispatched frame while the owner selects its transport.
    /// No request has run; the original bytes stay ahead of later input.
    pub fn defer(&mut self, frame: JsonRpcLine) -> Result<()> {
        ensure!(
            self.buffered.is_none(),
            "app-server input is already buffered"
        );
        self.buffered = Some(frame);
        Ok(())
    }
}

impl Drop for ConnectionInput {
    fn drop(&mut self) {
        self.ended.cancel();
        self.worker.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    #[tokio::test]
    async fn eof_is_observed_while_the_dispatcher_has_not_requested_another_frame() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let mut input = ConnectionInput::new(BufReader::new(reader));
        writer.write_all(b"{}\n").await.unwrap();
        assert!(input.read().await.unwrap().is_some());
        writer.shutdown().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), input.ended().cancelled())
            .await
            .unwrap();
        assert!(input.read().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn an_undispatched_frame_keeps_its_bytes_and_order_across_host_attachment() {
        let (mut writer, reader) = tokio::io::duplex(1024);
        let mut input = ConnectionInput::new(BufReader::new(reader));
        writer
            .write_all(b"{\"id\":1,\"id\":2}\n{\"id\":3}\n")
            .await
            .unwrap();
        let original = input.read().await.unwrap().unwrap();
        input.defer(original).unwrap();
        assert!(input.has_buffered());
        assert!(input.defer(JsonRpcLine::TooLarge).is_err());
        writer.shutdown().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), input.ended().cancelled())
            .await
            .unwrap();
        assert_eq!(
            input.read().await.unwrap(),
            Some(JsonRpcLine::Line("{\"id\":1,\"id\":2}".into()))
        );
        assert!(!input.has_buffered());
        assert_eq!(
            input.read().await.unwrap(),
            Some(JsonRpcLine::Line("{\"id\":3}".into()))
        );
        assert!(input.read().await.unwrap().is_none());
    }
}
