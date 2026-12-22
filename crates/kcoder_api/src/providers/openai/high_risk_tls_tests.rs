use super::*;
use std::process::Command;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio_rustls::{TlsAcceptor, rustls};

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

async fn headers(stream: &mut (impl AsyncRead + Unpin)) -> std::io::Result<()> {
    let mut bytes = [0; 8192];
    let mut used = 0;
    loop {
        let count = stream.read(&mut bytes[used..]).await?;
        if count == 0 || used + count == bytes.len() {
            return Err(std::io::Error::other("bounded fixture headers unavailable"));
        }
        used += count;
        if bytes[..used].windows(4).any(|part| part == b"\r\n\r\n") {
            return Ok(());
        }
    }
}

#[test]
fn native_provider_accepts_a_declared_machine_ca_but_rejects_an_untrusted_peer() {
    const CHILD_PROXY: &str = "KCODER_TEST_NATIVE_ROOT_PROXY";
    if let Ok(proxy) = std::env::var(CHILD_PROXY) {
        let mode = std::env::var("KCODER_TEST_NATIVE_ROOT_EXPECT").unwrap();
        let expected = matches!(mode.as_str(), "trusted" | "pinned" | "private-ca");
        let endpoint = if mode == "wrong-host" {
            "https://other.example"
        } else if mode == "wrong-port" {
            "https://compat.example:9443"
        } else {
            "https://compat.example"
        };
        runtime().block_on(async {
            let provider = OpenAiProvider::new("inert-fixture", "inert-model")
                .unwrap()
                .with_base_url(endpoint)
                .with_proxy_url(Some(proxy.clone()))
                .unwrap();
            let result = provider
                .client
                .get(format!("{endpoint}/native-ca-fixture"))
                .timeout(Duration::from_secs(3))
                .send()
                .await;
            assert_eq!(result.is_ok(), expected, "{result:?}");
            if expected {
                assert!(result.unwrap().text().await.unwrap().contains("fixture-id"));
            }
            if mode == "pinned" {
                let providers: Vec<Box<dyn Provider>> = vec![
                    Box::new(
                        crate::AnthropicProvider::new("fixture")
                            .unwrap()
                            .with_base_url(endpoint)
                            .with_proxy_url(Some(proxy.clone()))
                            .unwrap(),
                    ),
                    Box::new(
                        crate::providers::genai::GenAiProvider::new("fixture")
                            .unwrap()
                            .with_base_url(endpoint)
                            .with_proxy_url(Some(proxy.clone()))
                            .unwrap(),
                    ),
                    Box::new(
                        crate::GeminiProvider::new("fixture", "fixture-id")
                            .unwrap()
                            .with_base_url(endpoint)
                            .with_proxy_url(Some(proxy))
                            .unwrap(),
                    ),
                ];
                for client in providers {
                    let result = client
                        .discover_models(ModelDiscoveryOptions {
                            timeout: Duration::from_secs(3),
                            max_models: 10,
                        })
                        .await;
                    assert!(result.is_ok(), "{}: {result:?}", client.name());
                }
            }
        });
        return;
    }

    let owned = tempfile::tempdir().unwrap();
    let certificate_file = owned.path().join("synthetic-ca.pem");
    std::fs::write(
        &certificate_file,
        include_bytes!("../anthropic/fixtures/loopback-cert.pem"),
    )
    .unwrap();
    let empty_file = owned.path().join("untrusted.pem");
    std::fs::write(&empty_file, []).unwrap();
    let empty_directory = owned.path().join("empty-roots");
    std::fs::create_dir(&empty_directory).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        runtime().block_on(async {
            let certificate = include_bytes!("../anthropic/fixtures/loopback-cert.der").to_vec();
            let key = include_bytes!("../anthropic/fixtures/loopback-key.der").to_vec();
            let config = rustls::ServerConfig::builder_with_provider(std::sync::Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![rustls::pki_types::CertificateDer::from(certificate)],
                rustls::pki_types::PrivateKeyDer::try_from(key).unwrap(),
            )
            .unwrap();
            let acceptor = TlsAcceptor::from(std::sync::Arc::new(config));
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            for _ in 0..10 {
                let exchange = async {
                    let (mut stream, _) = listener.accept().await?;
                    headers(&mut stream).await?;
                    stream
                        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                        .await?;
                    let mut stream = acceptor.accept(stream).await?;
                    headers(&mut stream).await?;
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"data\":[{\"id\":\"fixture-id\"}],\"models\":[{\"name\":\"models/fixture-id\"}]}",
                        )
                        .await?;
                    stream.shutdown().await
                };
                if tokio::time::timeout(Duration::from_secs(5), exchange).await.is_err(){break;}
            }
        });
    });
    let name = concat!(
        module_path!(),
        "::native_provider_accepts_a_declared_machine_ca_but_rejects_an_untrusted_peer"
    );
    let name = name.split_once("::").unwrap().1;
    let outputs: Vec<_> = [
        ("trusted", certificate_file.clone()),
        ("untrusted", empty_file.clone()),
        ("pinned", empty_file.clone()),
        ("wrong-port", empty_file.clone()),
        ("wrong-leaf", certificate_file.clone()),
        ("wrong-host", empty_file.clone()),
        ("private-ca", empty_file),
    ]
    .into_iter()
    .map(|(expected, file)| {
        let profile = owned.path().join(expected);
        let dir = profile.join("gateway-certs");
        std::fs::create_dir_all(&dir).unwrap();
        if expected == "wrong-leaf" {
            // Keep the server certificate trusted by the default store. The
            // explicit pin must still win even for the same key and subject.
            let mut bytes = std::fs::read(&certificate_file).unwrap();
            let index = bytes.windows(9).position(|p| p == b"-----END ").unwrap() - 12;
            assert!(bytes[index].is_ascii_alphanumeric());
            bytes[index] = if bytes[index] == b'A' { b'B' } else { b'A' };
            std::fs::write(dir.join("compat.example-443.pem"), bytes).unwrap();
        }
        if matches!(
            expected,
            "pinned" | "wrong-port" | "private-ca" | "wrong-host"
        ) {
            let suffix = if expected == "private-ca" {
                "ca.pem"
            } else {
                "pem"
            };
            std::fs::copy(
                &certificate_file,
                dir.join(format!(
                    "{}-443.{suffix}",
                    if expected == "wrong-host" {
                        "other.example"
                    } else {
                        "compat.example"
                    }
                )),
            )
            .unwrap();
        }
        let mut command = Command::new(std::env::current_exe().unwrap());
        if expected != "pinned" {
            command
                .env("SSL_CERT_FILE", file)
                .env("SSL_CERT_DIR", &empty_directory);
        } else {
            command
                .env_remove("SSL_CERT_FILE")
                .env_remove("SSL_CERT_DIR");
        }
        command
            .env("KCODER_CONFIG_DIR", profile)
            .args(["--exact", name, "--nocapture"])
            .env(CHILD_PROXY, format!("http://{address}"))
            .env("KCODER_TEST_NATIVE_ROOT_EXPECT", expected)
            .output()
    })
    .collect();
    server.join().unwrap();
    for output in outputs {
        let output = output.unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
