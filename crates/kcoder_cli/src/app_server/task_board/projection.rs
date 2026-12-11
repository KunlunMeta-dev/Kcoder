//! Match the Studio board's conservative observation rules.

use kcoder_app_protocol::{
    ThreadStatus, TurnStatus,
    continuous_work::ContinuousWorkView,
    cross_session_messages::{AgentMessageTarget, AgentMessageTargetPresence},
};
use kcoder_types::{
    continuous_work::{WorkObservationFreshness, WorkPhase, WorkWaitKind},
    task_board::{
        TASK_BOARD_MAX_TITLE_BYTES, TaskBoardGoalObservation, TaskBoardItem, TaskBoardStateReason,
        TaskBoardTurnStatus, TaskBoardWorkObservation,
    },
};

fn reason(
    thread: &AgentMessageTarget,
    latest: Option<TaskBoardTurnStatus>,
    goal: &TaskBoardGoalObservation,
    work: Option<&ContinuousWorkView>,
    work_partial: bool,
) -> TaskBoardStateReason {
    use TaskBoardStateReason as Reason;
    if let Some(work) = work {
        if work_partial || work.freshness != WorkObservationFreshness::Current {
            return Reason::WorkUnconfirmed;
        }
        if work.waiting.is_some()
            && !matches!(work.phase, WorkPhase::WaitingUser | WorkPhase::WaitingEvent)
        {
            return Reason::WorkUnconfirmed;
        }
        return match work.phase {
            WorkPhase::Pending => Reason::WorkPending,
            WorkPhase::Running => Reason::Running,
            WorkPhase::WaitingUser
                if work
                    .waiting
                    .as_ref()
                    .is_some_and(|wait| wait.kind == WorkWaitKind::User) =>
            {
                Reason::Answer
            }
            WorkPhase::WaitingEvent
                if work
                    .waiting
                    .as_ref()
                    .is_some_and(|wait| wait.kind == WorkWaitKind::Event) =>
            {
                Reason::WorkWaiting
            }
            WorkPhase::Paused => Reason::WorkPaused,
            WorkPhase::Failed => Reason::Failed,
            WorkPhase::Stopped => Reason::WorkStopped,
            WorkPhase::NeedsReconciliation => Reason::WorkReview,
            _ => Reason::WorkUnconfirmed,
        };
    }
    let status = if thread.presence == AgentMessageTargetPresence::Resident {
        &thread.status
    } else {
        &ThreadStatus::Unknown
    };
    match status {
        ThreadStatus::WaitingForApproval => Reason::Approval,
        ThreadStatus::WaitingForAnswer => Reason::Answer,
        ThreadStatus::Running => Reason::Running,
        ThreadStatus::Background => Reason::Background,
        ThreadStatus::Aggregating => Reason::Aggregating,
        ThreadStatus::Failed => Reason::Failed,
        ThreadStatus::Idle => {
            if latest == Some(TaskBoardTurnStatus::Failed) {
                return Reason::Failed;
            }
            if latest == Some(TaskBoardTurnStatus::Interrupted) {
                return Reason::Interrupted;
            }
            match goal {
                TaskBoardGoalObservation::Available { status } => match status.as_deref() {
                    Some("active") => Reason::GoalActive,
                    Some("paused") => Reason::GoalPaused,
                    Some("blocked") => Reason::GoalBlocked,
                    Some("usageLimited" | "budgetLimited") => Reason::GoalLimited,
                    Some("cancelled") => Reason::GoalCancelled,
                    None | Some("complete") if latest == Some(TaskBoardTurnStatus::Completed) => {
                        if work_partial {
                            Reason::ReplyCompletedGoalUnknown
                        } else {
                            Reason::Completed
                        }
                    }
                    _ => Reason::SyncNeeded,
                },
                TaskBoardGoalObservation::Unavailable {}
                    if latest == Some(TaskBoardTurnStatus::Completed) =>
                {
                    Reason::ReplyCompletedGoalUnknown
                }
                _ => Reason::SyncNeeded,
            }
        }
        _ if latest == Some(TaskBoardTurnStatus::Completed) => Reason::ReplyCompletedGoalUnknown,
        _ => Reason::SyncNeeded,
    }
}

pub(super) fn item(
    thread: &AgentMessageTarget,
    goal: TaskBoardGoalObservation,
    work: Option<&ContinuousWorkView>,
    work_partial: bool,
) -> TaskBoardItem {
    let latest = thread.last_turn.as_ref().map(|turn| match turn.status {
        TurnStatus::Running => TaskBoardTurnStatus::Running,
        TurnStatus::Completed => TaskBoardTurnStatus::Completed,
        TurnStatus::Failed => TaskBoardTurnStatus::Failed,
        TurnStatus::Interrupted => TaskBoardTurnStatus::Interrupted,
    });
    let state_reason = reason(thread, latest, &goal, work, work_partial);
    let title = work
        .and_then(|work| work.title.as_ref())
        .or(thread.title.as_ref())
        .map(|title| {
            let clean: String = title.chars().filter(|ch| !ch.is_control()).collect();
            let (redacted, _) = kcoder_tools::session_read::redact_secrets(&clean);
            redacted[..redacted.floor_char_boundary(TASK_BOARD_MAX_TITLE_BYTES.min(redacted.len()))]
                .trim()
                .to_owned()
        })
        .filter(|title| !title.is_empty());
    TaskBoardItem {
        thread_id: thread.thread_id.clone(),
        address: thread.address.clone(),
        title,
        updated_at_ms: match work {
            Some(work) => work.updated_at_ms,
            None => thread.last_history_update_at_ms,
        }
        .filter(|time| *time > 0),
        state: state_reason.state(),
        state_reason,
        latest_turn_status: latest,
        goal,
        pending_approvals: thread
            .run_summary
            .as_ref()
            .and_then(|summary| summary.pending_approvals),
        pending_questions: thread
            .run_summary
            .as_ref()
            .and_then(|summary| summary.pending_questions),
        work: work.map(|work| TaskBoardWorkObservation {
            work_id: work.work_id.clone(),
            phase: if work.phase.is_known() {
                work.phase.clone()
            } else {
                WorkPhase::Unknown("unknown".into())
            },
            freshness: if work.freshness.is_known() {
                work.freshness.clone()
            } else {
                WorkObservationFreshness::Unobserved
            },
            result_ready: work.result.as_ref().map(|result| result.ready),
            required_delivery_state: work.result.as_ref().and_then(|result| {
                result
                    .required_delivery_state
                    .as_ref()
                    .filter(|state| state.is_known())
                    .cloned()
            }),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kcoder_app_protocol::cross_session_messages::AgentMessageLastTurn;
    use serde_json::{Value, json};

    #[test]
    fn task_board_state_matches_shared_studio_observations() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../../apps/kcoder-studio/shared/task-board-state-fixtures.json"
        ))
        .unwrap();
        for case in cases {
            let thread = AgentMessageTarget {
                thread_id: "original-thread".into(),
                address: None,
                title: None,
                status: serde_json::from_value(case["activity"].clone()).unwrap(),
                active_turn_id: None,
                presence: AgentMessageTargetPresence::Resident,
                run_summary: None,
                last_turn: Some(AgentMessageLastTurn {
                    status: serde_json::from_value(case["latest"].clone()).unwrap(),
                    turn_id: None,
                    ended_at_ms: None,
                }),
                archived_at: None,
                last_history_update_at_ms: None,
                allowed_modes: Vec::new(),
            };
            let work: Option<ContinuousWorkView> =
                serde_json::from_value(case["work"].clone()).unwrap();
            let actual = item(
                &thread,
                serde_json::from_value(case["goal"].clone()).unwrap(),
                work.as_ref(),
                case["workPartial"].as_bool().unwrap_or(false),
            );
            assert_eq!(json!(actual.state), case["state"], "{}", case["name"]);
            assert_eq!(
                json!(actual.state_reason),
                case["reason"],
                "{}",
                case["name"]
            );
        }
    }
}
