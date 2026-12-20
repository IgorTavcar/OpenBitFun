//! Process-wide TLS crypto-provider selection and bundled-root fallback
//! helpers for OpenBitFun product clients.

/// Installs the workspace-owned ring provider before a provider-neutral TLS
/// client is constructed.
///
/// Repeated calls are safe: rustls keeps the first process-wide provider and
/// every reviewed OpenBitFun build selects ring as its only provider.
pub fn ensure_ring_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Returns true when an error chain indicates that `rustls-platform-verifier`
/// could not initialize system CA root certificates (for example, minimal Linux
/// containers without `/etc/ssl/certs/ca-certificates.crt`).
pub fn is_platform_verifier_init_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(err);
    while let Some(source) = current {
        if let Some(tls_err) = source.downcast_ref::<rustls::Error>() {
            match tls_err {
                rustls::Error::General(message) => {
                    let lower = message.to_ascii_lowercase();
                    if lower.contains("no ca certificates")
                        || lower.contains("ca root")
                        || lower.contains("platform verifier")
                    {
                        return true;
                    }
                }
                rustls::Error::Other(other) => {
                    let lower = other.to_string().to_ascii_lowercase();
                    if lower.contains("no root") || lower.contains("root store") {
                        return true;
                    }
                }
                _ => {}
            }
        }
        current = source.source();
    }
    false
}

/// Builds a `rustls::ClientConfig` backed by bundled Mozilla root certificates
/// (`webpki-roots`) and the workspace-owned ring crypto provider.
///
/// Callers use this as a fallback when platform CA roots are unavailable while
/// keeping full TLS certificate verification enabled.
#[cfg(feature = "tls-webpki-roots")]
pub fn bundled_tls_client_config(alpn_protocols: &[&[u8]]) -> rustls::ClientConfig {
    ensure_ring_crypto_provider();
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let mut config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = alpn_protocols
        .iter()
        .map(|protocol| protocol.to_vec())
        .collect();
    config
}

#[cfg(test)]
mod tests {
    use std::fmt;

    #[derive(Debug)]
    struct WrappedError(rustls::Error);

    impl fmt::Display for WrappedError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("builder error")
        }
    }

    impl std::error::Error for WrappedError {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            Some(&self.0)
        }
    }

    #[test]
    fn installs_the_workspace_owned_provider() {
        super::ensure_ring_crypto_provider();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    #[test]
    fn detects_platform_verifier_missing_ca_error_and_ignores_unrelated_errors() {
        let missing_ca = WrappedError(rustls::Error::General(
            "No CA certificates were loaded from the system".to_owned(),
        ));
        assert!(super::is_platform_verifier_init_error(&missing_ca));

        let unrelated = WrappedError(rustls::Error::General(
            "unexpected handshake alert".to_owned(),
        ));
        assert!(!super::is_platform_verifier_init_error(&unrelated));

        let io_err = std::io::Error::new(std::io::ErrorKind::InvalidInput, "bad proxy url");
        assert!(!super::is_platform_verifier_init_error(&io_err));
    }

    #[cfg(feature = "tls-webpki-roots")]
    #[test]
    fn builds_bundled_tls_client_config_with_alpn_protocols() {
        let config = super::bundled_tls_client_config(&[b"h2", b"http/1.1"]);
        assert!(config.enable_sni);
        assert_eq!(
            config.alpn_protocols,
            vec![b"h2".to_vec(), b"http/1.1".to_vec()]
        );
    }
}
