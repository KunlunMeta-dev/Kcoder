//! Exact, body-free destination observations shared by local and private routes.
use super::*;
use kcoder_app_protocol::cross_session_router::{
    PeerRouterQueryOriginalDetailsResultV1, SignedPeerMessageAttestationV1,
};
use kcoder_state::cross_session_messages::OriginalReceiptQuery;

impl PeerMessageService {
    /// Both Gateway transports must confirm the exact request they dispatched.
    /// A missing or mismatched response after dispatch is an unknown outcome.
    pub(crate) fn verify_gateway_send(
        value: &serde_json::Value,
        source: &SessionAddressV1,
        intent: &AgentMessageIntent,
    ) -> Result<()> {
        let receipt: AgentMessageReceipt = serde_json::from_value(value.clone())?;
        ensure!(
            receipt.client_message_id == intent.client_message_id
                && receipt.source_address.as_ref() == Some(source)
                && receipt.target_address == intent.target_address
                && receipt.target_thread_id == intent.target_thread_id
                && receipt.reply_to_message_id == intent.reply_to_message_id
                && receipt.response.is_some() == intent.response.is_some()
                && receipt
                    .response
                    .as_ref()
                    .is_none_or(|response| response.valid_for(&intent.target_thread_id)),
            "peer_gateway_receipt_scope_changed"
        );
        Ok(())
    }

    pub(crate) fn verify_gateway_get(
        value: &serde_json::Value,
        source: &SessionAddressV1,
        query: &AgentMessageGetParams,
    ) -> Result<()> {
        use kcoder_app_protocol::cross_session_messages::AgentMessageGetResult;
        let result: AgentMessageGetResult = serde_json::from_value(value.clone())?;
        if let AgentMessageGetResult::Found { receipt } = result {
            ensure!(
                receipt.source_address.as_ref() == Some(source)
                    && receipt
                        .response
                        .as_ref()
                        .is_none_or(|response| response.valid_for(&receipt.target_thread_id))
                    && query
                        .client_message_id
                        .as_ref()
                        .is_none_or(|id| id == &receipt.client_message_id)
                    && query
                        .message_id
                        .as_ref()
                        .is_none_or(|id| id == &receipt.message_id),
                "peer_gateway_receipt_scope_changed"
            );
        }
        Ok(())
    }

    pub(in crate::app_server::session_messages) fn query_original_receipt_details(
        &self,
        source_identity: &PeerRouterIdentityV1,
        attestation: &SignedPeerMessageAttestationV1,
        query: &AgentMessageGetParams,
        verify: impl Fn() -> Result<()>,
    ) -> Result<PeerRouterQueryOriginalDetailsResultV1> {
        verify()?;
        self.authority()?.verify()?;
        super::super::router_store::verify_peer_attestation(attestation, source_identity)?;
        let claims = &attestation.claims;
        ensure!(
            self.identity()?.contains(&claims.destination),
            "peer_router_destination_scope_changed"
        );
        query.validate().map_err(anyhow::Error::msg)?;
        ensure!(
            query
                .client_message_id
                .as_ref()
                .is_none_or(|id| id == &claims.client_message_id),
            "peer_router_query_identity_changed"
        );
        let source = CrossSessionMessageSource {
            thread_id: claims.source_address.thread_id.clone(),
            principal_id: format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&(
                    "kcoder.peer-message.source.v1",
                    &source_identity.target_id,
                    &source_identity.identity_epoch,
                ))?)
            ),
            address: Some(claims.source_address.clone()),
        };
        let queue = self.mailbox()?;
        let store_authority = self.authority()?;
        let store = store_authority.store()?;
        let binding = super::super::receipt_read::read_current(|| {
            verify()?;
            self.authority()?.verify()?;
            queue.original_receipt_summary(&OriginalReceiptQuery {
                source: &source,
                client_message_id: &claims.client_message_id,
                message_id: query.message_id.as_deref(),
                destination: &claims.destination,
                mode: claims.mode,
                expected_turn_id: claims.expected_turn_id.as_deref(),
                reply_to_message_id: claims.reply_to_message_id.as_deref(),
                response: claims.response,
                body_sha256: &claims.body_sha256,
            })
        })?;
        let Some(binding) = binding else {
            verify()?;
            self.authority()?.verify()?;
            return Ok(PeerRouterQueryOriginalDetailsResultV1::default());
        };
        ensure!(
            claims.response.is_some() == binding.receipt.response.is_some()
                && binding
                    .receipt
                    .response
                    .as_ref()
                    .is_none_or(|response| response.valid_for(&claims.destination.thread_id)),
            "peer_router_response_scope_changed"
        );
        if let Some(incoming) =
            store.read_incoming(&claims.source_address, &claims.client_message_id)?
        {
            ensure!(
                incoming.attestation == *attestation
                    && incoming.source_identity == *source_identity,
                "peer_router_original_provenance_changed"
            );
        } else {
            // Existing same-profile direct deliveries carry their original source
            // operation, not an imported route. Remote sources cannot take this lane.
            ensure!(
                self.identity()?.contains(&claims.source_address),
                "peer_router_original_provenance_unknown"
            );
            let operation = self.verify_local_receipt_binding(&binding)?;
            ensure!(
                operation.attestation == *attestation,
                "peer_router_original_provenance_changed"
            );
        }
        ensure!(
            [binding.created_at_ms, binding.expires_at_ms]
                .into_iter()
                .flatten()
                .all(|time| time < (1 << 53)),
            "peer_router_original_time_invalid"
        );
        verify()?;
        self.authority()?.verify()?;
        Ok(PeerRouterQueryOriginalDetailsResultV1 {
            receipt: Some(binding.receipt),
            created_at_ms: binding.created_at_ms,
            expires_at_ms: binding.expires_at_ms,
        })
    }

    /// The local caller must own this Source and its current tool authorization.
    /// This method only observes an original same-namespace destination.
    pub(crate) fn local_outgoing_receipt_details(
        &self,
        operation: &PeerRouterOperationV1,
    ) -> Result<PeerRouterQueryOriginalDetailsResultV1> {
        let identity = self.identity()?;
        ensure!(
            identity.contains(&operation.source_address)
                && identity.contains(&operation.destination),
            "peer_message_remote_destination_requires_route"
        );
        super::super::router_store::verify_peer_attestation(&operation.attestation, &identity)?;
        let authority = self.authority()?;
        let original = authority
            .store()?
            .read_operation(&operation.operation_id)?
            .context("peer_message_original_operation_missing")?;
        ensure!(
            original.attestation == operation.attestation
                && original.source_address == operation.source_address
                && original.destination == operation.destination
                && original.body_sha256 == operation.body_sha256,
            "peer_message_original_intent_changed"
        );
        let details = self.query_original_receipt_details(
            &identity,
            &original.attestation,
            &AgentMessageGetParams {
                message_id: None,
                client_message_id: Some(original.attestation.claims.client_message_id.clone()),
            },
            || self.authority()?.verify(),
        )?;
        if let Some(receipt) = &details.receipt {
            super::super::router_store::validate_receipt(&original, receipt)?;
        }
        Ok(details)
    }

    /// Read an outgoing receipt from this host's own durable facts when the
    /// original operation's destination is also this host. Same-host sends are
    /// admitted locally (never through the parent router), so their receipts are
    /// read locally too: this keeps reads independent of whether the parent
    /// router can currently attribute the caller's turn to a client owner, e.g.
    /// while a Native peer-driven turn processes an inbound message.
    ///
    /// The caller must already own this Source and its current tool
    /// authorization; this grants nothing and never writes either store.
    /// A remote destination or an unknown operation still requires the route.
    pub(crate) fn local_outgoing_receipt(
        &self,
        source: &SessionAddressV1,
        query: &AgentMessageGetParams,
    ) -> Result<OutgoingReceiptRead> {
        query.validate().map_err(anyhow::Error::msg)?;
        let identity = self.identity()?;
        ensure!(
            identity.contains(source) && self.address(&source.thread_id)? == *source,
            "peer_message_source_scope_changed"
        );
        let operation = self
            .authority()?
            .store()?
            .find_source_operation(source, query)?;
        let Some(operation) = operation else {
            return Ok(OutgoingReceiptRead::RequiresRoute);
        };
        if !identity.contains(&operation.destination) {
            return Ok(OutgoingReceiptRead::RequiresRoute);
        }
        if operation.stage == kcoder_app_protocol::cross_session_router::PeerRouterStageV1::Prepared
        {
            // Same answer as the routed reader: nothing was dispatched yet.
            return Ok(OutgoingReceiptRead::Local(None));
        }
        let details = self.local_outgoing_receipt_details(&operation)?;
        // Absence after dispatch is not evidence that admission never happened.
        let receipt = details
            .receipt
            .context("peer_message_original_receipt_unconfirmed")?;
        if let Some(id) = query.message_id.as_deref() {
            ensure!(
                receipt.message_id == id,
                "peer_message_original_receipt_unconfirmed"
            );
        }
        Ok(OutgoingReceiptRead::Local(Some(Box::new(receipt))))
    }
}

/// Where an outgoing receipt can be confirmed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OutgoingReceiptRead {
    /// Observed in this host's destination mailbox (or never dispatched).
    Local(Option<Box<AgentMessageReceipt>>),
    /// Only the authenticated parent route can confirm it.
    RequiresRoute,
}
