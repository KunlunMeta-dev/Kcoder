//! Resolve credentials immediately before polling each model operation.
use futures::StreamExt;
use kcoder_api::providers::ProviderPrewarm;
use kcoder_api::{
    ApiErrorKind, ModelDiscoveryOptions, Provider, ProviderModelDiscovery, ProviderStream,
    ProviderTokenCount, RejectedReasoningParameter,
};
use kcoder_types::MessagesRequest;
use std::sync::Arc;

type Resolver = Arc<dyn Fn() -> Result<Arc<dyn Provider>, ApiErrorKind> + Send + Sync>;

pub(super) struct CredentialProvider {
    metadata: Arc<dyn Provider>,
    resolve: Resolver,
}

impl CredentialProvider {
    pub(super) fn new(metadata: Arc<dyn Provider>, resolve: Resolver) -> Self {
        Self { metadata, resolve }
    }
}

pub(super) fn unavailable() -> ApiErrorKind {
    ApiErrorKind::Api {
        error_type: "authentication_error".into(),
        message: "Provider credential is unavailable or its source changed; configure credentials and start a new turn".into(),
    }
}

async fn resolve(resolver: Resolver) -> Result<Arc<dyn Provider>, ApiErrorKind> {
    tokio::task::spawn_blocking(move || resolver())
        .await
        .map_err(|_| unavailable())?
}

fn verify_private_request(
    provider: &dyn Provider,
    request: &MessagesRequest,
) -> Result<(), ApiErrorKind> {
    if request.suppress_debug_capture && !provider.supports_private_requests() {
        return Err(ApiErrorKind::Api {
            error_type: "private_request_unavailable".into(),
            message: "Provider cannot protect private request diagnostics".into(),
        });
    }
    Ok(())
}

impl Provider for CredentialProvider {
    fn name(&self) -> &'static str {
        self.metadata.name()
    }
    fn supports_private_requests(&self) -> bool {
        self.metadata.supports_private_requests()
    }
    fn response_limits(&self) -> kcoder_types::ProviderResponseLimits {
        self.metadata.response_limits()
    }
    fn endpoint(&self) -> Option<&str> {
        self.metadata.endpoint()
    }
    fn api_key_configured(&self) -> Option<bool> {
        self.metadata.api_key_configured()
    }
    fn request_timeout_secs(&self) -> Option<u64> {
        self.metadata.request_timeout_secs()
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        self.metadata.supports_client_runtime_reconfiguration()
    }
    fn supports_response_json_schema(&self) -> bool {
        self.metadata.supports_response_json_schema()
    }
    fn default_structured_reasoning_effort(
        &self,
        model: &str,
    ) -> Option<kcoder_types::ReasoningEffort> {
        self.metadata.default_structured_reasoning_effort(model)
    }
    fn supports_image_request_reduction(&self) -> bool {
        self.metadata.supports_image_request_reduction()
    }
    fn supports_reasoning_suppression(&self, parameter: RejectedReasoningParameter) -> bool {
        self.metadata.supports_reasoning_suppression(parameter)
    }
    fn prewarm(&self) -> ProviderPrewarm {
        let resolver = self.resolve.clone();
        Box::pin(async move {
            if let Ok(provider) = resolve(resolver).await {
                provider.prewarm().await;
            }
        })
    }
    fn discover_models(&self, options: ModelDiscoveryOptions) -> ProviderModelDiscovery {
        let resolver = self.resolve.clone();
        Box::pin(async move { resolve(resolver).await?.discover_models(options).await })
    }
    fn count_tokens(&self, request: MessagesRequest) -> ProviderTokenCount {
        let resolver = self.resolve.clone();
        Box::pin(async move {
            let provider = resolve(resolver).await?;
            verify_private_request(provider.as_ref(), &request)?;
            provider.count_tokens(request).await
        })
    }
    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let resolver = self.resolve.clone();
        Ok(Box::pin(async_stream::stream! {
            let provider = match resolve(resolver).await {
                Ok(provider) => provider,
                Err(error) => { yield Err(error); return; }
            };
            if let Err(error) = verify_private_request(provider.as_ref(), &request) {
                yield Err(error);
                return;
            }
            let mut stream = match provider.stream_messages(request) {
                Ok(stream) => stream,
                Err(error) => { yield Err(error); return; }
            };
            while let Some(event) = stream.next().await { yield event; }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct Fixture(Arc<AtomicUsize>);
    impl Provider for Fixture {
        fn name(&self) -> &'static str {
            "fixture"
        }
        fn supports_response_json_schema(&self) -> bool {
            true
        }
        fn supports_private_requests(&self) -> bool {
            true
        }
        fn supports_image_request_reduction(&self) -> bool {
            true
        }
        fn default_structured_reasoning_effort(
            &self,
            model: &str,
        ) -> Option<kcoder_types::ReasoningEffort> {
            (model == "fixture-model").then_some(kcoder_types::ReasoningEffort::Low)
        }
        fn endpoint(&self) -> Option<&str> {
            Some("http://fixture.invalid")
        }
        fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(Box::pin(futures::stream::empty()))
        }
    }

    #[tokio::test]
    async fn revocation_is_checked_when_polled_and_before_every_operation() {
        let calls = Arc::new(AtomicUsize::new(0));
        let revoked = Arc::new(AtomicBool::new(false));
        let transport: Arc<dyn Provider> = Arc::new(Fixture(calls.clone()));
        let resolver_transport = transport.clone();
        let resolver_revoked = revoked.clone();
        let provider = CredentialProvider::new(
            transport,
            Arc::new(move || {
                if resolver_revoked.load(Ordering::SeqCst) {
                    Err(unavailable())
                } else {
                    Ok(resolver_transport.clone())
                }
            }),
        );
        assert!(provider.supports_response_json_schema());
        assert!(provider.supports_private_requests());
        assert_eq!(provider.endpoint(), Some("http://fixture.invalid"));
        let request = MessagesRequest::new("fixture-model", vec![]);
        assert!(
            provider
                .stream_messages(request.clone())
                .unwrap()
                .next()
                .await
                .is_none()
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let mut pending = provider.stream_messages(request.clone()).unwrap();
        revoked.store(true, Ordering::SeqCst);
        assert!(pending.next().await.unwrap().is_err());
        assert!(provider.count_tokens(request).await.is_err());
        assert!(
            provider
                .discover_models(ModelDiscoveryOptions {
                    timeout: std::time::Duration::from_secs(1),
                    max_models: 1,
                })
                .await
                .is_err()
        );
        provider.prewarm().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn private_capability_is_metadata_and_revocation_still_precedes_private_payloads() {
        let calls = Arc::new(AtomicUsize::new(0));
        let resolutions = Arc::new(AtomicUsize::new(0));
        let revoked = Arc::new(AtomicBool::new(false));
        let transport: Arc<dyn Provider> = Arc::new(Fixture(calls.clone()));
        let resolved_transport = transport.clone();
        let observed_resolutions = resolutions.clone();
        let observed_revocation = revoked.clone();
        let provider = CredentialProvider::new(
            transport,
            Arc::new(move || {
                observed_resolutions.fetch_add(1, Ordering::SeqCst);
                if observed_revocation.load(Ordering::SeqCst) {
                    Err(unavailable())
                } else {
                    Ok(resolved_transport.clone())
                }
            }),
        );
        assert!(provider.supports_private_requests());
        assert!(provider.supports_image_request_reduction());
        assert_eq!(
            provider.default_structured_reasoning_effort("fixture-model"),
            Some(kcoder_types::ReasoningEffort::Low)
        );
        assert_eq!(resolutions.load(Ordering::SeqCst), 0);
        let mut request = MessagesRequest::new("fixture-model", vec![]);
        request.suppress_debug_capture = true;
        assert!(
            provider
                .stream_messages(request.clone())
                .unwrap()
                .next()
                .await
                .is_none()
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let mut pending = provider.stream_messages(request.clone()).unwrap();
        revoked.store(true, Ordering::SeqCst);
        assert!(pending.next().await.unwrap().is_err());
        assert!(provider.count_tokens(request).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(resolutions.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_replacement_without_private_support_never_receives_private_payloads() {
        struct PublicOnly(Arc<AtomicUsize>);
        impl Provider for PublicOnly {
            fn name(&self) -> &'static str {
                "public-only"
            }
            fn stream_messages(&self, _: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(Box::pin(futures::stream::empty()))
            }
            fn count_tokens(&self, _: MessagesRequest) -> ProviderTokenCount {
                self.0.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(None) })
            }
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let metadata: Arc<dyn Provider> = Arc::new(Fixture(Arc::new(AtomicUsize::new(0))));
        let replacement: Arc<dyn Provider> = Arc::new(PublicOnly(calls.clone()));
        let provider = CredentialProvider::new(metadata, Arc::new(move || Ok(replacement.clone())));
        assert!(provider.supports_private_requests());
        let mut request = MessagesRequest::new("fixture-model", vec![]);
        request.suppress_debug_capture = true;
        assert!(
            provider
                .stream_messages(request.clone())
                .unwrap()
                .next()
                .await
                .unwrap()
                .is_err()
        );
        assert!(provider.count_tokens(request.clone()).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        request.suppress_debug_capture = false;
        assert!(
            provider
                .stream_messages(request.clone())
                .unwrap()
                .next()
                .await
                .is_none()
        );
        assert!(provider.count_tokens(request).await.unwrap().is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
