//! Append a terminal observation without modifying delivery evidence or
//! acquiring authority to send a reply, consume a wake, or replay a turn.
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FinalObservation {
    version: u32,
    revision: u64,
    message_id: String,
    history_uuid: String,
    intent_sha256: String,
    response: AgentMessageResponse,
}

// Earlier hosts recorded their reply transport metadata in the same
// single-use slot. Nulls must be explicit. Neither hash denotes the incoming
// message body, and these details must never be used to reconstruct a send.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyObservation {
    revision: u64,
    response: AgentMessageResponse,
    reply_client_message_id: String,
    #[serde(deserialize_with = "Option::deserialize")]
    body_sha256: Option<String>,
    reply_body_sha256: String,
    reply_mode: AgentMessageMode,
    #[serde(deserialize_with = "Option::deserialize")]
    reply_expected_turn_id: Option<String>,
    reply_until_ms: u64,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredObservation {
    Current(FinalObservation),
    Legacy(LegacyObservation),
}

fn digest_shape(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn result_key(message_id: &str) -> String {
    format!("peer-result/{message_id}")
}

impl Terminal {
    pub(super) fn read_final_response(
        &mut self,
        tx: &DurableReceiptArchiveTransaction<'_>,
        checkpoint_revision: u64,
    ) -> Result<()> {
        if self.value.intent.response != Some(PeerResponseRequest::Final)
            || self.value.receipt.status != AgentMessageStatus::Applied
        {
            return Ok(());
        }
        let receipt = &mut self.value.receipt;
        let key = result_key(&receipt.message_id);
        let Some(row) = tx.get(&key)? else {
            ensure!(
                tx.get_by_message_id(&key)?.is_none(),
                "AGENT_MESSAGE_RESULT_BINDING_INVALID"
            );
            return Ok(());
        };
        ensure!(
            row.request_key == key && row.message_id == key,
            "AGENT_MESSAGE_RESULT_BINDING_INVALID"
        );
        let (revision, response) = match serde_json::from_slice::<StoredObservation>(&row.body)? {
            StoredObservation::Current(v) => {
                ensure!(
                    v.version == 1
                        && v.message_id == receipt.message_id
                        && self.value.history_uuid.as_deref() == Some(v.history_uuid.as_str())
                        && v.intent_sha256 == self.fingerprint,
                    "AGENT_MESSAGE_RESULT_BINDING_INVALID"
                );
                (v.revision, v.response)
            }
            StoredObservation::Legacy(v) => {
                ensure!(
                    valid_agent_message_id(&v.reply_client_message_id)
                        && v.reply_mode == AgentMessageMode::WakeIfIdle
                        && v.reply_expected_turn_id.is_none()
                        && v.reply_until_ms > 0
                        && digest_shape(&v.reply_body_sha256)
                        && match v.body_sha256.as_deref() {
                            Some(hash) =>
                                matches!(v.response, AgentMessageResponse::Completed { .. })
                                    && digest_shape(hash),
                            None => !matches!(v.response, AgentMessageResponse::Completed { .. }),
                        },
                    "AGENT_MESSAGE_LEGACY_RESULT_INVALID"
                );
                (v.revision, v.response)
            }
        };
        ensure!(
            self.value.history_uuid.is_some()
                && revision > receipt.revision
                && revision <= checkpoint_revision
                && matches!(receipt.response, Some(AgentMessageResponse::Pending {}))
                && !matches!(response, AgentMessageResponse::Pending {})
                && response.valid_for(&receipt.target_thread_id),
            "AGENT_MESSAGE_RESULT_BINDING_INVALID"
        );
        receipt.response = Some(response);
        receipt.revision = revision;
        Ok(())
    }
}

fn check_response(
    binding: &CrossSessionReceiptBinding,
    history_uuid: &str,
    response: &AgentMessageResponse,
) -> Result<bool> {
    ensure!(
        binding.response == Some(PeerResponseRequest::Final)
            && binding.receipt.status == AgentMessageStatus::Applied
            && binding.history_uuid.as_deref() == Some(history_uuid)
            && !matches!(response, AgentMessageResponse::Pending {})
            && response.valid_for(&binding.target_thread_id),
        "AGENT_MESSAGE_RESULT_BINDING_INVALID"
    );
    if matches!(
        binding.receipt.response,
        Some(AgentMessageResponse::Pending {})
    ) {
        return Ok(false);
    }
    ensure!(
        binding.receipt.response.as_ref() == Some(response),
        "AGENT_MESSAGE_RESULT_CONFLICT"
    );
    Ok(true)
}

impl CrossSessionMessageStore {
    /// Record a verified terminal observation for the original applied message.
    /// The host authenticates the actual target and turn before calling this.
    /// An exact replay only observes the previous receipt, even after body expiry.
    pub fn record_final_response(
        &self,
        message_id: &str,
        history_uuid: &str,
        response: AgentMessageResponse,
    ) -> Result<AgentMessageReceipt> {
        ensure!(
            valid_agent_message_id(message_id) && !history_uuid.is_empty(),
            "AGENT_MESSAGE_INVALID_ID"
        );
        let current = self
            .get_receipt_binding_by_message_id(message_id)?
            .context("AGENT_MESSAGE_NOT_FOUND")?;
        if check_response(&current, history_uuid, &response)? {
            return Ok(current.receipt);
        }
        let lease = self.wait_for_message_writer()?;
        self.access_with_archive_observed_leased(true, false, lease, |data, archive| {
            let tx = archive.context("AGENT_MESSAGE_RESULT_ARCHIVE_MISSING")?;
            let terminal = if let Some(value) = data
                .messages
                .values()
                .find(|v| v.receipt.message_id == message_id)
            {
                // A bootstrap checkpoint may still own an applied row. The
                // enclosing transaction archives it alongside our observation.
                let mut terminal = Terminal::from_value(value, crate::now_millis())?;
                terminal.read_final_response(tx, data.revision)?;
                terminal
            } else {
                self.terminal_by_message_id(tx, message_id, data.revision)?
                    .context("AGENT_MESSAGE_NOT_FOUND")?
                    .1
            };
            let binding = terminal.binding();
            if check_response(&binding, history_uuid, &response)? {
                return Ok((binding.receipt, false));
            }
            let revision = next_revision(data)?;
            let key = result_key(message_id);
            let observation = FinalObservation {
                version: 1,
                revision,
                message_id: message_id.into(),
                history_uuid: history_uuid.into(),
                intent_sha256: binding.intent_sha256,
                response,
            };
            ensure!(
                tx.insert(&DurableReceiptArchiveRow {
                    request_key: key.clone(),
                    message_id: key,
                    body: serde_json::to_vec(&observation)?,
                })?,
                "AGENT_MESSAGE_RESULT_CONFLICT"
            );
            data.revision = revision;
            let mut receipt = binding.receipt;
            receipt.revision = revision;
            receipt.response = Some(observation.response);
            Ok((receipt, true))
        })
        .map(|(receipt, _)| receipt)
    }
}
