use crate::ApiErrorKind;
pub(super) fn tls(endpoint: &str) -> Result<Option<rustls::ClientConfig>, ApiErrorKind> {
    let Ok(url) = reqwest::Url::parse(endpoint) else {
        return Ok(None);
    };
    kcoder_config::gateway_tls::for_endpoint(&url).map_err(|_| ApiErrorKind::Api {
        error_type: "gateway_certificate".into(),
        message: "Cannot load the certificate enrolled for this gateway".into(),
    })
}
