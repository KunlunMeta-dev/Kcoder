use anyhow::{Context, Result};
use kcoder_test_harness::{RunContext, StreamingRedactor};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

const DIAGNOSTIC_LIMIT_BYTES: usize = 16 * 1024;
const TAP_FAILURE_LIMIT_BYTES: usize = 8 * 1024;
const TAP_LINE_LIMIT_BYTES: u64 = 1024;
const TAP_RECORD_LIMIT_LINES: usize = 28;

#[derive(Debug, Default, Serialize)]
struct LogTail {
    text: String,
    truncated: bool,
}

impl LogTail {
    fn append(&mut self, text: &str) {
        let mut omitted = (self.text.len() + text.len()).saturating_sub(DIAGNOSTIC_LIMIT_BYTES);
        self.truncated |= omitted > 0;
        if omitted >= self.text.len() {
            omitted -= self.text.len();
            while !text.is_char_boundary(omitted) {
                omitted += 1;
            }
            self.text.clear();
            self.text.push_str(&text[omitted..]);
        } else {
            while !self.text.is_char_boundary(omitted) {
                omitted += 1;
            }
            self.text.drain(..omitted);
            self.text.push_str(text);
        }
    }
}

#[derive(PartialEq, Eq)]
pub(super) enum DiagnosticCapture {
    Disabled,
    Tail,
    TapFailures,
}

#[derive(Debug)]
pub(super) struct LogCapture {
    workers: [Option<LogWorker>; 2],
    tails: [Option<LogTail>; 2],
    paths: Vec<PathBuf>,
    tap_stdout: Option<File>,
}

type LogWorker = JoinHandle<Result<Option<LogTail>>>;

impl LogCapture {
    pub(super) fn start(
        stdout_redactor: StreamingRedactor,
        stdout: impl Read + Send + 'static,
        stdout_path: &Path,
        stderr_redactor: StreamingRedactor,
        stderr: impl Read + Send + 'static,
        stderr_path: &Path,
        capture: DiagnosticCapture,
    ) -> Result<Self> {
        let stdout_writer = File::options()
            .create(true)
            .write(true)
            .truncate(true)
            .read(capture == DiagnosticCapture::TapFailures)
            .open(stdout_path)
            .with_context(|| format!("创建 suite 日志失败: {}", stdout_path.display()))?;
        // Keep the captured stream's file identity through suite cleanup.
        let tap_stdout = if capture == DiagnosticCapture::TapFailures {
            match stdout_writer.try_clone() {
                Ok(reader) => Some(reader),
                Err(error) => {
                    drop(stdout_writer);
                    let _ = fs::remove_file(stdout_path);
                    return Err(error).context("保留 suite 日志句柄失败");
                }
            }
        } else {
            None
        };
        let stderr_writer = match File::create(stderr_path) {
            Ok(writer) => writer,
            Err(error) => {
                drop(stdout_writer);
                drop(tap_stdout);
                let _ = fs::remove_file(stdout_path);
                return Err(error)
                    .with_context(|| format!("创建 suite 日志失败: {}", stderr_path.display()));
            }
        };
        let workers = [
            Some(spawn_log_worker(
                stdout,
                stdout_path.to_path_buf(),
                stdout_redactor,
                stdout_writer,
                capture != DiagnosticCapture::Disabled,
            )),
            Some(spawn_log_worker(
                stderr,
                stderr_path.to_path_buf(),
                stderr_redactor,
                stderr_writer,
                capture != DiagnosticCapture::Disabled,
            )),
        ];
        Ok(Self {
            workers,
            tails: [None, None],
            paths: vec![stdout_path.to_path_buf(), stderr_path.to_path_buf()],
            tap_stdout,
        })
    }

    pub(super) fn finalize(&mut self) -> Result<()> {
        self.finish_workers(true)
    }

    pub(super) fn poll_finished(&mut self) -> Result<()> {
        self.finish_workers(false)
    }

    pub(super) fn write_failure_diagnostics(&self, context: &RunContext, suite: &str) {
        let [Some(stdout), Some(stderr)] = &self.tails else {
            return;
        };
        let mut diagnostics = serde_json::json!({ "stdout": stdout, "stderr": stderr });
        if let Some(stdout) = &self.tap_stdout {
            match read_tap_failures(stdout) {
                Ok(failures) if !failures.text.is_empty() => {
                    diagnostics["tapFailures"] = serde_json::json!(failures);
                }
                Ok(_) => {}
                Err(error) => eprintln!(
                    "{}",
                    context.redact_text(&format!("读取 {suite} 的 TAP 诊断失败: {error}"))
                ),
            }
        }
        if let Err(error) = context.write_case_json(suite, "failure-diagnostics.json", &diagnostics)
        {
            eprintln!(
                "{}",
                context.redact_text(&format!("写入 {suite} 的测试诊断失败: {error:#}"))
            );
        }
    }

    fn finish_workers(&mut self, wait: bool) -> Result<()> {
        let mut failure = None;
        for (worker, tail) in self.workers.iter_mut().zip(&mut self.tails) {
            if !wait && worker.as_ref().is_some_and(|worker| !worker.is_finished()) {
                continue;
            }
            let Some(worker) = worker.take() else {
                continue;
            };
            match worker.join() {
                Ok(Ok(captured)) => *tail = captured,
                Ok(Err(error)) => {
                    failure.get_or_insert(error);
                }
                Err(_) => {
                    failure.get_or_insert_with(|| anyhow::anyhow!("suite 日志线程 panic"));
                }
            }
        }
        if let Some(error) = failure {
            self.delete_all();
            Err(error)
        } else {
            Ok(())
        }
    }

    fn delete_all(&self) {
        self.paths.iter().for_each(|path| {
            let _ = fs::remove_file(path);
        });
    }
}

// Read completed, already-redacted TAP logs without holding a long stdout line in memory.
fn read_tap_failures(mut stdout: &File) -> io::Result<LogTail> {
    stdout.seek(SeekFrom::Start(0))?;
    let mut reader = BufReader::new(stdout);
    let mut bytes = Vec::new();
    let mut failures = LogTail::default();
    let mut record_lines = None;
    loop {
        bytes.clear();
        let count = reader
            .by_ref()
            .take(TAP_LINE_LIMIT_BYTES)
            .read_until(b'\n', &mut bytes)?;
        if count == 0 {
            break;
        }
        let truncated_line = count as u64 == TAP_LINE_LIMIT_BYTES && !bytes.ends_with(b"\n");
        if truncated_line {
            reader.skip_until(b'\n')?;
        }
        let line = String::from_utf8_lossy(&bytes);
        let trimmed = line.trim_start();
        if trimmed.starts_with("not ok ") {
            record_lines = Some(0);
        } else if ["# Subtest:", "ok ", "1..", "# tests "]
            .into_iter()
            .any(|prefix| trimmed.starts_with(prefix))
        {
            record_lines = None;
        }
        let Some(lines) = &mut record_lines else {
            continue;
        };
        if *lines >= TAP_RECORD_LIMIT_LINES {
            failures.truncated = true;
            continue;
        }
        *lines += 1;
        let mut limit = TAP_FAILURE_LIMIT_BYTES - failures.text.len();
        if line.len() + usize::from(truncated_line) > limit {
            limit = limit.min(line.len());
            while !line.is_char_boundary(limit) {
                limit -= 1;
            }
            failures.text.push_str(&line[..limit]);
            failures.truncated = true;
            break;
        }
        failures.text.push_str(&line);
        failures.truncated |= truncated_line;
        if truncated_line {
            failures.text.push('\n');
        }
        if trimmed.trim_end() == "..." {
            record_lines = None;
        }
    }
    Ok(failures)
}

impl Drop for LogCapture {
    fn drop(&mut self) {
        if self.finalize().is_err() {
            self.delete_all();
        }
    }
}

fn spawn_log_worker(
    mut reader: impl Read + Send + 'static,
    path: PathBuf,
    mut redactor: StreamingRedactor,
    mut writer: File,
    capture_tail: bool,
) -> LogWorker {
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 8 * 1024];
        let mut tail = capture_tail.then(LogTail::default);
        loop {
            let count = reader
                .read(&mut buffer)
                .with_context(|| format!("读取 suite 日志流失败: {}", path.display()))?;
            if count == 0 {
                break;
            }
            let text = redactor.push(&buffer[..count]);
            writer
                .write_all(text.as_bytes())
                .with_context(|| format!("写入脱敏 suite 日志失败: {}", path.display()))?;
            if let Some(tail) = &mut tail {
                tail.append(&text);
            }
        }
        let text = redactor.finish();
        writer
            .write_all(text.as_bytes())
            .with_context(|| format!("完成脱敏 suite 日志失败: {}", path.display()))?;
        writer.flush()?;
        if let Some(tail) = &mut tail {
            tail.append(&text);
        }
        Ok(tail)
    })
}
