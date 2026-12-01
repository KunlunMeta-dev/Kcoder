#[test]
fn streaming_capture_redacts_a_secret_split_across_reads() {
    let temporary = tempfile::tempdir().unwrap();
    let mut context = RunContext::create(
        temporary.path(),
        RunMetadata::new("streaming-log", TestTier::Unit, ModelPolicy::Forbidden),
    )
    .unwrap();
    context.register_secret("secret-value").unwrap();
    let stdout = context.root().join("stdout.log");
    let stderr = context.root().join("stderr.log");
    let mut capture = LogCapture::start(
        context.streaming_redactor(),
        ChunkReader::new([b"token=secret-".as_slice(), b"value\n".as_slice()]),
        &stdout,
        context.streaming_redactor(),
        ChunkReader::new([b"safe".as_slice()]),
        &stderr,
        DiagnosticCapture::Tail,
    )
    .unwrap();
    capture.finalize().unwrap();

    assert_eq!(fs::read_to_string(stdout).unwrap(), "token=[REDACTED]\n");
    assert_eq!(fs::read_to_string(stderr).unwrap(), "safe");
    capture.write_failure_diagnostics(&context, "capture");
    let path = context
        .case_path("capture", "failure-diagnostics.json")
        .unwrap();
    let diagnostics: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(diagnostics["stdout"]["text"], "token=[REDACTED]\n");
    assert_eq!(diagnostics["stdout"]["truncated"], false);
    assert_eq!(diagnostics["stderr"]["text"], "safe");
}

#[test]
fn diagnostics_bound_both_streams_without_truncating_the_local_logs() {
    let temporary = tempfile::tempdir().unwrap();
    let context = RunContext::create(
        temporary.path(),
        RunMetadata::new("bounded-log", TestTier::Pr, ModelPolicy::Forbidden),
    )
    .unwrap();
    let stdout = context.root().join("stdout.log");
    let stderr = context.root().join("stderr.log");
    let output = format!("hidden prefix {}end", "🚀".repeat(8192));
    let mut capture = LogCapture::start(
        context.streaming_redactor(),
        std::io::Cursor::new(output.clone()),
        &stdout,
        context.streaming_redactor(),
        std::io::Cursor::new(output.clone()),
        &stderr,
        DiagnosticCapture::Tail,
    )
    .unwrap();
    capture.finalize().unwrap();
    capture.write_failure_diagnostics(&context, "capture");
    let path = context
        .case_path("capture", "failure-diagnostics.json")
        .unwrap();
    let diagnostics: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    for channel in ["stdout", "stderr"] {
        let tail = diagnostics[channel]["text"].as_str().unwrap();
        assert_eq!(diagnostics[channel]["truncated"], true);
        assert!(tail.len() <= 16 * 1024);
        assert!(tail.ends_with("end"));
        assert!(output.ends_with(tail));
    }
    assert_eq!(fs::read_to_string(stdout).unwrap(), output);
    assert_eq!(fs::read_to_string(stderr).unwrap(), output);
}

#[test]
fn tap_diagnostics_keep_early_failures_with_redacted_and_bounded_context() {
    let temporary = tempfile::tempdir().unwrap();
    let mut context = RunContext::create(
        temporary.path(),
        RunMetadata::new("tap-log", TestTier::Full, ModelPolicy::Forbidden),
    )
    .unwrap();
    context.register_secret("tap-fixture-secret").unwrap();
    let stdout_path = context.root().join("stdout.log");
    let stderr_path = context.root().join("stderr.log");
    let large_line = format!("{}\n  ...\nok 2 - later pass\n", "🚀".repeat(9000));
    let mut capture = LogCapture::start(
        context.streaming_redactor(),
        ChunkReader::new(
            [
                b"TAP version 13\nnot ".as_slice(),
                b"ok 1 - first failure\n  ---\n  token: tap-fixture-".as_slice(),
                b"secret\n".as_slice(),
            ]
            .into_iter()
            .chain(large_line.as_bytes().chunks(8192)),
        ),
        &stdout_path,
        context.streaming_redactor(),
        std::io::Cursor::new(b""),
        &stderr_path,
        DiagnosticCapture::TapFailures,
    )
    .unwrap();
    capture.finalize().unwrap();
    #[cfg(unix)]
    {
        fs::rename(&stdout_path, context.root().join("original-stdout.log")).unwrap();
        fs::write(&stdout_path, "not ok 1 - replacement record\n").unwrap();
    }
    capture.write_failure_diagnostics(&context, "capture");
    let path = context
        .case_path("capture", "failure-diagnostics.json")
        .unwrap();
    let diagnostics = fs::read_to_string(path).unwrap();
    let value: serde_json::Value = serde_json::from_str(&diagnostics).unwrap();
    assert!(!value["stdout"]["text"].as_str().unwrap().contains("first failure"));
    let failures = value["tapFailures"]["text"].as_str().unwrap();
    assert!(failures.starts_with("not ok 1 - first failure\n"));
    assert!(!failures.contains("replacement record"));
    assert!(failures.contains("  token: [REDACTED]"));
    assert!(!failures.contains("later pass") && !diagnostics.contains("tap-fixture-secret"));
    assert!(failures.len() <= 8 * 1024);
    assert_eq!(value["tapFailures"]["truncated"], true);
}

#[test]
fn log_worker_initialization_rolls_back_before_starting_threads() {
    let temporary = tempfile::tempdir().unwrap();
    let mut context = RunContext::create(
        temporary.path(),
        RunMetadata::new("log-init-rollback", TestTier::Unit, ModelPolicy::Forbidden),
    )
    .unwrap();
    context.register_secret("worker-secret-value").unwrap();
    let stdout = temporary.path().join("stdout.log");
    let stderr = temporary.path().join("stderr.log");
    fs::create_dir(&stderr).unwrap();

    let error = LogCapture::start(
        context.streaming_redactor(),
        std::io::Cursor::new(b"worker-secret-value"),
        &stdout,
        context.streaming_redactor(),
        std::io::Cursor::new(b"safe"),
        &stderr,
        DiagnosticCapture::Disabled,
    )
    .unwrap_err();

    assert!(error.to_string().contains("创建 suite 日志失败"));
    assert!(!stdout.exists());
}

#[cfg(unix)]
#[test]
fn forced_process_tree_termination_still_finalizes_redacted_logs() {
    let temporary = tempfile::tempdir().unwrap();
    let mut context = RunContext::create(
        temporary.path(),
        RunMetadata::new("forced-log", TestTier::Unit, ModelPolicy::Forbidden),
    )
    .unwrap();
    context.register_secret("forced-secret-value").unwrap();
    let stdout_path = context.root().join("forced-stdout.log");
    let stderr_path = context.root().join("forced-stderr.log");
    let mut command = Command::new("sh");
    command
        .args(["-c", "trap '' TERM; printf 'forced-secret-'; sleep 0.05; printf 'value'; while :; do sleep 1; done"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut process = OwnedProcess::spawn_inherit_environment(&mut command).unwrap();
    let stdout = process.take_stdout().unwrap();
    let stderr = process.take_stderr().unwrap();
    let mut capture = LogCapture::start(
        context.streaming_redactor(),
        stdout,
        &stdout_path,
        context.streaming_redactor(),
        stderr,
        &stderr_path,
        DiagnosticCapture::Tail,
    )
    .unwrap();
    std::thread::sleep(Duration::from_millis(100));
    process.terminate(Duration::from_millis(50)).unwrap();
    capture.finalize().unwrap();

    assert_eq!(fs::read_to_string(stdout_path).unwrap(), "[REDACTED]");
}

struct ChunkReader {
    chunks: std::collections::VecDeque<Vec<u8>>,
}

impl ChunkReader {
    fn new<'a>(chunks: impl IntoIterator<Item = &'a [u8]>) -> Self {
        Self {
            chunks: chunks.into_iter().map(<[u8]>::to_vec).collect(),
        }
    }
}

impl Read for ChunkReader {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        let Some(chunk) = self.chunks.pop_front() else {
            return Ok(0);
        };
        output[..chunk.len()].copy_from_slice(&chunk);
        Ok(chunk.len())
    }
}
