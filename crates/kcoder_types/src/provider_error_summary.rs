/// Error diagnostics never include provider-controlled prose or identifiers.
/// Successful protocol payloads are deliberately outside this boundary.
pub const PROVIDER_ERROR_SUMMARY_MAX_BYTES: usize = 512;

/// Only constructors in this module can supply serialized diagnostic text.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(transparent)]
pub struct ProviderErrorSummary(String);

impl ProviderErrorSummary {
    pub fn new(error_type: &str, status: Option<u16>) -> Self {
        Self(provider_error_summary(error_type, status))
    }

    /// Local budget diagnostics accept only known resource names and a number,
    /// never arbitrary provider prose, payloads, or configuration identifiers.
    pub fn response_limit(resource: &str, limit: usize) -> Self {
        let resource = match resource {
            "total_decoded_bytes" => "total_decoded_bytes",
            "tool_arguments_bytes" => "tool_arguments_bytes",
            "content_blocks" => "content_blocks",
            "active_tool_calls" => "active_tool_calls",
            "wire_frame_bytes" => "wire_frame_bytes",
            "invalid_response_limits" => "invalid_response_limits",
            _ => "decoded_response",
        };
        Self(format!(
            "Provider error: provider_response_limit; {resource} exceeded (limit {limit}). Output discarded."
        ))
    }

    /// A local peer-turn authorization failure is distinct from a response from the model.
    /// A host may supply diagnostic text, so retain only the protocol's closed reason codes.
    pub fn peer_turn_authorization(reason: &str) -> Self {
        const REASONS: &[&str] = &[
            "peer_provider_invocation_busy",
            "peer_provider_response_required",
            "peer_provider_scope_turn_changed",
            "peer_provider_start_actual_stream_required",
            "peer_provider_start_already_begun",
            "peer_provider_start_already_dispatched",
            "peer_provider_start_begin_unconfirmed",
            "peer_provider_start_begin_unknown",
            "peer_provider_start_cancelled",
            "peer_provider_start_current_authorization_required",
            "peer_provider_start_current_host_required",
            "peer_provider_start_original_message_changed",
            "peer_provider_start_original_message_required",
            "peer_provider_start_original_permit_not_current",
            "peer_provider_start_original_permit_required",
            "peer_provider_start_original_record_unavailable",
            "peer_provider_start_original_read_busy",
            "peer_provider_start_owner_changed",
            "peer_provider_start_owner_ineligible",
            "peer_provider_start_owner_unavailable",
            "peer_provider_start_permit_already_owned",
            "peer_provider_start_permit_not_current",
            "peer_wake_authorization_deferred",
            "peer_wake_owner_changed",
            "target_turn_changed",
            "target_turn_history_scope_required",
            "target_turn_owner_busy",
        ];
        let code = if REASONS.contains(&reason) {
            reason
        } else {
            "peer_provider_start_unconfirmed"
        };
        Self(format!("KCoder peer turn authorization failed [{code}]"))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for ProviderErrorSummary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub fn provider_error_summary(error_type: &str, status: Option<u16>) -> String {
    let kind = safe_provider_error_type(error_type);
    let kind = match (status, kind) {
        (_, "insufficient_quota" | "billing_hard_limit_reached" | "budget_exceeded") => kind,
        (Some(401), _) => "authentication_error",
        (Some(403), _) => "permission_error",
        (Some(429), _) => "rate_limit_error",
        (Some(400 | 422), "unknown_error") => "invalid_request_error",
        (Some(404), "unknown_error") => "model_or_route",
        (Some(413), "unknown_error") => "request_too_large",
        (Some(408 | 522 | 524), "unknown_error") => "timeout_error",
        (Some(500..=599), "unknown_error") => "server_error",
        _ => kind,
    };
    match status {
        Some(status) => {
            format!("Provider error: {kind}; HTTP {status}. Response details withheld.")
        }
        None => format!("Provider error: {kind}. Response details withheld."),
    }
}

pub fn safe_provider_error_type(value: &str) -> &'static str {
    match value {
        "authentication_error" => "authentication_error",
        "permission_error" => "permission_error",
        "invalid_request_error" => "invalid_request_error",
        "request_too_large" => "request_too_large",
        "context_length_exceeded" => "context_length_exceeded",
        "rate_limit_error" => "rate_limit_error",
        "overloaded_error" => "overloaded_error",
        "server_error" => "server_error",
        "internal_server_error" => "internal_server_error",
        "service_unavailable" => "service_unavailable",
        "rate_limit_exceeded" => "rate_limit_exceeded",
        "insufficient_quota" => "insufficient_quota",
        "budget_exceeded" => "budget_exceeded",
        "native_model_budget_denied" => "native_model_budget_denied",
        "native_model_budget_unavailable" => "native_model_budget_unavailable",
        "native_model_budget_deadline" => "native_model_budget_deadline",
        "billing_hard_limit_reached" => "billing_hard_limit_reached",
        "unsupported_parameter" => "unsupported_parameter",
        "model_not_found" => "model_not_found",
        "empty_response" => "empty_response",
        "unexpected_response_format" => "unexpected_response_format",
        "invalid_first_event" => "invalid_first_event",
        "stream_incomplete" => "stream_incomplete",
        "stream_idle_timeout" => "stream_idle_timeout",
        "network_error" => "network_error",
        "model_protocol_error" => "model_protocol_error",
        "protocol_error" => "protocol_error",
        "response_parse_error" => "response_parse_error",
        "request_build_error" => "request_build_error",
        "sse_stream_error" => "sse_stream_error",
        _ => "unknown_error",
    }
}

impl crate::ApiError {
    pub fn safe_summary(&self) -> String {
        provider_error_summary(&self.error_type, None)
    }

    /// Project only error diagnostics; wire serialization remains unchanged.
    pub fn diagnostic_projection(&self) -> Self {
        Self {
            error_type: safe_provider_error_type(&self.error_type).into(),
            message: self.safe_summary(),
        }
    }
}

impl std::fmt::Debug for crate::ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.safe_summary())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn local_response_limit_diagnostics_cannot_echo_provider_text() {
        let summary = super::ProviderErrorSummary::response_limit("tool_arguments_bytes", 16);
        assert!(summary.as_str().contains("tool_arguments_bytes"));
        assert!(summary.as_str().contains("limit 16"));
        let untrusted = super::ProviderErrorSummary::response_limit(
            &"SENTINEL_PRIVATE".repeat(1000),
            usize::MAX,
        );
        assert!(!untrusted.as_str().contains("SENTINEL_PRIVATE"));
        assert!(untrusted.as_str().len() <= super::PROVIDER_ERROR_SUMMARY_MAX_BYTES);
    }

    #[test]
    fn http_summary_uses_verified_status_and_preserves_explicit_billing_errors() {
        for (status, kind) in [
            (400, "invalid_request_error"),
            (401, "authentication_error"),
            (403, "permission_error"),
            (429, "rate_limit_error"),
            (503, "server_error"),
        ] {
            let summary = super::provider_error_summary("PRIVATE_TYPE", Some(status));
            assert!(summary.contains(kind));
            assert!(summary.contains(&format!("HTTP {status}")));
            assert!(!summary.contains("PRIVATE"));
        }
        assert!(
            super::provider_error_summary("insufficient_quota", Some(429))
                .contains("insufficient_quota")
        );
        assert!(!super::provider_error_summary("network_error", None).contains("HTTP"));
    }

    #[test]
    fn provider_error_precision_retains_known_protocol_types() {
        for kind in ["model_protocol_error", "protocol_error", "budget_exceeded"] {
            assert_eq!(super::safe_provider_error_type(kind), kind);
            assert!(
                super::ProviderErrorSummary::new(kind, None)
                    .as_str()
                    .contains(kind)
            );
        }
    }

    #[test]
    fn provider_error_summary_projection_preserves_wire_payload() {
        let error = crate::ApiError {
            error_type: "SENTINEL_PRIVATE".into(),
            message: "SENTINEL_PRIVATE".repeat(1000),
        };
        assert!(
            serde_json::to_string(&error)
                .unwrap()
                .contains("SENTINEL_PRIVATE")
        );
        assert!(!format!("{error:?}").contains("SENTINEL_PRIVATE"));
        let projected = error.diagnostic_projection();
        assert!(
            !serde_json::to_string(&projected)
                .unwrap()
                .contains("SENTINEL_PRIVATE")
        );
        assert!(projected.message.len() <= super::PROVIDER_ERROR_SUMMARY_MAX_BYTES);
    }
}

#[cfg(test)]
mod native_budget_tests {
    #[test]
    fn native_budget_diagnostics_preserve_the_finite_reason_without_provider_text() {
        for kind in [
            "native_model_budget_denied",
            "native_model_budget_unavailable",
            "native_model_budget_deadline",
        ] {
            let summary = super::ProviderErrorSummary::new(kind, None);
            assert!(summary.as_str().contains(kind));
            assert!(!summary.as_str().contains("unknown_error"));
            let error = crate::ApiError {
                error_type: kind.into(),
                message: "PRIVATE_BODY_PATH_OR_CREDENTIAL".into(),
            };
            let public = error.diagnostic_projection();
            assert_eq!(public.error_type, kind);
            assert!(!public.message.contains("PRIVATE_BODY_PATH_OR_CREDENTIAL"));
        }
        assert_eq!(
            super::safe_provider_error_type("native_model_budget_denied PRIVATE_BODY"),
            "unknown_error"
        );
    }
}
