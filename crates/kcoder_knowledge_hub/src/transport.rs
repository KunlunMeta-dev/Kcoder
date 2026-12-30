//! Outbound HTTP to a knowledge server with the Knowledge Hub transport policy.
//!
//! - `https://` may reach any host; certificates are verified with the client's trust store.
//! - `http://` may reach only loopback (no warning) or private-network addresses (the
//!   connection is marked `insecureTransport`). The decision uses resolved IP addresses and is
//!   re-checked by a policy resolver on every new connection; plaintext never uses a proxy.
//! - Redirects: never cross-origin; at most three same-origin hops, and only for `GET`.
//! - Response bodies are read with a byte cap; requests have connect and total deadlines.
//!
//! Proxy handling matches the model Provider clients: `https` honors the process proxy
//! environment and the client is built without automatic redirects.
use crate::error::{SourceResult, source_error};
use kcoder_types::knowledge_hub::KnowledgeHubErrorCode as Code;
use reqwest::Method;
use serde_json::Value;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Time allowed for a streaming endpoint to answer with its response head.
pub(crate) const STREAM_HEAD_TIMEOUT: Duration = Duration::from_secs(60);
pub(crate) const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const USER_AGENT: &str = concat!("KCoder-KnowledgeHub/", env!("CARGO_PKG_VERSION"));

/// How a server address may be reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportClass {
    Https,
    /// Plain HTTP where every resolved address is loopback.
    LoopbackHttp,
    /// Plain HTTP where every resolved address is loopback or private, and at least one is private.
    PrivateHttp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AddressClass {
    Loopback,
    Private,
    Public,
}

fn classify(ip: IpAddr) -> AddressClass {
    let ip = match ip {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        other => other,
    };
    match ip {
        IpAddr::V4(v4) if v4.is_loopback() => AddressClass::Loopback,
        IpAddr::V4(v4) if v4.is_private() || v4.is_link_local() => AddressClass::Private,
        IpAddr::V6(v6) if v6.is_loopback() => AddressClass::Loopback,
        // fc00::/7 unique local and fe80::/10 link local.
        IpAddr::V6(v6)
            if (v6.segments()[0] & 0xfe00) == 0xfc00 || (v6.segments()[0] & 0xffc0) == 0xfe80 =>
        {
            AddressClass::Private
        }
        _ => AddressClass::Public,
    }
}

/// Which addresses a plaintext connection may use after the initial classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlaintextScope {
    LoopbackOnly,
    LoopbackOrPrivate,
}

impl PlaintextScope {
    fn permits(self, ip: IpAddr) -> bool {
        matches!(
            (self, classify(ip)),
            (_, AddressClass::Loopback) | (Self::LoopbackOrPrivate, AddressClass::Private)
        )
    }
}

fn https_required() -> crate::SourceError {
    source_error(
        Code::Unsupported,
        "plain HTTP is only allowed for loopback and private-network addresses; use HTTPS",
    )
    .with_reason("httpsRequired")
}

/// A validated, normalized server base URL and its transport class.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerAddress {
    base: Url,
    class: TransportClass,
}

impl ServerAddress {
    /// Normalize user input and classify it by resolving the host now.
    pub async fn resolve(input: &str) -> SourceResult<Self> {
        let base = normalize(input)?;
        let class = match base.scheme() {
            "https" => TransportClass::Https,
            _ => classify_plaintext(&base).await?,
        };
        Ok(Self { base, class })
    }

    /// Rebuild a stored address; plaintext scope comes from the recorded warning flag and is
    /// enforced again on every connection.
    pub fn from_record(base_url: &str, insecure_transport: bool) -> SourceResult<Self> {
        let base = normalize(base_url)?;
        let class = match (base.scheme(), insecure_transport) {
            ("https", _) => TransportClass::Https,
            (_, false) => TransportClass::LoopbackHttp,
            (_, true) => TransportClass::PrivateHttp,
        };
        Ok(Self { base, class })
    }

    pub fn class(&self) -> TransportClass {
        self.class
    }

    pub fn insecure_transport(&self) -> bool {
        self.class == TransportClass::PrivateHttp
    }

    /// Normalized base URL without a trailing slash.
    pub fn base_url(&self) -> String {
        self.base.as_str().trim_end_matches('/').to_owned()
    }

    /// Scheme, host and port; the identity component used for account pinning.
    pub fn origin(&self) -> String {
        self.base.origin().ascii_serialization()
    }

    fn plaintext_scope(&self) -> Option<PlaintextScope> {
        match self.class {
            TransportClass::Https => None,
            TransportClass::LoopbackHttp => Some(PlaintextScope::LoopbackOnly),
            TransportClass::PrivateHttp => Some(PlaintextScope::LoopbackOrPrivate),
        }
    }

    pub(crate) fn endpoint(&self, path: &str, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        {
            let mut parts = url
                .path_segments_mut()
                .expect("normalized http(s) base has path segments");
            parts.pop_if_empty();
            parts.extend(path.split('/').filter(|part| !part.is_empty()));
            parts.extend(segments);
        }
        url
    }
}

fn normalize(input: &str) -> SourceResult<Url> {
    let invalid = |message: &str| {
        source_error(Code::InvalidRequest, message.to_owned()).with_reason("invalidBaseUrl")
    };
    let trimmed = input.trim();
    let mut url = Url::parse(trimmed).map_err(|_| invalid("server address is not a valid URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(invalid(
            "server address must start with http:// or https://",
        ));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(invalid("server address has no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("server address must not contain credentials"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(invalid(
            "server address must not contain a query or fragment",
        ));
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(if path.is_empty() { "/" } else { &path });
    Ok(url)
}

fn dns_failed() -> crate::SourceError {
    source_error(
        Code::Unreachable,
        "the server host name could not be resolved",
    )
    .with_reason("dnsFailed")
}

async fn resolve_host(url: &Url) -> SourceResult<Vec<IpAddr>> {
    match url.host() {
        Some(url::Host::Ipv4(ip)) => Ok(vec![IpAddr::V4(ip)]),
        Some(url::Host::Ipv6(ip)) => Ok(vec![IpAddr::V6(ip)]),
        Some(url::Host::Domain(domain)) => {
            let port = url.port_or_known_default().unwrap_or(80);
            let addresses = tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| dns_failed())?
                .map(|address| address.ip())
                .collect::<Vec<_>>();
            if addresses.is_empty() {
                return Err(dns_failed());
            }
            Ok(addresses)
        }
        None => Err(dns_failed()),
    }
}

async fn classify_plaintext(url: &Url) -> SourceResult<TransportClass> {
    let classes = resolve_host(url)
        .await?
        .into_iter()
        .map(classify)
        .collect::<Vec<_>>();
    if classes.contains(&AddressClass::Public) {
        return Err(https_required());
    }
    Ok(
        if classes.iter().all(|class| *class == AddressClass::Loopback) {
            TransportClass::LoopbackHttp
        } else {
            TransportClass::PrivateHttp
        },
    )
}

/// Marker error from the policy resolver; detected in the error chain.
#[derive(Debug)]
struct PlaintextPolicyViolation;

impl std::fmt::Display for PlaintextPolicyViolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("plaintext connection resolved outside its permitted address scope")
    }
}

impl std::error::Error for PlaintextPolicyViolation {}

/// Re-resolves the host for every new plaintext connection and refuses addresses outside the
/// connection's scope, so DNS changes cannot move plaintext traffic to a public address.
struct PolicyResolver {
    scope: PlaintextScope,
}

impl reqwest::dns::Resolve for PolicyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let scope = self.scope;
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .collect::<Vec<SocketAddr>>();
            if addresses.is_empty() || !addresses.iter().all(|addr| scope.permits(addr.ip())) {
                return Err(Box::new(PlaintextPolicyViolation) as Box<_>);
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// A streamed request body (multipart upload) with a known length.
pub struct StreamBody {
    pub(crate) content_type: String,
    pub(crate) length: u64,
    pub(crate) body: reqwest::Body,
}

/// Stable identity of a write: `X-Request-ID: kcoder-<operationId>` and, for creating
/// endpoints, `Idempotency-Key: <operationId>`.
#[derive(Clone, Copy)]
pub(crate) struct WriteIdentity<'a> {
    pub operation_id: &'a str,
    pub idempotent: bool,
}

/// One request to the knowledge server. Paths are relative to the base URL.
pub(crate) struct HttpRequest<'a> {
    pub method: Method,
    pub path: &'static str,
    pub segments: Vec<&'a str>,
    pub query: Vec<(&'static str, String)>,
    pub body: Option<Value>,
    pub stream: Option<StreamBody>,
    pub bearer: Option<&'a str>,
    pub workspace_id: Option<&'a str>,
    pub write: Option<WriteIdentity<'a>>,
    pub max_body_bytes: usize,
    /// Total deadline; defaults to [`REQUEST_TIMEOUT`].
    pub timeout: Duration,
}

impl<'a> HttpRequest<'a> {
    pub fn get(path: &'static str) -> Self {
        Self {
            method: Method::GET,
            path,
            segments: Vec::new(),
            query: Vec::new(),
            body: None,
            stream: None,
            bearer: None,
            workspace_id: None,
            write: None,
            max_body_bytes: MAX_JSON_BYTES,
            timeout: REQUEST_TIMEOUT,
        }
    }

    pub fn post(path: &'static str, body: Option<Value>) -> Self {
        Self {
            method: Method::POST,
            body,
            ..Self::get(path)
        }
    }

    pub fn patch(path: &'static str, body: Value) -> Self {
        Self {
            method: Method::PATCH,
            body: Some(body),
            ..Self::get(path)
        }
    }

    pub fn delete(path: &'static str) -> Self {
        Self {
            method: Method::DELETE,
            ..Self::get(path)
        }
    }

    pub fn identified(mut self, write: WriteIdentity<'a>) -> Self {
        self.write = Some(write);
        self
    }

    pub fn segment(mut self, segment: &'a str) -> Self {
        self.segments.push(segment);
        self
    }

    pub fn query(mut self, key: &'static str, value: Option<String>) -> Self {
        if let Some(value) = value {
            self.query.push((key, value));
        }
        self
    }
}

pub(crate) struct HttpResponse {
    pub status: u16,
    pub retry_after_secs: Option<u64>,
    pub request_id: Option<String>,
    /// `Idempotent-Replayed: true`: the server answered from its idempotency record.
    pub replayed: bool,
    pub body: Vec<u8>,
}

/// HTTP client bound to one server address and its transport policy.
pub(crate) struct HttpTransport {
    client: reqwest::Client,
    address: ServerAddress,
}

impl HttpTransport {
    pub fn new(address: ServerAddress) -> SourceResult<Self> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(USER_AGENT);
        if let Some(scope) = address.plaintext_scope() {
            // IP literals bypass the resolver, so check them here as well.
            match address.base.host() {
                Some(url::Host::Ipv4(ip)) if !scope.permits(IpAddr::V4(ip)) => {
                    return Err(https_required());
                }
                Some(url::Host::Ipv6(ip)) if !scope.permits(IpAddr::V6(ip)) => {
                    return Err(https_required());
                }
                _ => {}
            }
            builder = builder
                .no_proxy()
                .dns_resolver(Arc::new(PolicyResolver { scope }));
        }
        if let Some(tls) =
            kcoder_config::gateway_tls::for_endpoint(&address.base).map_err(|_| {
                source_error(
                    Code::ServerError,
                    "could not load the certificate for this knowledge server",
                )
                .with_reason("gatewayCertificate")
            })?
        {
            builder = builder.use_preconfigured_tls(tls);
        }
        let client = builder.build().map_err(|_| {
            source_error(Code::ServerError, "could not initialize the HTTP client")
                .with_reason("clientInit")
        })?;
        Ok(Self { client, address })
    }

    pub fn address(&self) -> &ServerAddress {
        &self.address
    }

    pub async fn send(&self, mut request: HttpRequest<'_>) -> SourceResult<HttpResponse> {
        let mut url = self.address.endpoint(request.path, &request.segments);
        if !request.query.is_empty() {
            url.query_pairs_mut().extend_pairs(request.query.iter());
        }
        let origin = url.origin();
        let request_id = match request.write {
            Some(write) => format!("kcoder-{}", write.operation_id),
            None => format!("kcoder-{}", uuid::Uuid::new_v4()),
        };
        let deadline = tokio::time::Instant::now() + request.timeout;
        for hop in 0..=MAX_REDIRECTS {
            let mut builder = self
                .client
                .request(request.method.clone(), url.clone())
                .header("Accept", "application/json")
                .header("X-Request-ID", &request_id);
            if let Some(token) = request.bearer {
                builder = builder.bearer_auth(token);
            }
            if let Some(workspace) = request.workspace_id {
                builder = builder.header("X-Workspace-ID", workspace);
            }
            if let Some(write) = request.write.filter(|write| write.idempotent) {
                builder = builder.header("Idempotency-Key", write.operation_id);
            }
            if let Some(body) = &request.body {
                builder = builder.json(body);
            }
            if let Some(stream) = request.stream.take() {
                builder = builder
                    .header(reqwest::header::CONTENT_TYPE, stream.content_type)
                    .header(reqwest::header::CONTENT_LENGTH, stream.length)
                    .body(stream.body);
            }
            let response = tokio::time::timeout_at(deadline, builder.send())
                .await
                .map_err(|_| timeout_error())?
                .map_err(|error| map_send_error(&error))?;
            let status = response.status();
            if status.is_redirection() {
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| url.join(value).ok());
                let Some(next) = location else {
                    return Err(unexpected_redirect());
                };
                if next.origin() != origin {
                    return Err(source_error(
                        Code::Unsupported,
                        "the server redirected to a different origin",
                    )
                    .with_reason("crossOriginRedirect"));
                }
                if request.method != Method::GET || hop == MAX_REDIRECTS {
                    return Err(unexpected_redirect());
                }
                url = next;
                continue;
            }
            let retry_after_secs = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            let request_id = response
                .headers()
                .get("x-request-id")
                .and_then(|value| value.to_str().ok())
                .filter(|value| value.len() <= 128)
                .map(str::to_owned);
            let replayed = response
                .headers()
                .get("idempotent-replayed")
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("true"));
            let body =
                tokio::time::timeout_at(deadline, read_bounded(response, request.max_body_bytes))
                    .await
                    .map_err(|_| timeout_error())??;
            return Ok(HttpResponse {
                status: status.as_u16(),
                retry_after_secs,
                request_id,
                replayed,
                body,
            });
        }
        Err(unexpected_redirect())
    }
}

/// Outcome of opening an event stream: the live response, or a complete non-streaming
/// answer (an error envelope, `204 No Content`, ...).
pub(crate) enum StreamOpen {
    Streaming(reqwest::Response),
    Answered(HttpResponse),
}

impl HttpTransport {
    /// Open a `text/event-stream` response. The deadline covers only the response head;
    /// the caller reads the body with its own idle timeout. Redirects are never followed.
    pub async fn open_stream(&self, request: HttpRequest<'_>) -> SourceResult<StreamOpen> {
        self.open_body(request, false).await
    }

    pub async fn open_body(
        &self,
        request: HttpRequest<'_>,
        download: bool,
    ) -> SourceResult<StreamOpen> {
        let mut url = self.address.endpoint(request.path, &request.segments);
        if !request.query.is_empty() {
            url.query_pairs_mut().extend_pairs(request.query.iter());
        }
        let request_id = format!("kcoder-{}", uuid::Uuid::new_v4());
        let mut builder = self
            .client
            .request(request.method.clone(), url)
            .header(
                "Accept",
                if download {
                    "application/octet-stream, */*"
                } else {
                    "text/event-stream"
                },
            )
            .header("X-Request-ID", &request_id);
        if let Some(token) = request.bearer {
            builder = builder.bearer_auth(token);
        }
        if let Some(workspace) = request.workspace_id {
            builder = builder.header("X-Workspace-ID", workspace);
        }
        if let Some(body) = &request.body {
            builder = builder.json(body);
        }
        let response = tokio::time::timeout(STREAM_HEAD_TIMEOUT, builder.send())
            .await
            .map_err(|_| timeout_error())?
            .map_err(|error| map_send_error(&error))?;
        let status = response.status();
        if status.is_redirection() {
            return Err(unexpected_redirect());
        }
        let event_stream = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.trim_start().starts_with("text/event-stream"));
        if status.as_u16() == 200 && (download || event_stream) {
            return Ok(StreamOpen::Streaming(response));
        }
        let retry_after_secs = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok());
        let request_id = response
            .headers()
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 128)
            .map(str::to_owned);
        let body = tokio::time::timeout(
            REQUEST_TIMEOUT,
            read_bounded(response, request.max_body_bytes),
        )
        .await
        .map_err(|_| timeout_error())??;
        Ok(StreamOpen::Answered(HttpResponse {
            status: status.as_u16(),
            retry_after_secs,
            request_id,
            replayed: false,
            body,
        }))
    }
}

fn unexpected_redirect() -> crate::SourceError {
    source_error(
        Code::IncompatibleResponse,
        "the server answered with an unexpected redirect",
    )
    .with_reason("redirect")
}

fn timeout_error() -> crate::SourceError {
    source_error(
        Code::Unreachable,
        "the knowledge server did not answer in time",
    )
    .with_reason("timeout")
}

async fn read_bounded(mut response: reqwest::Response, limit: usize) -> SourceResult<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(too_large());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| map_send_error(&error))?
    {
        if body.len() + chunk.len() > limit {
            return Err(too_large());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn too_large() -> crate::SourceError {
    source_error(
        Code::IncompatibleResponse,
        "the server response exceeded the size limit",
    )
    .with_reason("responseTooLarge")
}

fn map_send_error(error: &reqwest::Error) -> crate::SourceError {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    let mut certificate = false;
    let mut dns_error = false;
    while let Some(current) = source {
        if current.is::<PlaintextPolicyViolation>() {
            return https_required();
        }
        let text = current.to_string().to_ascii_lowercase();
        // Hyper reports resolver failures on the nested ConnectError, including HTTPS.
        dns_error |= text == "dns error";
        certificate |= text.contains("certificate") || text.contains("unknownissuer");
        source = current.source();
    }
    if certificate {
        return source_error(
            Code::TlsUntrusted,
            "the server certificate is not trusted by this run target",
        );
    }
    if error.is_timeout() {
        return timeout_error();
    }
    if error.is_connect() && dns_error {
        return dns_failed();
    }
    source_error(
        Code::Unreachable,
        "could not connect to the knowledge server",
    )
    .with_reason(if error.is_connect() {
        "connect"
    } else {
        "transport"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_classified_by_ip_range() {
        let class = |text: &str| classify(text.parse().unwrap());
        assert_eq!(class("127.0.0.1"), AddressClass::Loopback);
        assert_eq!(class("::1"), AddressClass::Loopback);
        assert_eq!(class("10.1.2.3"), AddressClass::Private);
        assert_eq!(class("172.16.0.9"), AddressClass::Private);
        assert_eq!(class("192.168.1.1"), AddressClass::Private);
        assert_eq!(class("169.254.0.1"), AddressClass::Private);
        assert_eq!(class("fd00::1"), AddressClass::Private);
        assert_eq!(class("fe80::1"), AddressClass::Private);
        assert_eq!(class("::ffff:192.168.0.1"), AddressClass::Private);
        assert_eq!(class("8.8.8.8"), AddressClass::Public);
        assert_eq!(class("172.32.0.1"), AddressClass::Public);
        assert_eq!(class("2001:db8::1"), AddressClass::Public);
    }

    #[tokio::test]
    async fn https_resolution_failure_keeps_the_dns_reason_without_leaking_the_url() {
        struct OfflineResolver;
        impl reqwest::dns::Resolve for OfflineResolver {
            fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
                Box::pin(async { Err(std::io::Error::other("private resolver detail").into()) })
            }
        }
        let error = reqwest::Client::builder()
            .no_proxy()
            .dns_resolver(Arc::new(OfflineResolver))
            .build()
            .unwrap()
            .get("https://internal.invalid/private")
            .send()
            .await
            .unwrap_err();
        let mapped = map_send_error(&error);
        assert_eq!(mapped.code, Code::Unreachable);
        assert!(mapped.has_reason("dnsFailed"));
        assert!(!mapped.message.contains("private"));
    }

    #[tokio::test]
    async fn plaintext_policy_follows_resolved_addresses() {
        let loopback = ServerAddress::resolve("http://127.0.0.1:9/kb/")
            .await
            .unwrap();
        assert_eq!(loopback.class(), TransportClass::LoopbackHttp);
        assert!(!loopback.insecure_transport());
        assert_eq!(loopback.base_url(), "http://127.0.0.1:9/kb");
        let private = ServerAddress::resolve("http://192.168.10.5").await.unwrap();
        assert!(private.insecure_transport());
        let public = ServerAddress::resolve("http://8.8.8.8").await.unwrap_err();
        assert_eq!(public.code, Code::Unsupported);
        assert!(public.has_reason("httpsRequired"));
        let https = ServerAddress::resolve("https://8.8.8.8").await.unwrap();
        assert_eq!(https.class(), TransportClass::Https);
        for bad in [
            "ftp://host",
            "https://user:pw@host",
            "https://host/?q=1",
            "not a url",
        ] {
            assert!(ServerAddress::resolve(bad).await.is_err(), "{bad}");
        }
    }

    #[test]
    fn stored_plaintext_scope_cannot_widen_to_public_literals() {
        let stored = ServerAddress::from_record("http://8.8.8.8", true).unwrap();
        assert!(HttpTransport::new(stored).is_err());
        let loopback_only = ServerAddress::from_record("http://10.0.0.1", false).unwrap();
        assert!(HttpTransport::new(loopback_only).is_err());
    }

    #[test]
    fn endpoints_keep_the_base_path_and_encode_segments() {
        let address = ServerAddress::from_record("https://kb.example/root/", false).unwrap();
        let url = address.endpoint("/api/v1/documents", &["a b", "preview"]);
        assert_eq!(
            url.as_str(),
            "https://kb.example/root/api/v1/documents/a%20b/preview"
        );
    }
}
