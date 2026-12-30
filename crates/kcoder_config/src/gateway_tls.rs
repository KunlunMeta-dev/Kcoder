//! Explicit, per-origin trust for user-configured services. No network enrollment.
use anyhow::{Result, ensure};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    crypto::{ring, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
};
use std::{
    io::{ErrorKind, Read},
    path::Path,
    sync::Arc,
};
use url::Url;

#[derive(Debug)]
struct GatewayCertificate {
    name: ServerName<'static>,
    certificate: CertificateDer<'static>,
    verifier: Arc<WebPkiServerVerifier>,
}

impl ServerCertVerifier for GatewayCertificate {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if name != &self.name || leaf != &self.certificate {
            return Err(Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ));
        }
        // Preserve existing private IPv4 leaf pins on Windows, including
        // appliances whose self-signed leaf has the CA bit set.
        #[cfg(windows)]
        if matches!(name, ServerName::IpAddress(rustls::pki_types::IpAddr::V4(ip)) if std::net::Ipv4Addr::from(*ip).is_private())
        {
            rustls::client::verify_server_name(
                &rustls::server::ParsedCertificate::try_from(leaf)?,
                name,
            )?;
            let valid = schannel::cert_context::CertContext::new(leaf.as_ref())
                .and_then(|context| context.is_time_valid())
                .map_err(|_| Error::InvalidCertificate(CertificateError::BadEncoding))?;
            if !valid {
                return Err(Error::InvalidCertificate(CertificateError::Expired));
            }
            return Ok(ServerCertVerified::assertion());
        }
        self.verifier
            .verify_server_cert(leaf, intermediates, name, ocsp, now)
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

/// Only install the resulting configuration on a single-origin, non-redirecting client.
pub fn for_endpoint(endpoint: &Url) -> Result<Option<ClientConfig>> {
    if endpoint.scheme() != "https" {
        return Ok(None);
    }
    from_profile(endpoint, &crate::Settings::config_dir()?)
}

fn from_profile(endpoint: &Url, profile: &Path) -> Result<Option<ClientConfig>> {
    let Some(host) = endpoint.host() else {
        return Ok(None);
    };
    let host = match host {
        url::Host::Ipv6(ip) => ip.to_string(),
        _ => host.to_string(),
    };
    let port = endpoint.port_or_known_default().unwrap_or(443);
    let stem = format!("{}-{port}", host.replace(':', "_"));
    if stem.len() > 248
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
    {
        return Ok(None);
    }
    let dir = profile.join("gateway-certs");
    if !dir.try_exists()? {
        return Ok(None);
    }
    let directory = crate::PrivateDirectory::open_existing(&dir)?;
    let mut found = None;
    for (suffix, ca) in [(".pem", false), (".ca.pem", true)] {
        let filename = format!("{stem}{suffix}");
        let file = match directory.open_single_link_regular_file(filename.as_ref()) {
            Ok(file) => file,
            Err(e)
                if e.downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == ErrorKind::NotFound) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        };
        ensure!(found.is_none(), "ambiguous gateway certificates");
        let mut bytes = Vec::new();
        file.take(65537).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 65536, "gateway certificate too large");
        let mut certs = CertificateDer::pem_slice_iter(&bytes);
        let certificate = certs
            .next()
            .ok_or_else(|| anyhow::anyhow!("missing gateway certificate"))??;
        ensure!(certs.next().is_none(), "expected one gateway certificate");
        let mut roots = rustls::RootCertStore::empty();
        roots.add(certificate.clone())?;
        let provider = Arc::new(ring::default_provider());
        let builder = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?;
        found = Some(if ca {
            builder.with_root_certificates(roots).with_no_client_auth()
        } else {
            let verifier =
                WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider).build()?;
            let name = ServerName::try_from(host.clone())?;
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(GatewayCertificate {
                    name,
                    certificate,
                    verifier,
                }))
                .with_no_client_auth()
        });
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_files_are_profile_and_port_scoped() {
        let profile = tempfile::tempdir().unwrap();
        let dir = profile.path().join("gateway-certs");
        let load = |url: &str| from_profile(&Url::parse(url).unwrap(), profile.path());
        assert!(load("https://localhost").unwrap().is_none());
        assert!(!dir.exists());
        std::fs::create_dir(&dir).unwrap();
        for (url, filename) in [
            ("https://localhost/path", "localhost-443.pem"),
            ("https://10.0.0.2:9443", "10.0.0.2-9443.pem"),
            ("https://[::1]:8443", "__1-8443.pem"),
        ] {
            std::fs::write(dir.join(filename), b"not PEM").unwrap();
            assert!(load(url).is_err());
        }
        assert!(load("https://localhost:8443").unwrap().is_none());
        assert!(
            for_endpoint(&Url::parse("http://localhost:443").unwrap())
                .unwrap()
                .is_none()
        );
    }
}
