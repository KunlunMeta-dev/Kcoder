//! Public contract of the group projection: coherent histories, identity, unsupported records
//! and the real log adapter on owned temporary sessions. The fold rules by domain and the
//! boundaries that need failure injection are in `src/group_chat/projection/tests/`, with the
//! fixtures both suites share. Everything is offline.
#![cfg(target_os = "linux")]

use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[path = "../src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;

use fixtures::*;

// --- Coherent histories -----------------------------------------------------------------

#[test]
fn a_complete_v1_meeting_folds_with_its_original_submissions_and_outcomes() {
    let script = full_history();
    let kinds: BTreeSet<&str> = script.rows.iter().map(|row| row.kind()).collect();
    assert_eq!(
        kinds,
        BTreeSet::from([
            "AuthorChanged",
            "BallotsRevealed",
            "BaselineChanged",
            "BidsCleared",
            "BudgetExtended",
            "CallSettled",
            "CallStarted",
            "CharterRevised",
            "DecisionEdited",
            "DecisionRemoved",
            "DecisionResolved",
            "DecisionsConfirmed",
            "FloorGranted",
            "FloorRevoked",
            "MemberAdded",
            "MemberOffline",
            "MemberRemoved",
            "MemberRestored",
            "Paused",
            "PhaseChanged",
            "PlanConverted",
            "PlanEditedByUser",
            "PlanFinalized",
            "PlanVoided",
            "QuestionSkipped",
            "QuietCancelled",
            "QuietStarted",
            "Resumed",
            "RoomClosed",
            "RoomCreated",
            "UserMessage",
            "VotingOpened",
            "VotingVoided",
        ])
    );

    let settlements: Vec<&CallSettled> = script
        .rows
        .iter()
        .filter_map(|row| match row.known_event() {
            Some(Event::CallSettled(settled)) => Some(settled),
            _ => None,
        })
        .collect();
    assert!(
        settlements
            .iter()
            .all(|settled| settled.response_effect.is_some()),
        "every settlement states its accounting"
    );
    let submissions: BTreeSet<_> = settlements
        .iter()
        .filter_map(|settled| settled.submission.as_ref())
        .map(submission_name)
        .collect();
    assert_eq!(submissions.len(), 10);
    let outcomes: Vec<_> = settlements.iter().map(|settled| settled.outcome).collect();
    for outcome in [
        GroupCallOutcome::Submitted,
        GroupCallOutcome::NoSubmission,
        GroupCallOutcome::Timeout,
        GroupCallOutcome::RateLimited,
        GroupCallOutcome::ProviderError,
        GroupCallOutcome::Cancelled,
    ] {
        assert!(outcomes.contains(&outcome), "{outcome:?}");
    }

    let room = script.room();
    assert_eq!(room.phase, GroupPhase::Closed);
    assert_eq!(room.charter_revision, 2);
    assert_eq!(room.author, member("m2"));
    assert_eq!(room.baseline, baseline("def"));
    assert_eq!(room.budget.discussion_messages, Some(20));
    assert_eq!(room.usage.discussion_messages, 1);
    assert_eq!(room.plan.as_ref().unwrap().version, 3);
    assert_eq!(room.decisions.len(), 2);
    assert_eq!(room.decisions[0].state, DecisionState::Resolved);
    assert_eq!(room.decisions[1].state, DecisionState::Tallied);
    assert_eq!(script.projection.proposals().count(), 2);
    assert_eq!(script.projection.reviews().count(), 1);
    assert_eq!(script.projection.summaries().count(), 1);
    assert_eq!(script.projection.decision_lists().count(), 1);
    assert_eq!(script.projection.unresolved_calls().count(), 0);
    assert_eq!(
        script.projection.closed_at(),
        Some(script.last() - 1),
        "the close precedes the last settlement"
    );
    assert_eq!(script.projection.messages().count(), 2);
    let message = script.projection.member_message(&call("speak-1")).unwrap();
    assert_eq!(message.evidence_checks.len(), 2);
    assert!(message.evidence_checks[0].is_verified());
    assert!(!message.evidence_checks[1].is_verified());
    assert_eq!(message.accepted.content.evidence.len(), 2);
    assert!(message.question_skipped_at.is_some());
    assert_eq!(script.projection.phase_history().len(), 11);
    assert_eq!(
        script.projection.phase_snapshot().unwrap().phase,
        GroupPhase::AwaitingFinal,
        "terminal phases come from their own facts"
    );
}

#[test]
fn a_replay_cut_at_plan_finalized_is_already_final() {
    let mut full = full_history();
    let cut = full
        .rows
        .iter()
        .position(|row| matches!(row.known_event(), Some(Event::PlanFinalized(_))))
        .unwrap();
    full.rows.truncate(cut + 1);
    let script = Script {
        projection: GroupProjection::replay(room_id(), &full.rows).unwrap(),
        rows: full.rows,
    };

    assert_eq!(script.room().phase, GroupPhase::Finalized);
    assert_eq!(script.projection.closed_at(), None);
    let plan = script.room().plan.as_ref().unwrap();
    let fact = script.projection.plan_version(plan.version).unwrap();
    assert!(fact.finalized.is_some());
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "new",
            "m1",
            Purpose::Summary {}
        ))),
        "the room is final"
    );
    assert_eq!(script.refuse(plan_edit(3, 4, 'd')), "the room is final");
    let unresolved: Vec<_> = script
        .projection
        .unresolved_calls()
        .map(|call| call.start.call_id.clone())
        .collect();
    assert_eq!(unresolved, [call("late")], "still explicit, not cancelled");
}

// --- Read-only iterators of folded records ----------------------------------------------

fn call_ids(calls: impl Iterator<Item = GroupCallId>) -> Vec<GroupCallId> {
    calls.collect()
}

#[test]
fn calls_lists_settled_and_unresolved_alike_in_call_id_order() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.start("c-running", "m3", Purpose::Proposal {});
    script.call("a-done", "m1", Purpose::Proposal {}, proposal());
    script.start("b-failed", "m2", Purpose::Proposal {});
    script.end("b-failed", GroupCallOutcome::Timeout);

    let all: Vec<_> = script.projection.calls().collect();
    assert_eq!(
        call_ids(all.iter().map(|fact| fact.start.call_id.clone())),
        [call("a-done"), call("b-failed"), call("c-running")],
        "ordered by id, not by the row that started them"
    );
    assert_eq!(
        all.iter().map(|fact| fact.is_settled()).collect::<Vec<_>>(),
        [true, true, false]
    );
    assert!(all[0].started_sequence > all[2].started_sequence);
    assert_eq!(
        call_ids(
            script
                .projection
                .unresolved_calls()
                .map(|fact| fact.start.call_id.clone())
        ),
        [call("c-running")]
    );
    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert_eq!(replayed.calls().count(), 3);
}

#[test]
fn calls_and_rounds_are_empty_before_a_room_and_stop_at_a_frozen_prefix() {
    let empty = GroupProjection::new(room_id());
    assert_eq!(empty.calls().count(), 0);
    assert_eq!(empty.voting_rounds().count(), 0);

    let mut script = voting();
    ballot_call(&mut script, "ballot-1", "m1");
    let unknown = decoded(&unknown_row(script.next()));
    let _ = script.projection.apply(&unknown).unwrap();
    assert!(!script.projection.proves_absence());
    let later = GroupEventEnvelope::new(
        script.next(),
        9,
        Event::CallSettled(script.ended("ballot-1", GroupCallOutcome::Timeout)),
    )
    .unwrap();
    assert_eq!(
        script.projection.apply(&later).unwrap(),
        GroupProjectionStep::Frozen
    );
    let settled: Vec<_> = script
        .projection
        .calls()
        .map(|fact| fact.is_settled())
        .collect();
    assert!(
        settled.contains(&false),
        "the unread settlement is not in the prefix"
    );
    assert!(
        script
            .projection
            .voting_rounds()
            .all(|round| round.end.is_none())
    );
}

#[test]
fn voting_rounds_are_the_actual_records_in_revision_order() {
    let mut script = voting();
    let void = |ballot_revision| {
        Event::VotingVoided(VotingVoided {
            ballot_revision,
            reason: VotingVoidReason::UserAbandoned,
        })
    };
    script.ok(void(1));
    let opened_at = script.ok(script.voting_open(1_000, &["m1", "m2"], &[("d1", 1), ("d2", 1)]));
    script.ok(void(1_000));
    script.ok(script.voting_open(u32::MAX, &["m1"], &[("d1", 1), ("d2", 1)]));

    let rounds: Vec<_> = script.projection.voting_rounds().collect();
    assert_eq!(
        rounds
            .iter()
            .map(|round| round.opened.ballot_revision)
            .collect::<Vec<_>>(),
        [1, 1_000, u32::MAX],
        "revisions jump past every event sequence and are still found"
    );
    assert!(u64::from(rounds[1].opened.ballot_revision) > opened_at);
    assert_eq!(rounds[1].opened_sequence, opened_at);
    assert!(matches!(rounds[0].end, Some(GroupVotingEnd::Voided { .. })));
    assert!(rounds[2].end.is_none());
    assert_eq!(
        script
            .projection
            .open_voting()
            .unwrap()
            .opened
            .ballot_revision,
        u32::MAX
    );
    assert_eq!(
        script.refuse(script.voting_open(u32::MAX, &["m1"], &[("d1", 1)])),
        "voting is already open"
    );
}

// --- Frozen parallel input --------------------------------------------------------------

#[test]
fn parallel_members_share_the_input_of_their_phase() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let frozen = *script.projection.phase_snapshot().unwrap();
    assert_eq!(frozen.input_event_watermark, 1);
    let deferred = script.user_says("deferred");

    script.start("member-a", "m1", Purpose::Proposal {});
    let first = script.projection.call(&call("member-a")).unwrap();
    assert_eq!(first.start.snapshot, frozen);

    let mut later = script.started("member-b", "m2", Purpose::Proposal {});
    later.snapshot.input_event_watermark = deferred;
    assert_eq!(
        script.refuse(Event::CallStarted(later)),
        "a parallel call must use the phase snapshot"
    );
    script.start("member-b", "m2", Purpose::Proposal {});
    let second = script.projection.call(&call("member-b")).unwrap();
    assert_eq!(second.start.snapshot, frozen);
    script.submit("member-a", proposal());
    script.submit("member-b", proposal());

    // The deferred message belongs to the next phase, and everyone there sees it.
    script.phase(GroupPhase::Reviewing);
    let next = *script.projection.phase_snapshot().unwrap();
    assert!(next.input_event_watermark >= deferred);
    script.start("review-a", "m1", Purpose::Review {});
    script.start("review-b", "m2", Purpose::Review {});
    for id in ["review-a", "review-b"] {
        let review = script.projection.call(&call(id)).unwrap();
        assert_eq!(review.start.snapshot, next);
    }
}

#[test]
fn a_charter_revision_stops_new_work_and_lets_old_calls_end() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let frozen = *script.projection.phase_snapshot().unwrap();
    script.start("before", "m1", Purpose::Proposal {});
    script.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter: charter("next"),
    }));

    let mut stale = script.started("stale", "m2", Purpose::Proposal {});
    assert_eq!(stale.snapshot, frozen);
    assert_eq!(
        script.refuse(Event::CallStarted(stale.clone())),
        "snapshot does not name the current charter"
    );
    stale.snapshot.charter_revision = 2;
    assert_eq!(
        script.refuse(Event::CallStarted(stale)),
        "a parallel call must use the phase snapshot",
        "only a phase change establishes input for the new charter"
    );

    assert_eq!(
        script.refuse(Event::CallSettled(script.submitted("before", proposal()))),
        "the call used an earlier charter"
    );
    script.ok(Event::CallSettled(CallSettled {
        usage: measured(40),
        ..script.ended("before", GroupCallOutcome::Cancelled)
    }));
    assert_eq!(script.room().usage.measured_tokens, 40);

    script.phase(GroupPhase::Reviewing);
    assert_eq!(
        script.projection.phase_snapshot().unwrap().charter_revision,
        2
    );
    script.start("after", "m2", Purpose::Review {});
}

#[test]
fn replay_incremental_and_paged_folds_are_identical_and_deterministic() {
    let script = full_history();
    let rows = &script.rows;
    let replayed = GroupProjection::replay(room_id(), rows).unwrap();
    assert!(replayed == script.projection);

    let again = GroupProjection::replay(room_id(), rows).unwrap();
    assert!(again == replayed);
    assert_eq!(
        serde_json::to_vec(again.room().unwrap()).unwrap(),
        serde_json::to_vec(script.room()).unwrap()
    );

    for size in [1, 2, 3, 7, 64] {
        let mut paged = GroupProjection::new(room_id());
        for page in rows.chunks(size) {
            let consumed = paged.apply_all(page).unwrap();
            assert_eq!(consumed, page.len() as u64);
        }
        assert!(paged == replayed, "page size {size}");
    }

    // Decoding the stored bytes gives the same state as the values that were written.
    let decoded_rows: Vec<GroupEventEnvelope> = rows
        .iter()
        .map(|row| decoded(&serde_json::to_vec(row).unwrap()))
        .collect();
    assert!(GroupProjection::replay(room_id(), &decoded_rows).unwrap() == replayed);
}

#[test]
fn a_failed_batch_changes_nothing_and_the_right_row_still_applies() {
    let mut script = discussing();
    let good = script.envelope(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    let bad = GroupEventEnvelope::new(
        good.sequence() + 1,
        1,
        Event::RoomCreated(configuration(ROOM)),
    )
    .unwrap();
    let before = script.projection.clone();
    let error = script.projection.apply_all([&good, &bad]).unwrap_err();
    assert!(matches!(
        error,
        GroupProjectionError::Causal {
            kind: GroupEventKind::RoomCreated,
            ..
        }
    ));
    assert!(script.projection == before);
    assert_eq!(
        script.projection.apply(&good).unwrap(),
        GroupProjectionStep::Applied
    );
    assert_eq!(script.room().paused, Some(PauseReason::User));
}

// --- Identity and ordering --------------------------------------------------------------

#[test]
fn only_the_expected_room_created_can_start_a_projection() {
    let mut projection = GroupProjection::new(room_id());
    let room_created = Event::RoomCreated(configuration(ROOM));
    let error = |projection: &mut GroupProjection, row: GroupEventEnvelope| {
        let before = projection.clone();
        let error = projection.apply(&row).unwrap_err();
        assert!(*projection == before);
        error
    };

    let paused = Event::Paused(Paused {
        reason: PauseReason::User,
    });
    assert!(matches!(
        error(
            &mut projection,
            GroupEventEnvelope::new(1, 1, paused.clone()).unwrap()
        ),
        GroupProjectionError::Causal {
            problem: "the first event must be RoomCreated",
            ..
        }
    ));
    assert!(matches!(
        error(
            &mut projection,
            GroupEventEnvelope::new(1, 1, Event::RoomCreated(configuration("other"))).unwrap()
        ),
        GroupProjectionError::Causal {
            problem: "the room id is not the one this projection expects",
            ..
        }
    ));
    assert_eq!(
        error(
            &mut projection,
            GroupEventEnvelope::new(2, 1, room_created.clone()).unwrap()
        ),
        GroupProjectionError::SequenceBreak {
            expected: 1,
            found: 2
        }
    );
    assert!(projection.room().is_none());
    assert_eq!(projection.applied_through(), 0);

    let first = GroupEventEnvelope::new(1, 1, room_created.clone()).unwrap();
    assert_eq!(
        projection.apply(&first).unwrap(),
        GroupProjectionStep::Applied
    );
    assert_eq!(
        error(&mut projection, first),
        GroupProjectionError::SequenceBreak {
            expected: 2,
            found: 1
        }
    );
    assert_eq!(
        error(
            &mut projection,
            GroupEventEnvelope::new(3, 1, paused).unwrap()
        ),
        GroupProjectionError::SequenceBreak {
            expected: 2,
            found: 3
        }
    );
    assert!(matches!(
        error(
            &mut projection,
            GroupEventEnvelope::new(2, 1, room_created).unwrap()
        ),
        GroupProjectionError::Causal {
            problem: "the room already exists",
            ..
        }
    ));
}

#[test]
fn a_new_room_starts_from_explicit_empty_facts() {
    let script = Script::new();
    let room = script.room();
    assert_eq!(room.phase, GroupPhase::Configuring);
    assert_eq!(room.phase_generation, 1);
    assert_eq!(room.last_sequence, 1);
    assert_eq!(room.paused, None);
    assert_eq!(room.floor.bid_generation, 1);
    assert_eq!(room.floor.round_sequence, 0);
    assert!(room.floor.queued.is_empty() && room.floor.holder.is_none());
    assert!(room.decisions.is_empty() && room.plan.is_none());
    assert_eq!(
        room.usage,
        GroupBudgetUsage {
            discussion_messages: 0,
            measured_tokens: 0,
            estimated_tokens: 0,
            unknown_usage_calls: 0,
        }
    );
    for item in &room.members {
        assert_eq!(item.status, MemberStatus::Online {});
        assert_eq!(item.speak_count, 0);
        assert_eq!(item.last_spoke_sequence, None);
    }
    assert_eq!(
        script.projection.watermarks(),
        GroupProjectionWatermarks {
            observed_through: 1,
            applied_through: 1,
        }
    );
    assert_eq!(script.projection.charter(1).unwrap().sequence, 1);
}

#[test]
fn a_frozen_projection_keeps_the_last_understood_bid_generation() {
    let mut script = discussing();
    let at = script.ok(clear_bids(2));
    let fact = *script.projection.bid_generation().unwrap();
    assert_eq!((fact.sequence, fact.generation), (at, 2));

    let unknown = decoded(&unknown_row(script.next()));
    assert_eq!(
        script.projection.apply(&unknown).unwrap(),
        GroupProjectionStep::Frozen
    );
    assert_eq!(script.projection.bid_generation(), Some(&fact));
}

// --- Unsupported records ----------------------------------------------------------------

#[test]
fn a_frozen_projection_never_reports_a_missing_message_as_new() {
    let message_a = user_message("client-a", SECRET);
    let message_b = user_message("client-b", SECRET);
    let unseen = user_message("client-unseen", SECRET);
    let rows = [
        GroupEventEnvelope::new(1, 1, Event::RoomCreated(configuration(ROOM))).unwrap(),
        GroupEventEnvelope::new(2, 1, Event::UserMessage(message_a.clone())).unwrap(),
        decoded(&unknown_row(3)),
        GroupEventEnvelope::new(4, 1, Event::UserMessage(message_b.clone())).unwrap(),
    ];

    let mut before = GroupProjection::new(room_id());
    assert!(!before.proves_absence(), "nothing has been read");
    assert_eq!(
        before.reconcile_client_message(&message_b),
        GroupClientMessageMatch::Indeterminate
    );
    before.apply_all(&rows[..2]).unwrap();
    assert!(before.proves_absence());
    assert_eq!(
        before.reconcile_client_message(&message_b),
        GroupClientMessageMatch::New,
        "nothing was skipped yet"
    );

    let projection = GroupProjection::replay(room_id(), &rows).unwrap();
    assert_eq!(
        projection.watermarks(),
        GroupProjectionWatermarks {
            observed_through: 4,
            applied_through: 2,
        }
    );
    assert!(!projection.proves_absence());
    assert_eq!(
        projection.reconcile_client_message(&message_a),
        GroupClientMessageMatch::Original { sequence: 2 }
    );
    assert_eq!(
        projection.reconcile_client_message(&user_message("client-a", "changed")),
        GroupClientMessageMatch::Conflict { sequence: 2 }
    );
    for candidate in [&message_b, &unseen] {
        assert_eq!(
            projection.reconcile_client_message(candidate),
            GroupClientMessageMatch::Indeterminate
        );
    }
}

#[test]
fn an_unknown_event_freezes_the_room_for_good() {
    let mut script = discussing();
    script.start("live", "m1", Purpose::Proposal {});
    let frozen_at = script.last();
    let frozen_room = script.room().clone();
    let mut projection = script.projection.clone();

    let first = decoded(&unknown_row(frozen_at + 1));
    assert_eq!(
        projection.apply(&first).unwrap(),
        GroupProjectionStep::Frozen
    );
    assert!(projection.is_read_only());
    assert_eq!(
        projection.watermarks(),
        GroupProjectionWatermarks {
            observed_through: frozen_at + 1,
            applied_through: frozen_at,
        }
    );

    // Later rows are observed. Neither a valid row nor a causally odd one moves the state.
    let later = [
        GroupEventEnvelope::new(
            frozen_at + 2,
            1,
            Event::Paused(Paused {
                reason: PauseReason::User,
            }),
        )
        .unwrap(),
        GroupEventEnvelope::new(frozen_at + 3, 1, Event::RoomCreated(configuration("x"))).unwrap(),
        decoded(&future_row(frozen_at + 4)),
        GroupEventEnvelope::new(
            frozen_at + 5,
            1,
            Event::UserMessage(user_message("client-1", SECRET)),
        )
        .unwrap(),
    ];
    for row in &later {
        assert_eq!(projection.apply(row).unwrap(), GroupProjectionStep::Frozen);
    }
    assert!(*projection.room().unwrap() == frozen_room);
    assert_eq!(projection.messages().count(), 0);
    assert_eq!(projection.unresolved_calls().count(), 1, "still reported");
    assert_eq!(
        projection.completeness(),
        GroupProjectionCompleteness::Incomplete(GroupProjectionFreeze {
            first_sequence: frozen_at + 1,
            first_compatibility: GroupEventCompatibility::UnknownKind,
            unsupported_rows: 2,
            unapplied_known_rows: 3,
        })
    );
    assert_eq!(
        projection.watermarks(),
        GroupProjectionWatermarks {
            observed_through: frozen_at + 5,
            applied_through: frozen_at,
        }
    );

    // Order is still checked, and the payload is nowhere in a frozen projection.
    let gap = decoded(&unknown_row(frozen_at + 9));
    assert!(matches!(
        projection.apply(&gap),
        Err(GroupProjectionError::SequenceBreak { .. })
    ));
    let debug = format!("{projection:?}");
    assert!(!debug.contains(SECRET) && !debug.contains("FutureThing"));
    let state = serde_json::to_string(projection.room().unwrap()).unwrap();
    assert!(!state.contains("FutureThing"));

    // The same rows always freeze the same way.
    let rows: Vec<GroupEventEnvelope> = script
        .rows
        .iter()
        .chain([&first])
        .chain(&later)
        .cloned()
        .collect();
    assert!(GroupProjection::replay(room_id(), &rows).unwrap() == projection);
}

#[test]
fn a_future_schema_version_freezes_even_with_a_known_kind() {
    let mut script = Script::new();
    let row = decoded(&future_row(script.next()));
    assert_eq!(
        script.projection.apply(&row).unwrap(),
        GroupProjectionStep::Frozen
    );
    assert_eq!(script.room().paused, None);
    assert!(matches!(
        script.projection.completeness(),
        GroupProjectionCompleteness::Incomplete(GroupProjectionFreeze {
            first_compatibility: GroupEventCompatibility::FutureSchemaVersion,
            ..
        })
    ));
}

#[test]
fn an_unsupported_first_row_leaves_no_room_to_read() {
    let mut projection = GroupProjection::new(room_id());
    assert_eq!(
        projection.apply(&decoded(&unknown_row(1))).unwrap(),
        GroupProjectionStep::Frozen
    );
    assert!(projection.room().is_none());
    assert_eq!(projection.applied_through(), 0);
    assert_eq!(projection.observed_through(), 1);
    let created = GroupEventEnvelope::new(2, 1, Event::RoomCreated(configuration(ROOM))).unwrap();
    assert_eq!(
        projection.apply(&created).unwrap(),
        GroupProjectionStep::Frozen
    );
    assert!(
        projection.room().is_none(),
        "no room appears after a freeze"
    );
}

#[test]
fn causal_invalidity_is_an_error_not_a_downgrade() {
    let mut script = discussing();
    let row = script.envelope(Event::Resumed(Resumed {
        reason: PauseReason::User,
    }));
    assert!(script.projection.apply(&row).is_err());
    assert!(!script.projection.is_read_only());
    assert_eq!(
        script.projection.completeness(),
        GroupProjectionCompleteness::Complete
    );
}

#[test]
fn no_guessed_snapshot_can_become_a_projection() {
    let script = full_history();
    let mut frozen_rows = script.rows[..20].to_vec();
    frozen_rows.push(decoded(&unknown_row(21)));
    frozen_rows.extend(script.rows[21..].iter().cloned());
    let frozen = GroupProjection::replay(room_id(), &frozen_rows).unwrap();
    assert!(frozen.is_read_only());

    // The state is public data, and a decoded copy of it opens no way back in: every
    // entry point starts empty and takes rows, so a tail alone is refused.
    let copied: GroupRoomState =
        serde_json::from_value(serde_json::to_value(frozen.room().unwrap()).unwrap()).unwrap();
    assert_eq!(copied.last_sequence, 20);
    let mut fresh = GroupProjection::new(copied.room_id.clone());
    assert_eq!(
        fresh.apply_all(&script.rows[21..]).unwrap_err(),
        GroupProjectionError::SequenceBreak {
            expected: 1,
            found: 22
        }
    );
    assert!(fresh.room().is_none());

    // Leaving out the row that could not be read is a gap, not a thaw.
    let mut skipped = script.rows[..20].to_vec();
    skipped.extend(script.rows[21..].iter().cloned());
    assert!(matches!(
        GroupProjection::replay(room_id(), &skipped),
        Err(GroupProjectionError::SequenceBreak { .. })
    ));
}

#[test]
fn debug_and_errors_hold_no_content() {
    let script = full_history();
    let projection = &script.projection;
    let mut debug = vec![
        format!("{projection:?}"),
        format!("{:?}", projection.charter(1)),
        format!("{:?}", projection.call(&call("speak-1"))),
        format!("{:?}", projection.member_message(&call("speak-1"))),
        format!(
            "{:?}",
            projection.client_message(&ClientMessageId::new("client-1"))
        ),
        format!("{:?}", projection.decision(&decision_id("d1"))),
        format!("{:?}", projection.voting_round(2)),
        format!("{:?}", projection.plan_version(3)),
        format!("{:?}", projection.proposal(&call("proposal-1"))),
    ];
    debug.extend(projection.messages().map(|message| format!("{message:?}")));
    let mut invalid = discussing();
    invalid.ok(Event::UserMessage(user_message("client-1", SECRET)));
    let error = invalid.attempt(Event::UserMessage(user_message("client-1", SECRET)));
    debug.push(format!("{error:?}"));
    debug.push(error.to_string());
    for text in debug {
        assert!(!text.contains(SECRET), "{text}");
    }
}

// --- The real log -----------------------------------------------------------------------

struct Session {
    _root: tempfile::TempDir,
    path: PathBuf,
}

impl Session {
    fn new() -> (Self, GroupEventLog) {
        let root = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(root.path()).unwrap().join("session");
        fs::create_dir(&path).unwrap();
        let log = GroupEventLog::create(&path).unwrap();
        (Self { _root: root, path }, log)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.path.join("group").join(name)
    }

    fn append_raw(&self, bytes: &[u8]) {
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(self.file("events.jsonl"))
            .unwrap();
        file.write_all(bytes).unwrap();
    }

    /// Stands in for a writer of a later build that follows the same commit protocol.
    fn commit_raw_row(&self, row: &[u8]) {
        self.append_raw(row);
        self.append_raw(b"\n");
        let path = self.file("events.commit");
        let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        let prefix = &mut record["prefix"];
        let mut chain = Sha256::new();
        chain.update(prefix["chainSha256"].as_str().unwrap().as_bytes());
        chain.update(row);
        prefix["chainSha256"] = json!(format!("{:x}", chain.finalize()));
        prefix["sequence"] = json!(prefix["sequence"].as_u64().unwrap() + 1);
        prefix["length"] = json!(prefix["length"].as_u64().unwrap() + row.len() as u64 + 1);
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    }
}

fn append(log: &mut GroupEventLog, row: &GroupEventEnvelope) {
    let request = GroupAppendRequest::new(row.sequence() - 1, row).unwrap();
    let outcome = log.append(&request).unwrap();
    assert!(
        matches!(outcome, GroupAppendOutcome::Committed(_)),
        "{outcome:?}"
    );
}

fn tree(root: &Path) -> BTreeMap<PathBuf, (u32, Vec<u8>)> {
    fn visit(path: &Path, entries: &mut BTreeMap<PathBuf, (u32, Vec<u8>)>) {
        let metadata = fs::symlink_metadata(path).unwrap();
        let content = if metadata.is_file() {
            fs::read(path).unwrap()
        } else {
            Vec::new()
        };
        entries.insert(path.to_owned(), (metadata.mode(), content));
        if metadata.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                visit(&entry.unwrap().path(), entries);
            }
        }
    }
    let mut entries = BTreeMap::new();
    visit(root, &mut entries);
    entries
}

fn reader(session: &Session) -> GroupProjectionReader {
    GroupProjectionReader::open(&session.path, room_id()).unwrap()
}

#[test]
fn the_reader_pages_through_a_real_log_to_the_same_projection() {
    let script = full_history();
    let (session, mut log) = Session::new();
    let split = script.rows.len() / 2;
    for row in &script.rows[..split] {
        append(&mut log, row);
    }

    let mut paged = reader(&session).with_page_rows(7);
    let refresh = paged.refresh().unwrap();
    assert_eq!(refresh.rows_read, split as u64);
    assert_eq!(refresh.log.last_sequence, split as u64);
    assert_eq!(refresh.watermarks.applied_through, split as u64);
    assert!(refresh.log.pending.is_none());

    for row in &script.rows[split..] {
        append(&mut log, row);
    }
    let snapshot_page = paged.read_confirmed_events(split as u64 - 2, 16).unwrap();
    assert_eq!(
        snapshot_page
            .iter()
            .map(PublicGroupEvent::sequence)
            .collect::<Vec<_>>(),
        vec![split as u64 - 1, split as u64],
        "the cursor page must not expose rows beyond its folded snapshot"
    );
    assert!(
        paged
            .read_confirmed_events(split as u64, 16)
            .unwrap()
            .is_empty()
    );
    let before = paged.io_counters();
    let refresh = paged.refresh().unwrap();
    assert_eq!(refresh.rows_read, (script.rows.len() - split) as u64);
    assert!(*paged.projection() == script.projection);
    let after = paged.io_counters();
    assert_eq!(
        after.full_scans, before.full_scans,
        "only new rows are read"
    );
    let whole = fs::metadata(session.file("events.jsonl")).unwrap().len();
    // New rows are seen once by the poll and once by the page, and earlier ones not at all.
    assert!(after.log_bytes_read - before.log_bytes_read < 2 * whole);

    let mut single = reader(&session).with_page_rows(1);
    single.refresh().unwrap();
    assert!(*single.projection() == script.projection);
    let mut whole_pages = reader(&session);
    whole_pages.refresh().unwrap();
    assert!(*whole_pages.projection() == script.projection);
}

#[test]
fn a_no_change_refresh_reads_no_row_and_writes_nothing() {
    let (session, mut log) = Session::new();
    let script = discussing();
    for row in &script.rows {
        append(&mut log, row);
    }
    let mut follower = reader(&session);
    follower.refresh().unwrap();
    let files = tree(&session.path);
    let before = follower.io_counters();

    for _ in 0..5 {
        let refresh = follower.refresh().unwrap();
        assert_eq!(refresh.rows_read, 0);
        assert_eq!(refresh.log.last_sequence, script.last());
    }
    let after = follower.io_counters();
    assert_eq!(after.log_bytes_read, before.log_bytes_read);
    assert_eq!(after.full_scans, before.full_scans);
    assert_eq!(after.log_writes, 0);
    assert_eq!(after.log_syncs, 0);
    assert_eq!(after.control_writes, 0);
    assert_eq!(
        after.control_reads - before.control_reads,
        10,
        "two per poll"
    );
    assert_eq!(tree(&session.path), files);
}

#[test]
fn an_unconfirmed_row_never_reaches_the_projection() {
    let (session, mut log) = Session::new();
    let script = Script::new();
    append(&mut log, &script.rows[0]);
    let mut follower = reader(&session);
    follower.refresh().unwrap();
    let before = follower.projection().clone();

    // A complete, valid next row with its newline, beyond the commit point.
    let unconfirmed = script.envelope(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    session.append_raw(&serde_json::to_vec(&unconfirmed).unwrap());
    session.append_raw(b"\n");
    let refresh = follower.refresh().unwrap();
    assert_eq!(refresh.rows_read, 0);
    assert_eq!(refresh.log.unconfirmed_suffix.unwrap().rows, 1);
    assert_eq!(refresh.log.last_sequence, 1);
    assert!(*follower.projection() == before);
    assert_eq!(follower.projection().room().unwrap().paused, None);

    // A later opening reads the same prefix: bytes on disk are not history.
    let mut fresh = reader(&session);
    fresh.refresh().unwrap();
    assert!(*fresh.projection() == before);

    // The same bytes become part of the state only by being committed.
    let row = serde_json::to_vec(&unconfirmed).unwrap();
    let path = session.file("events.jsonl");
    let length = fs::metadata(&path).unwrap().len();
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(length - row.len() as u64 - 1)
        .unwrap();
    session.commit_raw_row(&row);
    let mut committed = reader(&session);
    committed.refresh().unwrap();
    assert_eq!(
        committed.projection().room().unwrap().paused,
        Some(PauseReason::User)
    );
}

#[test]
fn a_torn_tail_and_unsupported_suffix_are_reported_and_left_alone() {
    let (session, mut log) = Session::new();
    let script = Script::new();
    append(&mut log, &script.rows[0]);
    let mut follower = reader(&session);
    follower.refresh().unwrap();

    session.append_raw(&unknown_row(2));
    session.append_raw(b"\n");
    let refresh = follower.refresh().unwrap();
    assert_eq!(refresh.rows_read, 0);
    assert!(matches!(
        refresh.log.compatibility,
        GroupLogCompatibility::ReadOnly {
            first_sequence: 2,
            ..
        }
    ));
    assert_eq!(
        refresh.completeness,
        GroupProjectionCompleteness::Complete,
        "an unconfirmed row does not freeze the projection"
    );

    session.append_raw(b"{\"torn");
    let files = tree(&session.path);
    let refresh = follower.refresh().unwrap();
    assert!(refresh.log.incomplete_tail.is_some());
    assert_eq!(tree(&session.path), files, "nothing repaired");
}

#[test]
fn a_committed_unsupported_row_freezes_the_reader_and_keeps_its_bytes() {
    let (session, mut log) = Session::new();
    let script = discussing();
    for row in &script.rows {
        append(&mut log, row);
    }
    let frozen_at = script.last();
    let row = unknown_row(frozen_at + 1);
    session.commit_raw_row(&row);
    drop(log);

    let mut follower = reader(&session);
    let refresh = follower.refresh().unwrap();
    assert_eq!(refresh.rows_read, frozen_at + 1);
    assert_eq!(
        refresh.watermarks,
        GroupProjectionWatermarks {
            observed_through: frozen_at + 1,
            applied_through: frozen_at,
        }
    );
    assert!(matches!(
        refresh.completeness,
        GroupProjectionCompleteness::Incomplete(_)
    ));
    assert!(matches!(
        refresh.log.compatibility,
        GroupLogCompatibility::ReadOnly { .. }
    ));
    assert!(*follower.projection().room().unwrap() == *script.room());
    let stored = fs::read(session.file("events.jsonl")).unwrap();
    assert!(stored.ends_with(&[row.as_slice(), b"\n"].concat()));

    // A later known row cannot make the frozen state current again.
    let later = GroupEventEnvelope::new(
        frozen_at + 2,
        1,
        Event::Paused(Paused {
            reason: PauseReason::User,
        }),
    )
    .unwrap();
    session.commit_raw_row(&serde_json::to_vec(&later).unwrap());
    let refresh = follower.refresh().unwrap();
    assert_eq!(refresh.rows_read, 1);
    assert_eq!(refresh.watermarks.observed_through, frozen_at + 2);
    assert_eq!(refresh.watermarks.applied_through, frozen_at);
    assert_eq!(follower.projection().room().unwrap().paused, None);
}

#[test]
fn a_fold_error_preserves_the_projection_and_repeats_without_rereading() {
    let (session, mut log) = Session::new();
    let script = discussing();
    for row in &script.rows {
        append(&mut log, row);
    }
    let mut follower = reader(&session).with_page_rows(1);
    follower.refresh().unwrap();
    let before = follower.projection().clone();

    // The log accepts any well-formed row, so legality is the fold's to judge. A valid row
    // goes first, so the failure is also proof that one refresh publishes all or nothing.
    let valid = script.envelope(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    let invalid = GroupEventEnvelope::new(
        valid.sequence() + 1,
        1,
        Event::Paused(Paused {
            reason: PauseReason::User,
        }),
    )
    .unwrap();
    append(&mut log, &valid);
    append(&mut log, &invalid);

    let failed = follower.refresh().unwrap_err();
    assert!(matches!(
        failed,
        GroupProjectionRefreshError::Fold(GroupProjectionError::Causal {
            problem: "the room is already paused",
            ..
        })
    ));
    assert!(*follower.projection() == before);

    let counters = follower.io_counters();
    assert!(matches!(
        follower.refresh(),
        Err(GroupProjectionRefreshError::Fold(_))
    ));
    assert_eq!(
        follower.io_counters().log_bytes_read,
        counters.log_bytes_read,
        "the same prefix fails the same way, without rereading it"
    );
    assert!(*follower.projection() == before);
}

#[test]
fn a_read_failure_on_a_later_page_preserves_the_projection() {
    let (session, mut log) = Session::new();
    let script = discussing();
    for row in &script.rows {
        append(&mut log, row);
    }
    let mut follower = reader(&session).with_page_rows(1);

    // Corrupts row 2 in place at the same length, after the cold scan validated it.
    let path = session.file("events.jsonl");
    let bytes = fs::read(&path).unwrap();
    let row_two = bytes.iter().position(|byte| *byte == b'\n').unwrap() + 1;
    let mut edited = bytes.clone();
    edited[row_two] = b'x';
    fs::write(&path, &edited).unwrap();

    let failed = follower.refresh().unwrap_err();
    assert!(matches!(
        failed,
        GroupProjectionRefreshError::Log(GroupLogError::CorruptRecord { .. })
    ));
    assert_eq!(follower.projection().observed_through(), 0);
    assert!(
        follower.projection().room().is_none(),
        "page one is not kept"
    );
    assert_eq!(fs::read(&path).unwrap(), edited, "nothing repaired");
}

#[test]
fn a_busy_lock_preserves_the_projection_and_the_next_refresh_recovers() {
    let (session, mut log) = Session::new();
    let script = discussing();
    for row in &script.rows {
        append(&mut log, row);
    }
    let mut follower = reader(&session);
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(session.file("events.lock"))
        .unwrap();
    fs2::FileExt::lock_exclusive(&lock).unwrap();
    assert!(matches!(
        follower.refresh(),
        Err(GroupProjectionRefreshError::Log(GroupLogError::Busy))
    ));
    assert!(follower.projection().room().is_none());
    fs2::FileExt::unlock(&lock).unwrap();
    follower.refresh().unwrap();
    assert!(*follower.projection() == script.projection);
}

#[test]
fn a_reopened_reader_rebuilds_from_the_log_alone() {
    let (session, mut log) = Session::new();
    let script = full_history();
    for row in &script.rows {
        append(&mut log, row);
    }
    drop(log);
    for _ in 0..2 {
        let mut follower = reader(&session);
        assert!(
            follower.projection().room().is_none(),
            "opening folds nothing"
        );
        follower.refresh().unwrap();
        assert!(*follower.projection() == script.projection);
    }
}

#[test]
fn a_settlement_without_accounting_stays_in_the_log_and_stops_the_projection() {
    let (session, mut log) = Session::new();
    let mut script = discussing();
    script.start("legacy", "m1", Purpose::Proposal {});
    for row in &script.rows {
        append(&mut log, row);
    }
    let mut follower = reader(&session);
    follower.refresh().unwrap();
    let before = follower.projection().clone();

    let legacy = script.envelope(Event::CallSettled(CallSettled {
        response_effect: None,
        usage: measured(50),
        ..script.ended("legacy", GroupCallOutcome::Timeout)
    }));
    let bytes = serde_json::to_vec(&legacy).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("responseEffect"));
    append(&mut log, &legacy);

    assert!(matches!(
        follower.refresh(),
        Err(GroupProjectionRefreshError::Fold(
            GroupProjectionError::MissingResponseEffect { sequence }
        )) if sequence == legacy.sequence()
    ));
    assert!(*follower.projection() == before);
    assert!(!follower.projection().is_read_only());

    // The row is history all the same: readable as stored, and read back without a default.
    let mut plain = GroupEventLogReader::open(&session.path).unwrap();
    let page = plain.read_after(legacy.sequence() - 1, 1).unwrap();
    assert_eq!(page.rows[0].bytes(), bytes);
    let Some(Event::CallSettled(stored)) = page.rows[0].envelope().known_event() else {
        panic!("not a settlement");
    };
    assert_eq!(stored.response_effect, None);
}

#[test]
fn the_reader_refuses_another_rooms_log() {
    let (session, mut log) = Session::new();
    append(&mut log, &Script::new().rows[0]);
    let mut follower =
        GroupProjectionReader::open(&session.path, GroupRoomId::new("other")).unwrap();
    assert!(matches!(
        follower.refresh(),
        Err(GroupProjectionRefreshError::Fold(
            GroupProjectionError::Causal { .. }
        ))
    ));
    assert!(follower.projection().room().is_none());
}

#[test]
fn opening_a_missing_store_creates_nothing() {
    let root = tempfile::tempdir().unwrap();
    let path = fs::canonicalize(root.path()).unwrap();
    assert!(matches!(
        GroupProjectionReader::open(&path, room_id()),
        Err(GroupProjectionRefreshError::Log(
            GroupLogError::StoreMissing
        ))
    ));
    assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
}
