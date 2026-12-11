//! Passwords and tokens never reach logs, errors, or stored files. Runs in its own test binary
//! because it installs a global TRACE subscriber.
mod support;

use std::io::Write;
use std::sync::{Arc, Mutex};
use support::*;

#[derive(Clone, Default)]
struct Capture(Arc<Mutex<Vec<u8>>>);

impl Write for Capture {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn files_under(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                files.push(path);
            }
        }
    }
    files
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn passwords_and_tokens_stay_out_of_logs_errors_and_records() {
    let capture = Capture::default();
    let writer = capture.clone();
    tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || writer.clone())
        .init();

    let server = FakeKunlun::start().await;
    let profile = tempfile::tempdir().unwrap();
    let hub = file_service(profile.path());
    let wrong = "Wr0ng-Secret-Value";
    let failure = hub
        .login(login_request(&server.base_url, "alice", wrong))
        .await
        .unwrap_err();
    let (connection, _) = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap();
    server.expire_access_tokens();
    hub.kb_list(&connection.connection_id, None, None, None)
        .await
        .unwrap();
    server.with(|state| state.login_failure = Some((500, "internal".into())));
    let server_failure = hub
        .login(login_request(&server.base_url, "alice", ALICE_PASSWORD))
        .await
        .unwrap_err();

    let logs = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
    let errors = format!(
        "{} {:?} {} {:?}",
        serde_json::to_string(&failure).unwrap(),
        failure,
        serde_json::to_string(&server_failure).unwrap(),
        server_failure
    );
    let records = files_under(profile.path())
        .into_iter()
        .filter(|path| !path.starts_with(profile.path().join("state/knowledge-hub/tokens")))
        .map(|path| std::fs::read_to_string(path).unwrap_or_default())
        .collect::<String>();
    for secret in [ALICE_PASSWORD, wrong] {
        assert!(!logs.contains(secret), "password leaked into logs");
        assert!(!errors.contains(secret), "password leaked into errors");
        assert!(!records.contains(secret), "password leaked into records");
    }
    let tokens = files_under(&profile.path().join("state/knowledge-hub/tokens"))
        .into_iter()
        .map(|path| std::fs::read_to_string(path).unwrap_or_default())
        .collect::<String>();
    assert!(
        !tokens.contains(ALICE_PASSWORD),
        "password stored with tokens"
    );
    for marker in ["acc-", "kr1.ref-"] {
        assert!(!logs.contains(marker), "token leaked into logs");
        assert!(
            !records.contains(marker),
            "token leaked into connection records"
        );
    }
}
