//! Read saved foreground attempts for an explicitly resumed terminal session.

use crate::{ReplApp, session_restore::same_directory, slash::SlashResult};
use kcoder_config::PrivateDirectory;
use kcoder_engine::QueryEngine;
use kcoder_state::{
    AppStateLifecycleIdentity,
    turn_attempt_store::{TurnAttemptRecord, TurnAttemptStopIntent, TurnAttemptStore},
};
use kcoder_types::{MessageRole, TurnAttemptIdentity, TurnAttemptStatus};
use sha2::{Digest, Sha256};
use std::{io, sync::Arc};

pub(super) const CONFIRM_COMMAND: &str = "/continue confirm";
const REVIEW_PROMPT: &str = "Review the saved progress and the current workspace state before continuing the unfinished task. Treat every action without a confirmed result as unknown. Continue only the work you can verify is still needed, and ask me before repeating any action whose result cannot be verified.";
const UNCONFIRMED_NOTICE: &str = "The previous turn has no confirmed result. Review the saved conversation and workspace before continuing.";
const RECOVERY_NOTICE: &str = "The previous turn has no confirmed result. Use /continue to review and continue from the saved conversation.";
const CHECK_UNAVAILABLE_NOTICE: &str = "The previous turn's saved result could not be verified. Review the conversation and workspace before continuing.";

pub(super) struct TurnRecovery {
    owner: AppStateLifecycleIdentity,
    attempt: TurnAttemptIdentity,
    prepared: bool,
}

/// Read only the current session's bounded ledger. An older unresolved attempt
/// must never supersede a later terminal receipt or an ambiguous newest attempt.
fn latest_unconfirmed(engine: &QueryEngine) -> anyhow::Result<Option<TurnAttemptRecord>> {
    if !engine.is_independent_discovery_session()
        || engine.state.history_path().is_none()
        || !same_directory(&engine.state.base_cwd(), &engine.cwd)
    {
        return Ok(None);
    }

    let session_id = engine.session_id();
    let directory =
        match PrivateDirectory::open_existing(&engine.session_storage_dir_for(&session_id)) {
            Ok(directory) => directory,
            Err(error)
                if error
                    .downcast_ref::<io::Error>()
                    .is_some_and(|error| error.kind() == io::ErrorKind::NotFound) =>
            {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
    let Some(store) = TurnAttemptStore::open_existing_in(Arc::new(directory), &session_id)? else {
        return Ok(None);
    };
    let mut records = store.list_with_budget(1024, 8 * 1024 * 1024)?;
    let Some(latest) = records.pop() else {
        return Ok(None);
    };
    anyhow::ensure!(
        records
            .last()
            .is_none_or(|previous| previous.accepted_at_ms < latest.accepted_at_ms),
        "latest foreground attempt is ambiguous"
    );
    let foreground_id = |id: &str, prefix: &str| {
        id.strip_prefix(prefix)
            .is_some_and(|value| uuid::Uuid::parse_str(value).is_ok())
    };
    Ok((latest.status == TurnAttemptStatus::Accepted
        && latest.completion.is_none()
        && latest.request_fingerprint.is_none()
        && latest.retained_input.is_none()
        && latest.parent_attempt_id.is_none()
        && latest.retry_operation_id.is_none()
        && foreground_id(&latest.identity.turn_id, "foreground-turn-")
        && foreground_id(&latest.identity.attempt_id, "foreground-attempt-")
        && store.stop_intent(&latest.identity)? != Some(TurnAttemptStopIntent::UserInterrupt))
    .then_some(latest))
}

struct BoundedContextDigest {
    digest: Sha256,
    remaining: usize,
}

impl io::Write for BoundedContextDigest {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.remaining = self
            .remaining
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::other("saved input context exceeds recovery read budget"))?;
        self.digest.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn matches_saved_context(engine: &QueryEngine, attempt: &TurnAttemptRecord) -> bool {
    if engine.state.tail_history_attempt().as_ref() == Some(&attempt.identity) {
        return true;
    }
    // A process can exit before generating any attempt-scoped history.
    // In that case compare the exact original input snapshot without copying
    // the history or treating a trailing user message as execution evidence.
    let (messages, _) = engine.state.shared_messages_with_revision();
    if !messages.iter().any(kcoder_types::is_real_user_message) {
        return false;
    }
    let mut proof = BoundedContextDigest {
        digest: Sha256::new(),
        remaining: 4 * 1024 * 1024,
    };
    serde_json::to_writer(&mut proof, &messages).is_ok()
        && format!("{:x}", proof.digest.finalize()) == attempt.input_context_hash
}

pub(super) fn offer(app: &mut ReplApp, engine: &QueryEngine) {
    app.turn_recovery = None;
    match latest_unconfirmed(engine) {
        Ok(Some(attempt)) => {
            if let Some(owner) = app.input_session_owner.as_ref()
                && owner.try_matches(&engine.state) == Some(true)
                && !engine
                    .state
                    .goal()
                    .is_some_and(|goal| goal.status.is_active())
                && matches_saved_context(engine, &attempt)
            {
                app.turn_recovery = Some(TurnRecovery {
                    owner: owner.clone(),
                    attempt: attempt.identity,
                    prepared: false,
                });
                app.push_message(MessageRole::System, RECOVERY_NOTICE);
            } else {
                app.push_message(MessageRole::System, UNCONFIRMED_NOTICE);
            }
        }
        Ok(None) => {}
        Err(error) => {
            tracing::debug!(%error, "could not verify saved foreground recovery receipt");
            app.push_message(MessageRole::System, CHECK_UNAVAILABLE_NOTICE);
        }
    }
}

pub(super) fn review(args: &str, app: &mut ReplApp, engine: &QueryEngine) -> SlashResult {
    if !matches!(args, "" | "confirm") {
        app.push_message(MessageRole::System, "Usage: /continue");
        return SlashResult::Handled;
    }
    if !app.composer_is_empty_for_shortcuts() {
        app.push_message(
            MessageRole::System,
            "The recovery draft was left unopened to preserve your current input.",
        );
        return SlashResult::Handled;
    }
    if app.has_interruptible_turn()
        || app.turn_lifecycle_in_progress()
        || engine.turn_driver_active()
        || app.has_unconfirmed_input()
        || app.queued_user_message_count() > 0
        || app.has_running_side_questions()
        || app.viewed_agent_id().is_some()
        || engine
            .state
            .goal()
            .is_some_and(|goal| goal.status.is_active())
    {
        app.push_message(
            MessageRole::System,
            "Recovery is available from the idle main conversation after pending work settles.",
        );
        return SlashResult::Handled;
    }
    let Some(recovery) = app.turn_recovery.as_ref() else {
        app.push_message(
            MessageRole::System,
            "No turn is ready for recovery here. Open its original conversation with /resume.",
        );
        return SlashResult::Handled;
    };
    let same_owner = recovery.owner.try_matches(&engine.state) == Some(true)
        && app
            .input_session_owner
            .as_ref()
            .is_some_and(|owner| owner.same_lifecycle(&recovery.owner));
    let same_attempt = same_owner
        && matches!(latest_unconfirmed(engine), Ok(Some(attempt))
            if attempt.identity == recovery.attempt && matches_saved_context(engine, &attempt));
    if !same_attempt {
        app.turn_recovery = None;
        app.push_message(MessageRole::System, CHECK_UNAVAILABLE_NOTICE);
        return SlashResult::Handled;
    }

    if args == "confirm" {
        if !recovery.prepared {
            app.push_message(
                MessageRole::System,
                "Use /continue to review the recovery instruction before confirming.",
            );
            return SlashResult::Handled;
        }
        app.turn_recovery = None;
        return SlashResult::Submit(REVIEW_PROMPT.to_owned());
    }

    if let Some(recovery) = app.turn_recovery.as_mut() {
        recovery.prepared = true;
    }
    app.prefill_input(CONFIRM_COMMAND.to_owned());
    app.push_message(
        MessageRole::System,
        format!("{REVIEW_PROMPT}\nPress Enter to send this recovery instruction."),
    );
    SlashResult::Handled
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        UserAction, resume_session_from_history_path,
        test_support::{EmptyProvider, test_engine_with_provider},
    };
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use kcoder_state::turn_attempt_store::TurnAttemptCompletion;
    use kcoder_types::Message;

    const ORIGINAL_REQUEST: &str = "Perform the original task exactly once";

    fn accepted_attempt(engine: &QueryEngine, accepted_at_ms: u64) -> TurnAttemptIdentity {
        let identity = TurnAttemptIdentity {
            thread_id: engine.session_id(),
            turn_id: format!("foreground-turn-{}", uuid::Uuid::new_v4()),
            attempt_id: format!("foreground-attempt-{}", uuid::Uuid::new_v4()),
        };
        let context = serde_json::to_vec(&engine.state.messages()).unwrap();
        let record = TurnAttemptRecord {
            version: 1,
            identity: identity.clone(),
            parent_attempt_id: None,
            retry_operation_id: None,
            accepted_at_ms,
            input_context_hash: format!("{:x}", Sha256::digest(context)),
            request_fingerprint: None,
            retained_input: None,
            client_presentation: None,
            collaboration_mode: None,
            status: TurnAttemptStatus::Accepted,
            completion: None,
        };
        attempt_store(engine).begin(record).unwrap();
        identity
    }

    fn attempt_store(engine: &QueryEngine) -> TurnAttemptStore {
        let session = engine.session_id();
        TurnAttemptStore::open(&engine.session_storage_dir_for(&session), &session).unwrap()
    }

    fn settle(engine: &QueryEngine, identity: &TurnAttemptIdentity, status: TurnAttemptStatus) {
        attempt_store(engine)
            .finish(
                identity,
                TurnAttemptCompletion {
                    status,
                    finished_at_ms: 10,
                    error: None,
                    provider_failure: None,
                    partial_output: String::new(),
                    partial_output_truncated: false,
                    committed_history_uuid: None,
                },
            )
            .unwrap();
    }

    async fn original_session(path: &std::path::Path) -> QueryEngine {
        let original = test_engine_with_provider(path, Arc::new(EmptyProvider));
        original
            .state
            .with_history_path(path.join(format!("{}.jsonl", original.session_id())));
        original
            .state
            .add_message(Message::user_text(ORIGINAL_REQUEST));
        original.state.flush_history().await.unwrap();
        original.state.save_history().unwrap();
        original
    }

    fn resume_session(original: &QueryEngine) -> (QueryEngine, ReplApp) {
        let reopened = test_engine_with_provider(&original.cwd, Arc::new(EmptyProvider));
        let mut app = ReplApp::default();
        resume_session_from_history_path(
            &original.state.history_path().unwrap(),
            &reopened,
            &mut app,
        );
        assert_eq!(
            reopened.session_id(),
            original.session_id(),
            "resume transcript: {:?}",
            app.messages
                .iter()
                .map(|message| &message.text)
                .collect::<Vec<_>>()
        );
        (reopened, app)
    }

    #[tokio::test]
    async fn recovery_prepares_one_new_instruction_only_after_confirmation() {
        let workspace = tempfile::tempdir().unwrap();
        let original = original_session(workspace.path()).await;
        accepted_attempt(&original, 1);
        let (engine, mut app) = resume_session(&original);
        let original_messages = engine.state.messages();

        assert!(app.turn_recovery.is_some());
        assert!(
            app.input.is_empty(),
            "resuming must leave the composer unchanged"
        );
        assert_eq!(review("confirm", &mut app, &engine), SlashResult::Handled);
        app.prefill_input("my existing draft".into());
        assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
        assert_eq!(app.input, "my existing draft");
        app.input.clear();

        assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
        assert_eq!(app.input, CONFIRM_COMMAND);
        assert_eq!(engine.state.messages(), original_messages);
        assert!(
            app.handle_key(KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE))
                .is_none()
        );
        assert_eq!(app.input, CONFIRM_COMMAND);

        let Some(UserAction::SlashCommand(command)) =
            app.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE))
        else {
            panic!("confirmation must be submitted as an explicit command");
        };
        assert_eq!(command, CONFIRM_COMMAND);
        let SlashResult::Submit(text) = review("confirm", &mut app, &engine) else {
            panic!("confirmation did not return a new recovery instruction");
        };
        assert!(text.starts_with("Review the saved progress"));
        assert!(!text.contains(ORIGINAL_REQUEST));
        assert_eq!(engine.state.messages(), original_messages);
        assert_eq!(review("confirm", &mut app, &engine), SlashResult::Handled);
    }

    #[tokio::test]
    async fn explicit_stop_and_newer_completed_receipt_do_not_offer_recovery() {
        for status in [TurnAttemptStatus::Interrupted, TurnAttemptStatus::Completed] {
            let workspace = tempfile::tempdir().unwrap();
            let original = original_session(workspace.path()).await;
            accepted_attempt(&original, 1);
            let latest = accepted_attempt(&original, 2);
            settle(&original, &latest, status);
            let (engine, mut app) = resume_session(&original);

            assert!(app.turn_recovery.is_none());
            assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
            assert!(app.input.is_empty());
        }
    }

    #[tokio::test]
    async fn a_saved_user_stop_intent_is_respected_before_its_terminal_receipt() {
        let workspace = tempfile::tempdir().unwrap();
        let original = original_session(workspace.path()).await;
        let attempt = accepted_attempt(&original, 1);
        attempt_store(&original)
            .record_stop_intent(&attempt, TurnAttemptStopIntent::UserInterrupt)
            .unwrap();
        let (engine, mut app) = resume_session(&original);

        assert!(app.turn_recovery.is_none());
        assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
        assert!(app.input.is_empty());
    }

    #[tokio::test]
    async fn confirmation_requires_the_same_attempt_and_restored_context() {
        let workspace = tempfile::tempdir().unwrap();
        let original = original_session(workspace.path()).await;
        let attempt = accepted_attempt(&original, 1);
        let (engine, mut app) = resume_session(&original);
        assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
        app.input.clear();
        settle(&engine, &attempt, TurnAttemptStatus::Interrupted);
        assert_eq!(review("confirm", &mut app, &engine), SlashResult::Handled);

        accepted_attempt(&engine, 11);
        offer(&mut app, &engine);
        assert_eq!(review("", &mut app, &engine), SlashResult::Handled);
        app.input.clear();
        engine
            .state
            .add_message(Message::user_text("different task"));
        assert_eq!(review("confirm", &mut app, &engine), SlashResult::Handled);
        assert!(app.turn_recovery.is_none());
    }
}
