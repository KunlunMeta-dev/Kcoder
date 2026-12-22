//! Exercise the Knowledge Hub receipt-loss flow with a bounded, loopback-only
//! relay. `--self-check` uses a fake upstream. The live run requires the existing
//! KH_LIVE_URL, KH_LIVE_USER, KH_LIVE_PASSWORD and KH_LIVE_WRITE=1 opt-in.
#[path = "../tests/support/mod.rs"]
mod support;

use anyhow::{Context, Result, anyhow, ensure};
use kcoder_config::CredentialStoreMode;
use kcoder_knowledge_hub::{
    DocUpload, KbDraft, KnowledgeHubService, ServerAddress, TransportClass, UploadFile,
    UploadSource,
};
use kcoder_types::knowledge_hub::{
    KnowledgeHubErrorCode as Code, KnowledgeHubOperationState as State,
    KnowledgeHubReconcileOutcome as Outcome,
};
use reqwest::{Client, Method, Response, Url, header::HeaderMap};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use uuid::Uuid;
use zeroize::Zeroizing;

const KB_PATH: &str = "/api/v1/knowledge-bases";
const FILE_NAME: &str = "receipt-loss.md";
const BODY_LIMIT: usize = 1024 * 1024;
const HEADER_LIMIT: usize = 16 * 1024;

#[derive(Default)]
struct Receipts {
    kb_id: Option<String>,
    doc_id: Option<String>,
    creates: usize,
    upload_attempts: usize,
    methods: Vec<Method>,
}

struct Relay {
    base_url: String,
    receipts: Arc<Mutex<Receipts>>,
    worker: JoinHandle<()>,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

struct Policy {
    endpoint: Url,
    client: Client,
    prefix: String,
    kb_name: String,
    upload_id: String,
    receipts: Arc<Mutex<Receipts>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Call {
    Ordinary,
    Create,
    Upload,
}

impl Relay {
    async fn start(server: &ServerAddress, kb_name: String, upload_id: String) -> Result<Self> {
        let endpoint = Url::parse(&server.base_url()).context("normalized upstream URL")?;
        let mut client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(35));
        if server.class() != TransportClass::Https {
            let host = endpoint.host_str().context("upstream host")?;
            let port = endpoint.port_or_known_default().context("upstream port")?;
            let resolved: Vec<_> = tokio::net::lookup_host((host, port))
                .await
                .context("resolve consented plaintext upstream")?
                .collect();
            ensure!(!resolved.is_empty(), "upstream has no address");
            for address in &resolved {
                let mut literal = endpoint.clone();
                literal
                    .set_ip_host(address.ip())
                    .map_err(|_| anyhow!("invalid upstream address"))?;
                let checked = ServerAddress::resolve(literal.as_str())
                    .await
                    .map_err(sanitized)?;
                ensure!(
                    server.class() == TransportClass::PrivateHttp
                        || checked.class() == server.class(),
                    "plaintext upstream changed address class"
                );
            }
            client = client.resolve_to_addrs(host, &resolved);
        }
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let prefix = format!("/receipt-test-{}", Uuid::new_v4().simple());
        let base_url = format!("http://{}{prefix}", listener.local_addr()?);
        let receipts = Arc::new(Mutex::new(Receipts::default()));
        let policy = Policy {
            endpoint,
            client: client.build()?,
            prefix,
            kb_name,
            upload_id,
            receipts: receipts.clone(),
        };
        let worker = tokio::spawn(async move {
            while let Ok((stream, peer)) = listener.accept().await {
                if peer.ip().is_loopback() {
                    // An unexpected route closes the owned socket without forwarding a request.
                    let _ =
                        tokio::time::timeout(Duration::from_secs(45), policy.relay(stream)).await;
                }
            }
        });
        Ok(Self {
            base_url,
            receipts,
            worker,
        })
    }
}

impl Policy {
    fn authorize(&self, request: &Request, path: &str) -> Result<Call> {
        let mut receipts = self.receipts.lock().unwrap();
        let owned_kb = receipts.kb_id.as_ref().map(|id| format!("{KB_PATH}/{id}"));
        let owned_docs = owned_kb.as_ref().map(|kb| format!("{kb}/documents"));
        let call = match request.method {
            Method::GET
                if matches!(path, "/health" | "/api/v1/server/info" | "/api/v1/auth/me")
                    || owned_kb.as_deref() == Some(path)
                    || owned_docs.as_deref() == Some(path) =>
            {
                Call::Ordinary
            }
            Method::POST
                if matches!(
                    path,
                    "/api/v1/auth/login" | "/api/v1/auth/logout" | "/api/v1/auth/refresh"
                ) =>
            {
                Call::Ordinary
            }
            Method::POST if path == KB_PATH => {
                let body: Value = serde_json::from_slice(&request.body)?;
                ensure!(
                    receipts.creates == 0 && body["name"].as_str() == Some(&self.kb_name),
                    "only the generated fixture KB can be created"
                );
                receipts.creates += 1;
                Call::Create
            }
            Method::POST if owned_docs.is_some_and(|docs| path == format!("{docs}/file")) => {
                receipts.upload_attempts += 1;
                let key = request
                    .headers
                    .get("idempotency-key")
                    .and_then(|header| header.to_str().ok());
                ensure!(
                    receipts.upload_attempts == 1 && key == Some(&self.upload_id),
                    "the relay authorizes only one identified upload"
                );
                Call::Upload
            }
            Method::DELETE if owned_kb.as_deref() == Some(path) => Call::Ordinary,
            _ => return Err(anyhow!("route is outside the owned receipt-loss fixture")),
        };
        ensure!(receipts.methods.len() < 100, "relay request limit reached");
        receipts.methods.push(request.method.clone());
        Ok(call)
    }

    async fn relay(&self, mut stream: TcpStream) -> Result<()> {
        let request = Request::read(&mut stream).await?;
        let (target, query) = request
            .target
            .split_once('?')
            .map_or((request.target.as_str(), None), |(path, query)| {
                (path, Some(query))
            });
        let path = target
            .strip_prefix(&self.prefix)
            .context("relay identity mismatch")?;
        let call = self.authorize(&request, path)?;
        let mut url = self.endpoint.clone();
        url.set_path(&format!(
            "{}{path}",
            self.endpoint.path().trim_end_matches('/')
        ));
        url.set_query(query);
        let response = self
            .client
            .request(request.method, url)
            .headers(request.headers)
            .body(request.body.to_vec())
            .send()
            .await
            .map_err(|_| anyhow!("upstream request did not complete"))?;
        let status = response.status();
        ensure!(
            !status.is_redirection(),
            "the test relay does not follow redirects"
        );
        let body = read_response(response).await?;
        if status.is_success() && call != Call::Ordinary {
            let result: Value = serde_json::from_slice(&body)?;
            let id = result["id"]
                .as_str()
                .filter(|id| {
                    !id.is_empty()
                        && id.len() <= 128
                        && id
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
                })
                .context("upstream write acknowledgement lacks an owned identifier")?;
            let mut receipts = self.receipts.lock().unwrap();
            if call == Call::Create {
                ensure!(
                    result["name"].as_str() == Some(&self.kb_name),
                    "created KB identity differs"
                );
                receipts.kb_id = Some(id.to_owned());
            } else {
                ensure!(
                    result["knowledgeBaseId"].as_str() == receipts.kb_id.as_deref()
                        && result["fileName"].as_str() == Some(FILE_NAME),
                    "upload acknowledgement is outside the test KB"
                );
                receipts.doc_id = Some(id.to_owned());
            }
        }
        if status.is_success() && call == Call::Upload {
            // A successful receipt from the real server was recorded above. Close only
            // this run's downstream connection, before publishing any response bytes.
            stream.shutdown().await?;
            return Ok(());
        }
        let header = format!(
            "HTTP/1.1 {} Test relay\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            status.as_u16(),
            body.len()
        );
        stream.write_all(header.as_bytes()).await?;
        stream.write_all(&body).await?;
        stream.shutdown().await?;
        Ok(())
    }
}

struct Request {
    method: Method,
    target: String,
    headers: HeaderMap,
    body: Zeroizing<Vec<u8>>,
}

impl Request {
    async fn read(stream: &mut TcpStream) -> Result<Self> {
        let mut reader = BufReader::new(stream);
        let mut head = Zeroizing::new(Vec::new());
        while !head.ends_with(b"\r\n\r\n") {
            ensure!(
                head.len() < HEADER_LIMIT,
                "relay request header limit reached"
            );
            head.push(reader.read_u8().await?);
        }
        let mut lines = std::str::from_utf8(&head)?.split("\r\n");
        let mut first = lines
            .next()
            .context("request line")?
            .split_ascii_whitespace();
        let method = Method::from_bytes(first.next().context("method")?.as_bytes())?;
        let target = first.next().context("target")?.to_owned();
        ensure!(
            first.next() == Some("HTTP/1.1") && first.next().is_none(),
            "unsupported HTTP request line"
        );
        let mut headers = HeaderMap::new();
        let mut length = None;
        for line in lines.take_while(|line| !line.is_empty()) {
            let (name, value) = line.split_once(':').context("header format")?;
            let name = name.to_ascii_lowercase();
            let value = value.trim();
            match name.as_str() {
                "content-length" => ensure!(
                    length.replace(value.parse::<usize>()?).is_none(),
                    "duplicate body length"
                ),
                "transfer-encoding" => {
                    return Err(anyhow!("relay requires a fixed request body length"));
                }
                "accept" | "authorization" | "content-type" | "idempotency-key"
                | "x-request-id" | "x-workspace-id" => {
                    let key = reqwest::header::HeaderName::from_bytes(name.as_bytes())?;
                    ensure!(
                        headers.insert(key, value.parse()?).is_none(),
                        "duplicate relay header"
                    );
                }
                _ => {}
            }
        }
        let length = length.unwrap_or(0);
        ensure!(length <= BODY_LIMIT, "relay request body limit reached");
        let mut body = Zeroizing::new(vec![0; length]);
        reader.read_exact(&mut body).await?;
        Ok(Self {
            method,
            target,
            headers,
            body,
        })
    }
}

async fn read_response(mut response: Response) -> Result<Zeroizing<Vec<u8>>> {
    let mut body = Zeroizing::new(Vec::new());
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow!("upstream response cannot be read"))?
    {
        ensure!(
            body.len() + chunk.len() <= BODY_LIMIT,
            "relay response body limit reached"
        );
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn sanitized(error: kcoder_knowledge_hub::SourceError) -> anyhow::Error {
    anyhow!("Knowledge Hub error: {:?} {:?}", error.code, error.reason)
}

async fn exercise(
    url: &str,
    user: &str,
    password: Zeroizing<String>,
    confirm_disappearance: bool,
) -> Result<()> {
    let server = ServerAddress::resolve(url).await.map_err(sanitized)?;
    let name = format!("kcoder-receipt-{}", Uuid::new_v4().simple());
    let operation_id = Uuid::new_v4().to_string();
    let relay = Relay::start(&server, name.clone(), operation_id.clone()).await?;
    let profile = tempfile::tempdir()?;
    let hub = support::service(
        profile.path(),
        CredentialStoreMode::Keyring,
        Arc::new(support::MemoryKeyring::default()),
    );
    let login = support::login_request(&relay.base_url, user, password.as_str());
    drop(password);
    let (connection, _) = hub.login(login).await.map_err(sanitized)?;
    let id = connection.connection_id;
    let result = exercise_owned(&hub, &relay, &id, profile.path(), &name, &operation_id).await;
    let owned_id = relay.receipts.lock().unwrap().kb_id.clone();
    let cleanup = match owned_id {
        Some(kb) => remove_owned(&hub, &id, &kb, &name, confirm_disappearance).await,
        None => Ok(()),
    };
    let logout = hub.logout(&id, None).await.map_err(sanitized);
    cleanup.with_context(|| format!("clean up generated KB {name}"))?;
    ensure!(logout?.1, "owned login was not revoked");
    println!("owned login revoked");
    result.with_context(|| format!("receipt test in generated KB {name}"))
}

async fn exercise_owned(
    hub: &KnowledgeHubService,
    relay: &Relay,
    id: &str,
    profile: &std::path::Path,
    name: &str,
    operation_id: &str,
) -> Result<()> {
    let kb = hub
        .kb_create(
            id,
            &Uuid::new_v4().to_string(),
            KbDraft {
                name: name.into(),
                classification: Some(0),
                ..KbDraft::default()
            },
        )
        .await
        .map_err(sanitized)?
        .value
        .value
        .context("fixture KB acknowledgement")?;
    ensure!(
        relay.receipts.lock().unwrap().kb_id.as_deref() == Some(kb.id.as_str()),
        "fixture identity mismatch"
    );
    let path = profile.join(FILE_NAME);
    std::fs::write(
        &path,
        format!("# Receipt-loss evidence\n\nOwned fixture {name}.\n"),
    )?;
    let file = UploadFile::from_file(std::fs::File::open(&path)?, FILE_NAME).map_err(sanitized)?;
    let error = hub
        .doc_upload(
            id,
            operation_id,
            DocUpload {
                kb_id: kb.id.clone(),
                source: UploadSource::File {
                    file,
                    relative_path: None,
                },
                title: None,
                classification: None,
            },
            None,
        )
        .await
        .err()
        .context("the lost receipt unexpectedly reached KCoder")?;
    ensure!(
        error.has_reason("unknownOutcome"),
        "disconnect did not produce unknown outcome"
    );
    let unknown = hub
        .operation_read(id, operation_id)
        .await
        .map_err(sanitized)?;
    ensure!(
        unknown.state == State::Unknown,
        "the journal did not preserve the unknown write"
    );
    let (expected_doc, begin) = {
        let receipts = relay.receipts.lock().unwrap();
        ensure!(
            receipts.upload_attempts == 1,
            "KCoder attempted a second upload before reconciliation"
        );
        (
            receipts
                .doc_id
                .clone()
                .context("missing confirmed upstream upload")?,
            receipts.methods.len(),
        )
    };
    let confirmed = hub
        .reconcile(id, operation_id)
        .await
        .map_err(sanitized)?
        .value;
    ensure!(
        confirmed.operation.state == State::Reconciled
            && confirmed.operation.outcome == Some(Outcome::Applied),
        "readback did not confirm the original upload"
    );
    ensure!(
        confirmed
            .document
            .as_ref()
            .is_some_and(|doc| doc.id == expected_doc && doc.kb_id == kb.id),
        "readback did not return the original document"
    );
    let read_count = {
        let receipts = relay.receipts.lock().unwrap();
        let reads = &receipts.methods[begin..];
        ensure!(
            !reads.is_empty() && reads.iter().all(|method| *method == Method::GET),
            "reconcile used a non-read request"
        );
        ensure!(receipts.upload_attempts == 1, "reconcile resent the upload");
        reads.len()
    };
    let actual = hub
        .doc_list(id, &kb.id, Default::default(), None, Some(20))
        .await
        .map_err(sanitized)?
        .value;
    ensure!(
        actual.next_cursor.is_none()
            && actual.items.len() == 1
            && actual.items[0].id == expected_doc,
        "the fixture KB did not contain exactly the original document"
    );
    println!(
        "{}",
        json!({"fixtureKb":name,"upstreamConfirmed":true,"journalBefore":"unknown","journalAfter":"reconciledApplied","uploadAttempts":1,"reconcileGetRequests":read_count,"documents":actual.items.len()})
    );
    Ok(())
}

async fn remove_owned(
    hub: &KnowledgeHubService,
    id: &str,
    kb: &str,
    name: &str,
    confirm_disappearance: bool,
) -> Result<()> {
    let delete = hub
        .kb_delete(id, &Uuid::new_v4().to_string(), kb, name)
        .await;
    if !confirm_disappearance {
        // The fake server returns the accepted deletion and its state is process-owned.
        delete.map_err(sanitized)?;
        return Ok(());
    }
    let disappeared = tokio::time::timeout(Duration::from_secs(150), async {
        loop {
            match hub.kb_read(id, kb).await {
                Err(error) if error.code == Code::NotFound => return,
                _ => tokio::time::sleep(Duration::from_secs(2)).await,
            }
        }
    })
    .await;
    if disappeared.is_err() {
        delete.map_err(sanitized)?;
        disappeared.context("owned KB deletion did not settle")?;
    }
    println!("owned test KB removed: {name}");
    Ok(())
}

fn required(name: &str) -> Result<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("{name} is required"))
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--self-check"] {
        let fixture = support::FakeKunlun::start().await;
        exercise(
            &fixture.base_url,
            "alice",
            Zeroizing::new(support::ALICE_PASSWORD.into()),
            false,
        )
        .await?;
        ensure!(
            fixture.active_sessions() == 0,
            "fake upstream retained an active session"
        );
        return Ok(());
    }
    ensure!(args.is_empty(), "usage: live_receipt_loss [--self-check]");
    ensure!(
        required("KH_LIVE_WRITE")? == "1",
        "explicit KH_LIVE_WRITE=1 consent is required"
    );
    exercise(
        &required("KH_LIVE_URL")?,
        &required("KH_LIVE_USER")?,
        Zeroizing::new(required("KH_LIVE_PASSWORD")?),
        true,
    )
    .await
}
