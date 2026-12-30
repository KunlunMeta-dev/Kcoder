use anyhow::{Result, ensure};
use std::io::BufRead;
use tokio::io::{AsyncWrite, AsyncWriteExt};

/// Consume the pipe once. A preloaded worker needs its activation line on
/// this very pipe before the first MCP frame. A cold worker is already bound.
pub(crate) async fn worker_input<W: AsyncWrite + Unpin>(
    mut stdin: W,
    activation: Option<(u32, u32)>,
) -> Result<W> {
    if let Some((tag, recovery_pid)) = activation {
        ensure!(
            (1..=0x7fffffff).contains(&tag) && recovery_pid != 0,
            "invalid desktop activation"
        );
        let line = format!("KCODER_MCP_ACTIVATE_V1 {tag} {recovery_pid}\n");
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
    }
    Ok(stdin)
}

pub(crate) fn bounded_line(reader: &mut impl BufRead) -> Result<Option<String>> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            ensure!(bytes.is_empty(), "truncated desktop MCP frame");
            return Ok(None);
        }
        let newline = available.iter().position(|b| *b == b'\n');
        let count = newline.map_or(available.len(), |i| i + 1);
        ensure!(
            bytes.len().saturating_add(count) <= crate::sse::MAX_MCP_FRAME_BYTES,
            "desktop MCP frame exceeds limit"
        );
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count);
        if newline.is_some() {
            bytes.pop();
            if bytes.last() == Some(&b'\r') {
                bytes.pop();
            }
            return Ok(Some(String::from_utf8(bytes)?));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prewarm_and_initialize_share_the_pipe_and_cold_start_has_no_activation() {
        use tokio::io::AsyncReadExt;
        for (activation, prefix) in [
            (Some((123, 456)), "KCODER_MCP_ACTIVATE_V1 123 456\n"),
            (None, ""),
        ] {
            let (write, mut read) = tokio::io::duplex(128);
            let mut stdin = worker_input(write, activation).await.unwrap();
            let initialize = "{\"method\":\"initialize\"}\n";
            stdin.write_all(initialize.as_bytes()).await.unwrap();
            drop(stdin);
            let mut actual = String::new();
            read.read_to_string(&mut actual).await.unwrap();
            assert_eq!(actual, format!("{prefix}{initialize}"));
        }
    }

    #[tokio::test]
    async fn activation_rejects_invalid_ownership_and_closed_pipes_before_initialize() {
        for activation in [(0, 1), (0x8000_0000, 1), (123, 0)] {
            let mut bytes = Vec::new();
            assert!(worker_input(&mut bytes, Some(activation)).await.is_err());
            assert!(bytes.is_empty());
        }
        let (write, read) = tokio::io::duplex(64);
        drop(read);
        assert!(worker_input(write, Some((1, 2))).await.is_err());
    }
    #[test]
    fn handles_small_reader_buffers_adjacent_lines_and_clean_eof() {
        let input = b"{\"id\":1}\r\n{\"id\":2}\n";
        let mut reader = std::io::BufReader::with_capacity(2, &input[..]);
        assert_eq!(bounded_line(&mut reader).unwrap().unwrap(), "{\"id\":1}");
        assert_eq!(bounded_line(&mut reader).unwrap().unwrap(), "{\"id\":2}");
        assert!(bounded_line(&mut reader).unwrap().is_none());
    }
    #[test]
    fn rejects_truncated_invalid_utf8_and_oversized_frames() {
        for bytes in [
            b"partial".to_vec(),
            vec![255, 10],
            vec![b'x'; crate::sse::MAX_MCP_FRAME_BYTES + 1],
        ] {
            assert!(bounded_line(&mut std::io::Cursor::new(bytes)).is_err());
        }
    }
}
