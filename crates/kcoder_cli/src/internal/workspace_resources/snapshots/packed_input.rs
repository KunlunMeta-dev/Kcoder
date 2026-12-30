//! A byte-counted Git import stream for an owned snapshot repository.
use super::SnapshotInputsChanged;
use anyhow::{Result, ensure};
use std::{
    fs::File,
    io::{BufWriter, ErrorKind, Read, Seek, SeekFrom, Write},
};
use tokio::time::Instant;

pub(super) struct PackedInput {
    writer: BufWriter<File>,
}

impl PackedInput {
    pub(super) fn new(file: File) -> Result<Self> {
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        writer.write_all(
            b"commit refs/heads/kcoder-snapshot\ncommitter KCoder Snapshot <snapshot@kcoder.invalid> 0 +0000\ndata 0\n\ndeleteall\n",
        )?;
        Ok(Self { writer })
    }

    pub(super) fn add_file(
        &mut self,
        path: &str,
        source: &mut File,
        length: u64,
        executable: bool,
        deadline: Instant,
    ) -> Result<()> {
        let mode = if executable { "100755" } else { "100644" };
        let mut header = format!("M {mode} inline \"").into_bytes();
        for byte in path.bytes() {
            if (b' '..=b'~').contains(&byte) && !matches!(byte, b'"' | b'\\') {
                header.push(byte);
            } else {
                header.extend([
                    b'\\',
                    b'0' + (byte >> 6),
                    b'0' + ((byte >> 3) & 7),
                    b'0' + (byte & 7),
                ]);
            }
        }
        header.extend_from_slice(b"\"\n");
        writeln!(&mut header, "data {length}")?;
        self.writer.write_all(&header)?;

        let mut remaining = length;
        let mut buffer = [0_u8; 64 * 1024];
        while remaining != 0 {
            ensure!(
                Instant::now() < deadline,
                "snapshot input capture timed out"
            );
            let count = remaining.min(buffer.len() as u64) as usize;
            if let Err(error) = source.read_exact(&mut buffer[..count]) {
                if error.kind() == ErrorKind::UnexpectedEof {
                    return Err(SnapshotInputsChanged("snapshot input shrank while reading").into());
                }
                return Err(error.into());
            }
            self.writer.write_all(&buffer[..count])?;
            remaining -= count as u64;
        }
        ensure!(
            Instant::now() < deadline,
            "snapshot input capture timed out"
        );
        let mut extra = [0];
        ensure!(
            source.read(&mut extra)? == 0,
            SnapshotInputsChanged("snapshot input grew while reading")
        );
        self.writer.write_all(b"\n")?;
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<File> {
        // Ask fast-import for the active root tree before closing the commit.
        // The caller still waits for a successful import before using the ID.
        self.writer.write_all(b"ls \"\"\n\ndone\n")?;
        let mut file = self
            .writer
            .into_inner()
            .map_err(|error| error.into_error())?;
        file.seek(SeekFrom::Start(0))?;
        Ok(file)
    }
}

pub(super) fn root_tree_from_output(output: &str) -> Option<&str> {
    let entry = output.strip_prefix("040000 tree ")?;
    entry
        .strip_suffix("\t\n")
        .or_else(|| entry.strip_suffix("\t\r\n"))
}
