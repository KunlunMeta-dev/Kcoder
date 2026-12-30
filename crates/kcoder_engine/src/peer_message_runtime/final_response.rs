//! Correlate only fresh, host-committed handoffs with the exact consuming stream.
//! A historical peer row or the latest assistant answer is never a delivery grant.
use super::{PeerMessageCall, QueryEngine};
use crate::EngineEvent;
use crate::tool_batch_runtime::{ToolExecutionScope, ToolInvocationOrigin};
use kcoder_state::{AppStateLifecycleIdentity, peer_agent_history::PeerHistoryCommitWitness};
use kcoder_types::{
    ContentBlock, SharedMessages, TurnAttemptIdentity, TurnAttemptStatus,
    cross_session_messages::AgentMessageResponse, peer_agent_message::PeerAgentMessageV1,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::Duration,
};

struct Request {
    owner: AppStateLifecycleIdentity,
    peer: PeerAgentMessageV1,
    history_uuid: String,
    attempt: Option<TurnAttemptIdentity>,
    seen: bool,
}

#[derive(Clone, Default)]
pub(crate) struct FinalRequests(Arc<Mutex<BTreeMap<String, Request>>>);

pub(crate) struct BoundRequests<'a> {
    requests: &'a FinalRequests,
    owner: &'a AppStateLifecycleIdentity,
    attempt: &'a TurnAttemptIdentity,
}

impl BoundRequests<'_> {
    pub(crate) fn pending(&self) -> bool {
        let entries = self.requests.0.lock().unwrap_or_else(|e| e.into_inner());
        entries
            .values()
            .any(|r| r.attempt.as_ref() == Some(self.attempt) && r.owner.same_lifecycle(self.owner))
    }
}

impl Drop for BoundRequests<'_> {
    fn drop(&mut self) {
        // A dropped stream is not a completion. Never reuse its requests on
        // a later attempt, or discard idle items awaiting their first turn.
        self.requests.take(self.attempt, self.owner);
    }
}

impl FinalRequests {
    pub(crate) fn bind<'a>(
        &'a self,
        owner: &'a AppStateLifecycleIdentity,
        attempt: &'a TurnAttemptIdentity,
    ) -> BoundRequests<'a> {
        BoundRequests {
            requests: self,
            owner,
            attempt,
        }
    }

    pub(super) fn observe_deliveries(
        &self,
        call: &PeerMessageCall,
        witnesses: &[PeerHistoryCommitWitness],
    ) {
        for witness in witnesses {
            if !witness.requests_final_response() || !witness.newly_inserted_into_context() {
                continue;
            }
            let Some((peer, _)) = witness.message().peer_agent_data() else {
                continue;
            };
            if peer.reply_to_message_id.is_some()
                || peer.target_thread_id != call.state.session_id()
            {
                continue;
            }
            let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
            entries.retain(|_, r| r.owner.same_lifecycle(&call.owner));
            entries
                .entry(peer.message_id.clone())
                .or_insert_with(|| Request {
                    owner: call.owner.clone(),
                    peer: peer.clone(),
                    history_uuid: witness.history_uuid().to_owned(),
                    attempt: if call.idle {
                        None
                    } else {
                        call.attempt.clone()
                    },
                    seen: false,
                });
        }
    }

    pub(super) fn observe_request(&self, call: &PeerMessageCall, messages: &SharedMessages) {
        let Some(attempt) = call.attempt.as_ref() else {
            return;
        };
        let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if entries.is_empty() {
            return;
        }
        for message in messages.iter().filter(|m| m.has_peer_agent_metadata()) {
            let Some((peer, _)) = message.peer_agent_data() else {
                continue;
            };
            let Some(entry) = entries.get_mut(&peer.message_id) else {
                continue;
            };
            if entry.peer == *peer
                && entry.owner.same_lifecycle(&call.owner)
                && entry.attempt.as_ref().is_none_or(|bound| bound == attempt)
            {
                entry.attempt = Some(attempt.clone());
                entry.seen = true;
            }
        }
    }

    fn take(
        &self,
        attempt: &TurnAttemptIdentity,
        owner: &AppStateLifecycleIdentity,
    ) -> Vec<Request> {
        let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
        entries
            .extract_if(.., |_, r| {
                r.attempt.as_ref() == Some(attempt) && r.owner.same_lifecycle(owner)
            })
            .map(|(_, r)| r)
            .collect()
    }
}

#[derive(Default)]
pub(crate) struct ReplyObservations {
    answered: BTreeSet<String>,
    has_final_text: bool,
    incomplete: bool,
}

impl ReplyObservations {
    pub(crate) fn observe(&mut self, event: &EngineEvent) {
        match event {
            EngineEvent::ToolInputReset => {
                self.has_final_text = false;
                self.incomplete = false;
            }
            EngineEvent::AssistantStopReason {
                reason: "max_tokens" | "refusal" | "pause_turn" | "tool_use",
            } => {
                self.incomplete = true;
            }
            EngineEvent::AssistantMessageStarted
            | EngineEvent::ToolUseStarted { .. }
            | EngineEvent::ProviderRetry(_) => self.has_final_text = false,
            EngineEvent::AssistantTextDelta(text) if !text.trim().is_empty() => {
                self.has_final_text = true
            }
            EngineEvent::ToolResult { name, output, .. }
                if name == "SendSessionMessage" && !output.is_error =>
            {
                if let [ContentBlock::Text { text }] = output.content.as_slice()
                    && let Ok(result) = serde_json::from_str::<serde_json::Value>(text)
                {
                    let receipt = result.get("receipt").unwrap_or(&result);
                    if matches!(
                        receipt["status"].as_str(),
                        Some("queued" | "delivering" | "applied" | "unknown")
                    ) && let Some(id) = receipt["replyToMessageId"].as_str()
                    {
                        self.answered.insert(id.to_owned());
                    }
                }
            }
            _ => {}
        }
    }
    fn result(
        &self,
        attempt: &TurnAttemptIdentity,
        status: &TurnAttemptStatus,
        seen: bool,
    ) -> Option<AgentMessageResponse> {
        let attempt = attempt.clone();
        match status {
            TurnAttemptStatus::Completed if seen && self.has_final_text && !self.incomplete => {
                Some(AgentMessageResponse::Completed { attempt })
            }
            TurnAttemptStatus::Completed => Some(AgentMessageResponse::NoResponse { attempt }),
            TurnAttemptStatus::Interrupted | TurnAttemptStatus::Failed => {
                Some(AgentMessageResponse::Interrupted {
                    attempt,
                    reason_code: status.as_str().to_owned(),
                })
            }
            _ => None,
        }
    }
}

fn notification(
    peer: &PeerAgentMessageV1,
    attempt: &TurnAttemptIdentity,
    result: &AgentMessageResponse,
) -> serde_json::Value {
    // A single turn may contain private user input and requests from multiple
    // senders. Only the status and its exact reference can be returned here.
    let correlation = format!(
        "peer-final-{:x}",
        Sha256::digest(peer.message_id.as_bytes())
    );
    let mut input = json!({
        "clientMessageId":correlation, "targetThreadId":peer.source_thread_id,
        "replyToMessageId":peer.message_id,"mode":"wake_if_idle",
        "text":format!("[KCoder] Peer turn result {}. This is a status notification. Do not reply to it.",
            json!({"messageId":peer.message_id,"turnId":attempt.turn_id,"attemptId":attempt.attempt_id,
                   "status":json!(result)["status"],"reasonCode":json!(result)["reasonCode"]}))
    });
    if let Some(address) = &peer.source_address {
        input["targetAddress"] = json!(address);
    }
    input
}

impl QueryEngine {
    pub(crate) async fn finish_peer_requests(
        &self,
        owner: &AppStateLifecycleIdentity,
        attempt: &TurnAttemptIdentity,
        status: &TurnAttemptStatus,
        observations: &ReplyObservations,
    ) {
        let Some(host) = self.peer_message_host.as_ref() else {
            return;
        };
        let requests = self.peer_final_requests.take(attempt, owner);
        if requests.is_empty()
            || owner.try_matches(&self.state) != Some(true)
            || self.state.current_history_attempt_identity().as_ref() != Some(attempt)
        {
            return;
        }
        if self.state.flush_history().await.is_err() {
            tracing::warn!(code = "peer_response_history_unconfirmed");
            return;
        }
        // One time budget for all reverse notifications. A slow sender cannot
        // make the original turn wait for a full timeout per delegated item.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        for request in requests {
            let Some(result) = observations.result(attempt, status, request.seen) else {
                continue;
            };
            let peer = &request.peer;
            if host
                .record_final_response(
                    owner,
                    &peer.message_id,
                    &request.history_uuid,
                    result.clone(),
                )
                .await
                .is_err()
            {
                tracing::warn!(code = "peer_response_receipt_unconfirmed");
                continue;
            }
            if observations.answered.contains(&peer.message_id) {
                continue;
            }
            if self.cancel_token().is_cancelled()
                || !self.is_peer_target_owner()
                || owner.try_matches(&self.state) != Some(true)
                || tokio::time::Instant::now() >= deadline
            {
                tracing::warn!(code = "peer_response_notification_not_admitted");
                continue;
            }
            let input = notification(peer, attempt, &result);
            let id = input["clientMessageId"].as_str().unwrap().to_owned();
            // Use the normal registered tool, policy, hooks, source and reverse
            // route. A status notice cannot prompt for more access or retry.
            let active_tools = self.active_tool_registry();
            if self
                .deferred_direct_call_error("SendSessionMessage", &active_tools)
                .is_some()
            {
                tracing::warn!(code = "peer_response_notification_unavailable");
                continue;
            }
            let send = self.execute_tool_in_scope(
                &id,
                "SendSessionMessage",
                input,
                &kcoder_permissions::AutoDenyPrompt,
                ToolExecutionScope {
                    active_tools: &active_tools,
                    arrangement_mode: self.is_arrangement_mode_active(),
                    origin: ToolInvocationOrigin::PeerNotice,
                    wait_shortening: None,
                },
            );
            let failure = match tokio::time::timeout_at(deadline, send).await {
                Ok(Ok((output, _, _, _))) if !output.is_error => continue,
                Ok(Ok(_)) => "tool_refused",
                Ok(Err(_)) => "tool_unavailable",
                Err(_) => "timeout",
            };
            tracing::warn!(code = "peer_response_notification_unconfirmed", failure);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_tools::ToolOutput;
    use kcoder_types::Message;

    fn identity(turn: &str) -> TurnAttemptIdentity {
        TurnAttemptIdentity {
            thread_id: "worker".into(),
            turn_id: turn.into(),
            attempt_id: format!("attempt-{turn}"),
        }
    }

    fn peer(id: &str) -> PeerAgentMessageV1 {
        PeerAgentMessageV1::for_text(
            id.into(),
            "requester".into(),
            "worker".into(),
            1,
            "private input",
        )
        .unwrap()
    }

    #[test]
    fn separate_attempts_can_finish_in_reverse_without_double_notification() {
        let root = tempfile::tempdir().unwrap();
        let state = kcoder_state::AppState::new(root.path());
        let owner = state.inspection_lifecycle_identity();
        let tracker = FinalRequests::default();
        let first = identity("first");
        let second = identity("second");
        for (id, attempt) in [("A", Some(first.clone())), ("B", None)] {
            tracker.0.lock().unwrap().insert(
                id.into(),
                Request {
                    owner: owner.clone(),
                    peer: peer(id),
                    history_uuid: id.into(),
                    attempt,
                    seen: false,
                },
            );
        }
        let mut call = PeerMessageCall::observe_owner(state, owner.clone()).unwrap();
        call.attempt = Some(second.clone());
        let mut context = SharedMessages::default();
        for id in ["A", "B"] {
            context.push(Message::peer_agent_text(peer(id), "private input".into()).unwrap());
        }
        tracker.observe_request(&call, &context);
        let taken = tracker.take(&second, &owner);
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].peer.message_id, "B");
        assert!(taken[0].seen);
        assert!(tracker.take(&second, &owner).is_empty());
        let taken = tracker.take(&first, &owner);
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].peer.message_id, "A");
        assert!(!taken[0].seen);
    }

    #[test]
    fn abandoned_attempt_drops_only_its_own_transient_requests() {
        let root = tempfile::tempdir().unwrap();
        let state = kcoder_state::AppState::new(root.path());
        let owner = state.inspection_lifecycle_identity();
        let tracker = FinalRequests::default();
        let attempt = identity("abandoned");
        let guard = tracker.bind(&owner, &attempt);
        for (id, bound) in [("a", Some(attempt.clone())), ("b", None)] {
            tracker.0.lock().unwrap().insert(
                id.into(),
                Request {
                    owner: owner.clone(),
                    peer: peer(id),
                    history_uuid: id.to_owned(),
                    attempt: bound,
                    seen: false,
                },
            );
        }
        assert!(guard.pending());
        drop(guard);
        assert!(tracker.take(&attempt, &owner).is_empty());
        assert!(tracker.0.lock().unwrap().contains_key("b"));
    }

    #[test]
    fn notifications_are_idempotent_and_never_forward_assistant_or_peer_bodies() {
        let attempt = identity("t");
        let mut seen = ReplyObservations::default();
        seen.observe(&EngineEvent::AssistantTextDelta(
            "private assistant text".into(),
        ));
        let result = seen
            .result(&attempt, &TurnAttemptStatus::Completed, true)
            .unwrap();
        let input = notification(&peer("original"), &attempt, &result);
        assert_eq!(input, notification(&peer("original"), &attempt, &result));
        assert_ne!(
            input["clientMessageId"],
            notification(&peer("another"), &attempt, &result)["clientMessageId"]
        );
        assert_eq!(input["replyToMessageId"], "original");
        assert_eq!(input["targetThreadId"], "requester");
        assert!(input.get("response").is_none());
        assert!(!input.to_string().contains("private"));
        assert!(input["text"].as_str().unwrap().contains("completed"));
        assert!(matches!(
            seen.result(&attempt, &TurnAttemptStatus::Completed, false),
            Some(AgentMessageResponse::NoResponse { .. })
        ));
        for status in [TurnAttemptStatus::Interrupted, TurnAttemptStatus::Failed] {
            assert!(matches!(
                seen.result(&attempt, &status, true),
                Some(AgentMessageResponse::Interrupted { .. })
            ));
        }
        assert!(
            seen.result(&attempt, &TurnAttemptStatus::Accepted, true)
                .is_none()
        );
    }

    #[test]
    fn truncated_or_refused_text_never_completes_a_handoff() {
        let mut seen = ReplyObservations::default();
        for reason in ["max_tokens", "refusal", "pause_turn", "tool_use"] {
            seen.observe(&EngineEvent::ToolInputReset);
            seen.observe(&EngineEvent::AssistantTextDelta("partial".into()));
            seen.observe(&EngineEvent::AssistantStopReason { reason });
            seen.observe(&EngineEvent::AssistantTextDelta("tail".into()));
            assert!(matches!(
                seen.result(&identity("t"), &TurnAttemptStatus::Completed, true),
                Some(AgentMessageResponse::NoResponse { .. })
            ));
        }
        seen.observe(&EngineEvent::ToolInputReset);
        seen.observe(&EngineEvent::AssistantTextDelta("retry succeeded".into()));
        assert!(matches!(
            seen.result(&identity("t"), &TurnAttemptStatus::Completed, true),
            Some(AgentMessageResponse::Completed { .. })
        ));
    }

    #[test]
    fn only_an_actual_correlated_reply_suppresses_the_automatic_notice() {
        let mut seen = ReplyObservations::default();
        for (id, status) in [("a", "applied"), ("b", "queued"), ("c", "rejected")] {
            seen.observe(&EngineEvent::ToolResult {
                name: "SendSessionMessage".into(),
                id: id.into(),
                output: ToolOutput::text(
                    json!({"status":status,"replyToMessageId":id}).to_string(),
                ),
            });
        }
        assert_eq!(
            seen.answered,
            BTreeSet::from(["a".to_string(), "b".to_string()])
        );
    }
}
