//! Commands use the actual on-disk event log and fold, including across opens.
use GroupCallPurpose as Purpose;
use GroupEvent as Event;
use GroupProgressionTrigger as Trigger;
use kcoder_engine::group_chat::floor::{FloorDecision, FloorInstant, FloorRuntime, QuietTimer};
use kcoder_engine::group_chat::{coordinator::*, machine::*};
use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;
use std::path::Path;

#[path = "../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;
use fixtures::*;

#[path = "group_chat_coordinator/ballots.rs"]
mod ballots;

#[path = "group_chat_coordinator/members.rs"]
mod members;

#[path = "group_chat_coordinator/recovery.rs"]
mod recovery;

#[test]
fn lightweight_chat_routes_member_tasks_and_ignores_quoted_delegations() {
    let script = Script::new();
    let room = script.projection.room().unwrap();
    let question = "@Name m1 查Claude @Name m2 查Codex @Name m3 根据两者的资料对比";
    let tasks = chat_assignments(room, question);
    assert_eq!(
        tasks,
        vec![
            (&member("m1"), "查Claude"),
            (&member("m2"), "查Codex"),
            (&member("m3"), "根据两者的资料对比")
        ]
    );
    let reply =
        "有人提过 @Name m2 查旧主题\n@Name m1 我来主持\n@Name m2 查新主题\n@Name m3 汇总资料";
    assert_eq!(
        chair_assignments(room, reply),
        vec![(&member("m2"), "查新主题"), (&member("m3"), "汇总资料")]
    );
    let mut ask = ConsultAsked {
        meeting_follow_up: true,
        source_sequence: None,
        attachments: vec![],
        client_request_id: ClientMessageId::new("redirect"),
        question: "搞错了，应该是搜索整理下 Kaggle 的比赛".into(),
        targets: vec![],
    };
    assert!(ask.redirects_chat());
    ask.question = "改成 Kaggle 了吗？".into();
    assert!(!ask.redirects_chat());
    ask.question = "当前进度是？".into();
    assert!(!ask.redirects_chat());
    ask.question = "改成 Kaggle".into();
    ask.targets.push(room.author.clone());
    let mut chat = room.clone();
    chat.phase = GroupPhase::Configuring;
    assert!(ask.chair_can_delegate(&chat));
    let paired = "@Name m2 负责 Codex，@Name m3 负责 Claude";
    assert_eq!(chair_assignments(&chat, paired).len(), 2);
    ask.targets = vec![member("m2")];
    assert!(!ask.chair_can_delegate(&chat));
    assert!(!ask.redirects_chat());
}

fn seed(path: &Path, script: &Script) -> GroupCoordinator {
    let mut log = GroupEventLog::create(path).unwrap();
    for row in &script.rows {
        committed(
            log.append(&GroupAppendRequest::new(row.sequence() - 1, row).unwrap())
                .unwrap(),
        );
    }
    GroupCoordinator::new(GroupProjectionWriter::new(log, room_id()))
}

fn reopen(path: &Path) -> GroupCoordinator {
    GroupCoordinator::new(GroupProjectionWriter::new(
        GroupEventLog::open_existing(path).unwrap(),
        room_id(),
    ))
}

fn committed(outcome: GroupAppendOutcome) -> GroupAppendReceipt {
    match outcome {
        GroupAppendOutcome::Committed(receipt) => receipt,
        other => panic!("expected a committed row, got {other:?}"),
    }
}

#[test]
fn repeat_send_after_reopen_uses_the_original_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let script = Script::new();
    let mut coordinator = seed(temp.path(), &script);
    let message = user_message("stable-id", "The first message");
    let GroupSendOutcome::Append(outcome) = coordinator.send(1, 2, message.clone()).unwrap() else {
        panic!("expected a first append");
    };
    let receipt = committed(outcome);
    committed(coordinator.command(2, 3, GroupRoomCommand::Pause).unwrap());
    drop(coordinator);

    let mut coordinator = reopen(temp.path());
    let GroupSendOutcome::Original(original) = coordinator.send(1, 99, message.clone()).unwrap()
    else {
        panic!("expected an original receipt");
    };
    assert_eq!(original, receipt);
    assert!(matches!(
        coordinator.send(
            3,
            99,
            UserMessage {
                content: "changed".into(),
                ..message
            }
        ),
        Err(GroupCommandError::MessageConflict(2))
    ));
    assert_eq!(coordinator.refresh().unwrap().log.last_sequence, 3);
}

#[test]
fn cross_handle_stale_command_cannot_overwrite_a_later_phase() {
    let temp = tempfile::tempdir().unwrap();
    let mut first = seed(temp.path(), &Script::new());
    let mut second = reopen(temp.path());
    second.refresh().unwrap();
    let result = first.advance(1, 2, Trigger::UserStart).unwrap();
    committed(result.append.unwrap());
    let room = first.projection().room().unwrap();
    assert_eq!(room.phase, GroupPhase::Proposing);
    assert_eq!(
        first
            .projection()
            .phase_snapshot()
            .unwrap()
            .input_event_watermark,
        1
    );
    assert!(matches!(
        second.command(1, 3, GroupRoomCommand::Pause),
        Err(GroupCommandError::Rejected(
            GroupAppendRejection::StaleRevision {
                expected_sequence: 1,
                actual_sequence: 2,
            }
        ))
    ));
    assert_eq!(second.refresh().unwrap().log.last_sequence, 2);
}

#[test]
fn pause_survives_reopen_and_fences_late_content_until_drained() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.grant("owned-floor", "m1");
    script.start(
        "owned-call",
        "m1",
        Purpose::Speak {
            floor_token: token("owned-floor"),
        },
    );
    let mut coordinator = seed(temp.path(), &script);
    let pause = committed(
        coordinator
            .command(script.last(), 20, GroupRoomCommand::Pause)
            .unwrap(),
    );
    let paused = pause.identity.sequence();
    drop(coordinator);

    let mut coordinator = reopen(temp.path());
    assert_eq!(
        coordinator.pause_work().unwrap(),
        GroupPauseWork::CancelCalls(vec![call("owned-call")])
    );
    assert!(matches!(
        coordinator.command(paused, 21, GroupRoomCommand::Resume),
        Err(GroupCommandError::InvalidState(_))
    ));
    assert!(matches!(
        coordinator.settle(paused, 21, script.submitted("owned-call", message())),
        Err(GroupCommandError::InvalidState(_))
    ));
    let ended = committed(
        coordinator
            .settle(
                paused,
                22,
                script.ended("owned-call", GroupCallOutcome::Cancelled),
            )
            .unwrap(),
    );
    assert!(matches!(
        coordinator.pause_work().unwrap(),
        GroupPauseWork::RevokeFloor(_)
    ));
    let revoked = committed(
        coordinator
            .command(
                ended.identity.sequence(),
                23,
                GroupRoomCommand::ReleasePausedFloor,
            )
            .unwrap(),
    );
    assert_eq!(coordinator.pause_work().unwrap(), GroupPauseWork::Drained);
    committed(
        coordinator
            .command(revoked.identity.sequence(), 24, GroupRoomCommand::Resume)
            .unwrap(),
    );
    let room = coordinator.projection().room().unwrap();
    assert_eq!(room.paused, None);
    assert!(room.floor.holder.is_none());
    assert_eq!(room.usage.unknown_usage_calls, 1);
    assert_eq!(coordinator.projection().messages().count(), 0);
}

#[test]
fn durable_user_interrupt_fences_a_late_speech_submission() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.grant("owned-floor", "m1");
    script.start(
        "owned-call",
        "m1",
        Purpose::Speak {
            floor_token: token("owned-floor"),
        },
    );
    let mut coordinator = seed(temp.path(), &script);
    let interrupt = UserMessage {
        interrupt: true,
        ..user_message("interrupt", "Wait for the revised scope")
    };
    let GroupSendOutcome::Append(outcome) = coordinator.send(script.last(), 20, interrupt).unwrap()
    else {
        panic!("expected the interrupt append");
    };
    let sent = committed(outcome).identity.sequence();
    drop(coordinator);
    let mut coordinator = reopen(temp.path());
    assert!(matches!(
        coordinator.settle(sent, 21, script.submitted("owned-call", message())),
        Err(GroupCommandError::InvalidState(_))
    ));
    assert_eq!(coordinator.refresh().unwrap().log.last_sequence, sent);
    assert_eq!(coordinator.projection().messages().count(), 1);
    let GroupDiscussionStep::Floor { proposal, append } = coordinator
        .discussion(sent, 22, &FloorRuntime::at(FloorInstant::new(1, 0)))
        .unwrap()
    else {
        panic!("the current speaker still needs to be revoked");
    };
    assert!(matches!(
        proposal.decision,
        FloorDecision::RevokeHolder {
            reason: FloorRevokeReason::UserInterrupted,
            ..
        }
    ));
    committed(append.unwrap());
    assert!(
        coordinator
            .projection()
            .room()
            .unwrap()
            .floor
            .holder
            .is_none()
    );
}

#[test]
fn a_late_start_cannot_resurrect_an_interrupted_grant() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = discussing();
    script.grant("old-floor", "m1");
    script.ok(Event::UserMessage(UserMessage {
        interrupt: true,
        ..user_message("interrupt", "Stop the current speaker")
    }));
    script.start(
        "late-call",
        "m1",
        Purpose::Speak {
            floor_token: token("old-floor"),
        },
    );
    let mut coordinator = seed(temp.path(), &script);
    assert!(matches!(
        coordinator.settle(script.last(), 30, script.submitted("late-call", message())),
        Err(GroupCommandError::InvalidState(_))
    ));
    assert_eq!(
        coordinator.refresh().unwrap().log.last_sequence,
        script.last()
    );
}

#[test]
fn quiet_timer_only_moves_the_room_on_its_confirmed_expiry() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.phase(GroupPhase::Reviewing);
    script.phase(GroupPhase::Discussing);
    script.ok(Event::BidsCleared(BidsCleared {
        bid_generation: 2,
        reason: BidsClearReason::PhaseChanged,
    }));
    let bid = script.bid();
    for id in ["m1", "m2", "m3"] {
        script.call(&format!("bid-{id}"), id, bid.clone(), pass());
    }
    let mut coordinator = seed(temp.path(), &script);
    let now = FloorInstant::new(1, 100);
    let GroupDiscussionStep::Floor { proposal, append } = coordinator
        .discussion(script.last(), 30, &FloorRuntime::at(now))
        .unwrap()
    else {
        panic!("expected a quiet countdown");
    };
    let FloorDecision::StartQuiet { duration_ms, .. } = proposal.decision else {
        panic!("expected a quiet start proposal");
    };
    let quiet = committed(append.unwrap()).identity.sequence();
    let mut runtime = FloorRuntime::at(FloorInstant::new(1, 100 + duration_ms - 1));
    runtime.quiet_timer = Some(QuietTimer {
        started_at_sequence: quiet,
        started_at: now,
    });
    assert!(matches!(
        coordinator.discussion(quiet, 31, &runtime).unwrap(),
        GroupDiscussionStep::Floor { append: None, .. }
    ));
    runtime.now = FloorInstant::new(2, 100 + duration_ms);
    assert!(matches!(
        coordinator.discussion(quiet, 31, &runtime).unwrap(),
        GroupDiscussionStep::Floor { append: None, .. }
    ));
    runtime.now = FloorInstant::new(1, 100 + duration_ms);
    let GroupDiscussionStep::Finish(step) = coordinator.discussion(quiet, 32, &runtime).unwrap()
    else {
        panic!("expected quiet to finish the discussion");
    };
    committed(step.append.unwrap());
    let phase = coordinator.projection().phase_history().last().unwrap();
    assert_eq!(phase.snapshot.phase, GroupPhase::ListingDecisions);
    assert_eq!(phase.reason, PhaseChangeReason::Completed);
    assert!(
        coordinator
            .projection()
            .room()
            .unwrap()
            .floor
            .quiet
            .is_none()
    );
}

#[test]
fn decision_gate_requires_current_revisions_before_opening_a_real_round() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.phase(GroupPhase::Reviewing);
    script.phase(GroupPhase::Discussing);
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 1, &["a", "b"])]),
    );
    let mut coordinator = seed(temp.path(), &script);
    assert!(matches!(
        coordinator.command(
            script.last(),
            40,
            GroupRoomCommand::ConfirmDecisions(vec![revision_ref("d1", 2)])
        ),
        Err(GroupCommandError::InvalidState(_))
    ));
    let confirmed = committed(
        coordinator
            .command(
                script.last(),
                41,
                GroupRoomCommand::ConfirmDecisions(vec![revision_ref("d1", 1)]),
            )
            .unwrap(),
    )
    .identity
    .sequence();
    let phase = committed(
        coordinator
            .advance(confirmed, 42, Trigger::Automatic)
            .unwrap()
            .append
            .unwrap(),
    )
    .identity
    .sequence();
    assert!(coordinator.projection().open_voting().is_none());
    committed(
        coordinator
            .advance(phase, 43, Trigger::Automatic)
            .unwrap()
            .append
            .unwrap(),
    );
    let round = coordinator.projection().open_voting().unwrap();
    assert_eq!(round.opened.decisions, vec![revision_ref("d1", 1)]);
    assert_eq!(round.opened.snapshot.input_event_watermark, confirmed);
    assert_eq!(
        round.opened.eligible_members,
        vec![member("m1"), member("m2"), member("m3")]
    );
}
