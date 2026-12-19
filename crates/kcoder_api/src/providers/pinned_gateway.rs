//! An explicitly enrolled private gateway can use a leaf certificate in the user's
//! KCoder settings directory. Never enroll a certificate from a network response here.
use crate::ApiErrorKind;
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme,
    client::{
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        verify_server_name,
    },
    crypto::{ring, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
    server::ParsedCertificate,
};
use std::{io::ErrorKind, net::Ipv4Addr, sync::Arc};

#[derive(Debug)]
struct GatewayCertificate {
    address: Ipv4Addr,
    certificate: CertificateDer<'static>,
}

impl ServerCertVerifier for GatewayCertificate {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if name != &ServerName::from(std::net::IpAddr::V4(self.address))
            || leaf != &self.certificate
        {
            return Err(Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ));
        }
        verify_server_name(&ParsedCertificate::try_from(leaf)?, name)?;
        let valid = schannel::cert_context::CertContext::new(leaf.as_ref())
            .and_then(|context| context.is_time_valid())
            .map_err(|_| Error::InvalidCertificate(CertificateError::BadEncoding))?;
        if !valid {
            return Err(Error::InvalidCertificate(CertificateError::Expired));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(
            msg,
            cert,
            dss,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            msg,
            cert,
            dss,
            &ring::default_provider().signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub(super) fn tls(endpoint: &str) -> Result<Option<ClientConfig>, ApiErrorKind> {
    let Ok(url) = reqwest::Url::parse(endpoint) else {
        return Ok(None);
    };
    let Some(address) = url
        .host_str()
        .and_then(|host| host.parse::<Ipv4Addr>().ok())
    else {
        return Ok(None);
    };
    if url.scheme() != "https" || !address.is_private() {
        return Ok(None);
    }
    let Some(home) = dirs::home_dir() else {
        return Ok(None);
    };
    let port = url.port_or_known_default().unwrap_or(443);
    let file = home
        .join(".config/kcoder/gateway-certs")
        .join(format!("{address}-{port}.pem"));
    let invalid = || ApiErrorKind::Api {
        error_type: "gateway_certificate".into(),
        message: "Cannot load the certificate enrolled for this gateway".into(),
    };
    let pem = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid()),
    };
    let certificate = CertificateDer::from_pem_slice(&pem).map_err(|_| invalid())?;
    let config = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|_| invalid())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(GatewayCertificate {
            address,
            certificate,
        }))
        .with_no_client_auth();
    Ok(Some(config))
}
