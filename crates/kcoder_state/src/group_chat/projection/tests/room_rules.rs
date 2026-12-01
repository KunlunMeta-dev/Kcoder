//! Room facts, membership and floor rules. `Script::refuse` also proves nothing moved.
use super::*;

#[test]
fn active_meeting_keeps_status_read_only_and_applies_only_the_chairs_revision() {
    let mut script = Script::new();
    script.phase(GroupPhase::Discussing);
    let original = script.room().charter.clone();
    let author = script.room().author.as_str().to_owned();
    for (id, request, response, revision) in [
        ("progress", "现在做到哪一步了？", "正在讨论", false),
        ("change", "改成只做纸质登记", "REVISE", true),
    ] {
        let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
            source_sequence: None,
            meeting_follow_up: true,
            attachments: vec![],
            client_request_id: ClientMessageId::new(id),
            question: request.into(),
            targets: vec![],
        }));
        script.start(id, &author, Purpose::ConsultAnswer { question_sequence });
        script.submit(
            id,
            AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
                markdown: response.into(),
            }),
        );
        assert_eq!(
            script
                .projection
                .pending_meeting_revision()
                .map(|q| q.question.as_str()),
            revision.then_some(request)
        );
        assert!(script.room().charter == original);
    }
}

#[test]
fn modern_consultations_keep_their_snapshot_when_the_meeting_advances_or_is_corrected() {
    let mut script = Script::new();
    script.phase(GroupPhase::Discussing);
    let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
        source_sequence: None,
        meeting_follow_up: false,
        attachments: vec![],
        client_request_id: ClientMessageId::new("snapshot-question"),
        question: "Explain the current evidence".into(),
        targets: vec![member("m2")],
    }));
    script.start(
        "snapshot-answer",
        "m2",
        Purpose::ConsultAnswer { question_sequence },
    );
    script.phase(GroupPhase::ListingDecisions);
    script.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter: charter("corrected"),
    }));
    script.submit(
        "snapshot-answer",
        AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
            markdown: "Answer to the question's original snapshot".into(),
        }),
    );
    assert_eq!(script.projection.messages().count(), 0);
    assert_eq!(script.room().charter_revision, 2);
    assert_eq!(
        GroupProjection::replay(room_id(), &script.rows).unwrap(),
        script.projection
    );
}

#[test]
fn legacy_recorder_answers_restore_without_becoming_meeting_messages_or_new_consultations() {
    let mut script = Script::new();
    script.phase(GroupPhase::Discussing);
    let asked = RecorderAsked {
        client_request_id: ClientMessageId::new("historical-question"),
        question: "Private historical question".into(),
        recipients: vec![member("m2")],
        task: None,
    };
    let question_sequence = script.ok(Event::RecorderAsked(asked.clone()));
    let purpose = Purpose::RecorderAnswer { question_sequence };
    script.start("historical-answer", "m2", purpose.clone());
    script.phase(GroupPhase::ListingDecisions);
    script.submit(
        "historical-answer",
        AcceptedSubmission::RecorderAnswered(AcceptedRecorderAnswer {
            markdown: "Private historical answer".into(),
            display_summary: None,
            adjudication: None,
        }),
    );
    assert_eq!(script.projection.messages().count(), 0);
    assert_eq!(script.projection.consult_questions().count(), 0);
    let before = script.projection.clone();
    let duplicate = script.started("duplicate-answer", "m2", purpose);
    assert_eq!(
        script.refuse(Event::CallStarted(duplicate)),
        "a recorder question is answered at most once"
    );
    assert_eq!(script.projection, before);
    let restored = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert_eq!(restored, script.projection);
    assert_eq!(
        script.refuse(Event::ConsultAsked(ConsultAsked {
            source_sequence: None,
            meeting_follow_up: false,
            attachments: vec![],
            client_request_id: asked.client_request_id,
            question: "Do not replay under a new RPC".into(),
            targets: Vec::new(),
        })),
        "the consultation is already recorded"
    );
}

#[test]
fn consultation_after_finalization_or_close_preserves_the_plan_and_meeting_timeline() {
    for closed in [false, true] {
        let mut script = planned();
        script.phase(GroupPhase::AwaitingFinal);
        script.ok(plan_final(1, 'a', false));
        if closed {
            script.ok(Event::RoomClosed(RoomClosed {
                closed_from: GroupPhase::Finalized,
            }));
        }
        let phase = script.room().phase;
        let plan = script.room().plan.clone();
        let messages = script.projection.messages().count();
        let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
            source_sequence: None,
            meeting_follow_up: false,
            attachments: vec![],
            client_request_id: ClientMessageId::new("after-meeting"),
            question: "Explain this plan".into(),
            targets: vec![member("m2")],
        }));
        script.start("answer", "m2", Purpose::ConsultAnswer { question_sequence });
        script.ok(Event::CallActivity(
            kcoder_types::group_chat::CallActivity {
                call_id: GroupCallId::new("answer"),
                activity: kcoder_types::group_chat::GroupWorkActivity::Reading,
                plan: vec![],
                step: 0,
                caption: None,
                direct_answer: None,
                instruction_sequence: None,
            },
        ));
        script.submit(
            "answer",
            AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
                markdown: "Private explanation".into(),
            }),
        );
        assert_eq!(script.room().phase, phase);
        assert_eq!(script.room().plan, plan);
        assert_eq!(script.projection.messages().count(), messages);
        assert_eq!(
            GroupProjection::replay(room_id(), &script.rows).unwrap(),
            script.projection
        );
    }
}
#[test]
fn only_a_chair_accepted_meeting_request_can_revise_the_same_terminal_room() {
    for closed in [false, true] {
        let mut script = planned();
        script.phase(GroupPhase::AwaitingFinal);
        script.ok(plan_final(1, 'a', false));
        if closed {
            script.ok(Event::RoomClosed(RoomClosed {
                closed_from: GroupPhase::Finalized,
            }));
        }
        let chair = script.room().author.as_str().to_owned();
        for (key, public) in [("private", false), ("followup", true)] {
            let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
                source_sequence: None,
                meeting_follow_up: public,
                attachments: vec![],
                client_request_id: ClientMessageId::new(key),
                question: "Rewrite the plan".into(),
                targets: if public { vec![] } else { vec![member(&chair)] },
            }));
            script.start(key, &chair, Purpose::ConsultAnswer { question_sequence });
            script.submit(
                key,
                AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
                    markdown: "REVISE".into(),
                }),
            );
            assert_eq!(
                script.projection.pending_meeting_revision().is_some(),
                public
            );
        }
        let mut charter = script.room().charter.clone();
        let revision = script.room().charter_revision + 1;
        charter.corrections.push("Rewrite the plan".to_owned());
        script.ok(Event::CharterUpdated(CharterUpdated {
            from: script.room().phase,
            revised: CharterRevised { revision, charter },
            discussion: Some(GroupPhaseSnapshot {
                charter_revision: revision,
                ..script.next_phase(GroupPhase::Discussing).snapshot
            }),
            voided_plan_version: Some(1),
            voided_ballot_revision: None,
            released_floor: None,
        }));
        assert_eq!(script.room().phase, GroupPhase::Discussing);
        assert!(script.room().plan.is_none());
        assert!(
            script
                .projection
                .plan_version(1)
                .unwrap()
                .finalized
                .is_some()
        );
        assert!(script.projection.pending_meeting_revision().is_none());
        assert_eq!(
            script.projection,
            GroupProjection::replay(room_id(), &script.rows).unwrap()
        );
    }
}

#[test]
fn correction_capacity_preserves_terminal_questions_and_blocks_further_revisions() {
    let mut script = planned();
    script.phase(GroupPhase::AwaitingFinal);
    let mut charter = script.room().charter.clone();
    charter.corrections =
        vec!["earlier request".into(); kcoder_types::group_chat::GROUP_MAX_CORRECTIONS];
    script.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter,
    }));
    script.ok(plan_final(1, 'a', false));
    let question_sequence = script.ok(Event::ConsultAsked(ConsultAsked {
        source_sequence: None,
        meeting_follow_up: true,
        attachments: vec![],
        targets: vec![],
        client_request_id: ClientMessageId::new("at-capacity"),
        question: "Explain the plan".into(),
    }));
    let chair = script.room().author.as_str().to_owned();
    script.start(
        "at-capacity",
        &chair,
        Purpose::ConsultAnswer { question_sequence },
    );
    script.submit(
        "at-capacity",
        AcceptedSubmission::ConsultAnswered(AcceptedConsultAnswer {
            markdown: "REVISE".into(),
        }),
    );
    assert!(script.projection.pending_meeting_revision().is_none());
    assert_eq!(script.room().phase, GroupPhase::Finalized);
}

#[test]
fn a_restored_recorder_author_keeps_legacy_roles_and_decision_policy() {
    let mut configuration = configuration(ROOM);
    configuration.policy.decision_policy_version = 1;
    configuration.policy.auto_adopt_decisions = true;
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member("m3");
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    script.ok(Event::RoomCreated(configuration));
    assert_eq!(script.room().author, member("m3"));
    assert_eq!(script.room().recorder(), Some(&member("m3")));
    assert!(!script.room().policy.model_auto_arbitration());
    assert_eq!(script.room().policy.decision_policy_version, 1);
}

#[test]
fn charter_revisions_increase_and_old_versions_stay_readable() {
    let mut script = Script::new();
    let revised = |revision| {
        Event::CharterRevised(CharterRevised {
            revision,
            charter: charter("next"),
        })
    };
    script.ok(revised(4));
    assert_eq!(script.refuse(revised(4)), "charter revision must increase");
    assert_eq!(script.refuse(revised(3)), "charter revision must increase");
    assert_eq!(script.room().charter.topic, "next");
    assert_eq!(script.projection.charter(1).unwrap().charter.topic, SECRET);
    assert_eq!(script.projection.charter(4).unwrap().revision, 4);
    assert!(script.projection.charter(3).is_none());
}

#[test]
fn phase_changes_must_follow_the_recorded_phase() {
    let mut script = Script::new();
    let base = script.next_phase(GroupPhase::Proposing);
    let bad = |change: PhaseChanged| Event::PhaseChanged(change);

    assert_eq!(
        script.refuse(bad(PhaseChanged {
            from: GroupPhase::Voting,
            ..base
        })),
        "phase change does not leave the current phase"
    );
    let mut snapshot = base.snapshot;
    snapshot.charter_revision = 2;
    assert_eq!(
        script.refuse(bad(PhaseChanged { snapshot, ..base })),
        "phase snapshot does not name the current charter"
    );
    let mut snapshot = base.snapshot;
    snapshot.phase_generation = 1;
    assert_eq!(
        script.refuse(bad(PhaseChanged { snapshot, ..base })),
        "phase generation must increase"
    );
    let mut snapshot = base.snapshot;
    snapshot.input_event_watermark = script.next() + 1;
    assert_eq!(
        script.refuse(bad(PhaseChanged { snapshot, ..base })),
        "phase watermark names a future event"
    );
    let terminal = "only PlanFinalized and RoomClosed enter a terminal phase";
    assert_eq!(
        script.refuse(bad(script.next_phase(GroupPhase::Closed))),
        terminal
    );
    assert_eq!(
        script.refuse(bad(script.next_phase(GroupPhase::Finalized))),
        terminal
    );

    let sequence = script.ok(bad(base));
    assert_eq!(script.room().phase, GroupPhase::Proposing);
    assert_eq!(script.room().phase_generation, 2);
    let fact = script.projection.phase_history()[0];
    assert_eq!(fact.sequence, sequence);
    assert_eq!(fact.snapshot, base.snapshot);
    assert_eq!(fact.from, GroupPhase::Configuring);
}

#[test]
fn pause_and_resume_correspond_and_settle_nothing() {
    let mut script = discussing();
    script.start("live", "m1", Purpose::Proposal {});
    let paused = |reason| Event::Paused(Paused { reason });
    let resumed = |reason| Event::Resumed(Resumed { reason });
    assert_eq!(
        script.refuse(resumed(PauseReason::User)),
        "resume does not end the recorded pause"
    );
    script.ok(paused(PauseReason::BudgetReached));
    assert_eq!(
        script.refuse(paused(PauseReason::User)),
        "the room is already paused"
    );
    assert_eq!(
        script.refuse(resumed(PauseReason::User)),
        "resume does not end the recorded pause"
    );
    assert_eq!(script.projection.unresolved_calls().count(), 1);
    script.ok(resumed(PauseReason::BudgetReached));
    assert_eq!(script.room().paused, None);
    assert_eq!(script.projection.unresolved_calls().count(), 1);
}

#[test]
fn budgets_record_results_and_only_grow() {
    let mut script = Script::new();
    let extended = |budget| {
        Event::BudgetExtended(BudgetExtended {
            budget,
            reason: BudgetChangeReason::UserExtended,
        })
    };
    let larger = GroupBudget {
        discussion_messages: Some(20),
        total_tokens: Some(3_000_000),
        ..budget()
    };
    script.ok(extended(larger));
    assert_eq!(script.room().budget, larger, "the result, not a delta");
    assert_eq!(
        script.refuse(extended(GroupBudget {
            discussion_messages: Some(19),
            ..larger
        })),
        "a budget extension cannot reduce, add or remove a limit"
    );
    assert_eq!(
        script.refuse(extended(GroupBudget {
            total_tokens: Some(1),
            ..larger
        })),
        "a budget extension cannot reduce, add or remove a limit"
    );
    assert_eq!(
        script.refuse(extended(GroupBudget {
            total_tokens: None,
            ..larger
        })),
        "a budget extension cannot reduce, add or remove a limit"
    );
    assert_eq!(
        script.refuse(extended(GroupBudget {
            closing_reserve_percent: 21,
            ..larger
        })),
        "a budget extension cannot change the closing reserve"
    );
}

#[test]
fn a_baseline_change_starts_from_the_current_baseline() {
    let mut script = Script::new();
    let changed = |previous: &str, current: &str| {
        Event::BaselineChanged(BaselineChanged {
            previous: baseline(previous),
            current: baseline(current),
        })
    };
    assert_eq!(
        script.refuse(changed("other", "def")),
        "baseline change does not start from the current baseline"
    );
    script.ok(changed("abc", "def"));
    assert_eq!(script.room().baseline, baseline("def"));
    assert_eq!(
        script.refuse(changed("abc", "ghi")),
        "baseline change does not start from the current baseline"
    );
}

#[test]
fn a_closed_room_accepts_only_call_ends_and_final_plan_conversions() {
    let mut script = planned();
    script.phase(GroupPhase::AwaitingFinal);
    script.start("live-1", "m1", Purpose::Summary {});
    script.start("live-2", "m2", Purpose::Summary {});
    script.ok(plan_final(1, 'a', false));
    let close = |from| Event::RoomClosed(RoomClosed { closed_from: from });
    assert_eq!(
        script.refuse(close(GroupPhase::Voting)),
        "room close does not name the current phase"
    );
    let closed_at = script.ok(close(GroupPhase::Finalized));
    assert_eq!(script.room().phase, GroupPhase::Closed);
    assert_eq!(script.projection.closed_at(), Some(closed_at));

    let refused = [
        close(GroupPhase::Closed),
        Event::UserMessage(user_message("late", SECRET)),
        Event::CallStarted(script.started("new", "m1", Purpose::Summary {})),
        Event::CallSettled(script.submitted(
            "live-1",
            AcceptedSubmission::SummaryCreated(AcceptedSummary {
                covers_from_sequence: 1,
                covers_through_sequence: 2,
                markdown: SECRET.into(),
            }),
        )),
        Event::MemberAdded(MemberAdded {
            member: profile("m9"),
        }),
        offline("m1"),
        Event::Paused(Paused {
            reason: PauseReason::User,
        }),
        Event::CharterRevised(CharterRevised {
            revision: 2,
            charter: charter("late"),
        }),
        script.grant_event("late", "m1"),
        plan_edit(1, 2, 'b'),
    ];
    for event in refused {
        assert_eq!(script.refuse(event), "the room is closed");
    }

    // Terminal settlements still contribute their usage, and conversions need the plan.
    let mut failed = script.ended("live-1", GroupCallOutcome::Cancelled);
    failed.usage = measured(7);
    script.ok(Event::CallSettled(failed));
    assert_eq!(script.room().usage.measured_tokens, 207);
    script.end("live-2", GroupCallOutcome::Timeout);
    assert_eq!(script.room().usage.unknown_usage_calls, 1);
    assert_eq!(script.projection.unresolved_calls().count(), 0);
    assert_eq!(
        script.refuse(converted(1, 'b', "r1", "t1")),
        "the conversion does not name the finalized digest"
    );
    script.ok(converted(1, 'a', "r1", "t1"));
    assert!(script.projection.plan_conversion("r1").is_some());
}

#[test]
fn a_final_room_accepts_only_terminal_facts_and_cancels_nothing() {
    let mut script = planned();
    script.phase(GroupPhase::AwaitingFinal);
    script.start("live-1", "m1", Purpose::Summary {});
    script.start("live-2", "m2", Purpose::Summary {});
    script.ok(plan_final(1, 'a', false));
    assert_eq!(script.room().phase, GroupPhase::Finalized);
    assert_eq!(
        script.projection.unresolved_calls().count(),
        2,
        "no implied cancellation"
    );

    let refused = [
        Event::PhaseChanged(script.next_phase(GroupPhase::Discussing)),
        Event::UserMessage(user_message("late", SECRET)),
        Event::CallStarted(script.started("new", "m1", Purpose::Summary {})),
        Event::CallSettled(script.submitted(
            "live-1",
            AcceptedSubmission::SummaryCreated(AcceptedSummary {
                covers_from_sequence: 1,
                covers_through_sequence: 2,
                markdown: SECRET.into(),
            }),
        )),
        Event::MemberAdded(MemberAdded {
            member: profile("m9"),
        }),
        offline("m1"),
        Event::Paused(Paused {
            reason: PauseReason::User,
        }),
        Event::CharterRevised(CharterRevised {
            revision: 2,
            charter: charter("late"),
        }),
        script.grant_event("late", "m1"),
        plan_edit(1, 2, 'b'),
        plan_final(1, 'a', false),
        Event::PlanVoided(PlanVoided {
            version: 1,
            reason: PlanVoidReason::UserAbandoned,
        }),
    ];
    for event in refused {
        assert_eq!(script.refuse(event), "the room is final");
    }

    let mut failed = script.ended("live-1", GroupCallOutcome::Cancelled);
    failed.usage = measured(7);
    script.ok(Event::CallSettled(failed));
    assert_eq!(script.room().usage.measured_tokens, 207);
    script.ok(converted(1, 'a', "r1", "t1"));
    assert_eq!(script.room().phase, GroupPhase::Finalized);
    script.ok(Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Finalized,
    }));
    script.end("live-2", GroupCallOutcome::Timeout);
    assert_eq!(script.projection.unresolved_calls().count(), 0);
}

#[test]
fn floor_and_quiet_must_be_released_before_a_terminal_fact() {
    let mut planning = planned();
    planning.grant("t0", "m1");
    let held = "floor and quiet must be released before a terminal fact";
    assert_eq!(planning.refuse(plan_final(1, 'a', false)), held);
    planning.ok(revoke("t0", "m1"));
    planning.ok(plan_final(1, 'a', false));

    let mut script = discussing();
    script.grant("t1", "m1");
    let close = Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Discussing,
    });
    assert_eq!(script.refuse(close.clone()), held);
    script.ok(revoke("t1", "m1"));
    let round = script.room().floor.round_sequence;
    script.ok(Event::QuietStarted(QuietStarted {
        round_sequence: round,
        duration_ms: 1,
    }));
    assert_eq!(script.refuse(close.clone()), held);
    script.ok(Event::QuietCancelled(QuietCancelled {
        round_sequence: round,
        reason: QuietCancelReason::UserAction,
    }));
    script.ok(close);
}

#[test]
fn member_identities_are_never_reused_and_removed_profiles_stay() {
    let mut script = Script::new();
    let added = |profile| Event::MemberAdded(MemberAdded { member: profile });
    assert_eq!(
        script.refuse(added(profile("m1"))),
        "the member id is already used"
    );
    assert_eq!(
        script.refuse(added(GroupMemberProfile {
            alias: "Alias m1".into(),
            ..profile("m4")
        })),
        "the member alias or name is already used"
    );
    assert_eq!(
        script.refuse(added(GroupMemberProfile {
            display_name: "Name m2".into(),
            ..profile("m4")
        })),
        "the member alias or name is already used"
    );
    script.ok(added(profile("m4")));
    let removed = |id| {
        Event::MemberRemoved(MemberRemoved {
            member_id: member(id),
        })
    };
    assert_eq!(
        script.refuse(removed("m9")),
        "the member does not exist",
        "no implicit member"
    );
    script.ok(removed("m4"));
    assert_eq!(script.member_state("m4").status, MemberStatus::Removed {});
    assert_eq!(script.member_state("m4").profile, profile("m4"));
    assert_eq!(script.refuse(removed("m4")), "the member was removed");
    assert_eq!(
        script.refuse(added(profile("m4"))),
        "the member id is already used"
    );
    assert_eq!(
        script.refuse(added(GroupMemberProfile {
            alias: "Alias m4".into(),
            ..profile("m5")
        })),
        "the member alias or name is already used"
    );
    assert_eq!(script.refuse(offline("m4")), "the member was removed");
    assert_eq!(
        script.refuse(Event::AuthorChanged(AuthorChanged {
            member_id: member("m4"),
            reason: AuthorChangeReason::UserSelected,
        })),
        "the member was removed"
    );
    assert_eq!(
        script.refuse(Event::AuthorChanged(AuthorChanged {
            member_id: member("m9"),
            reason: AuthorChangeReason::UserSelected,
        })),
        "the member does not exist"
    );
}

#[test]
fn membership_changes_do_not_invent_floor_or_call_rows() {
    let mut script = discussing();
    script.grant("t1", "m1");
    let purpose = Purpose::Speak {
        floor_token: token("t1"),
    };
    script.start("speak", "m1", purpose.clone());
    script.start("other", "m2", Purpose::Proposal {});

    script.ok(offline("m1"));
    assert_eq!(
        script.refuse(offline("m1")),
        "only an online member can go offline"
    );
    assert!(script.room().floor.holder.is_some(), "no revocation");
    assert_eq!(script.projection.unresolved_calls().count(), 2);

    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m2"),
    }));
    assert_eq!(script.projection.unresolved_calls().count(), 2);
    assert_eq!(
        script.refuse(Event::MemberRestored(MemberRestored {
            member_id: member("m2"),
        })),
        "the member was removed"
    );
    assert_eq!(
        script.refuse(Event::MemberRestored(MemberRestored {
            member_id: member("m3"),
        })),
        "only an offline member can be restored"
    );

    // The explicit rows can follow, in the order the coordinator wrote them.
    script.ok(revoke("t1", "m1"));
    script.end("speak", GroupCallOutcome::Cancelled);
    script.end("other", GroupCallOutcome::Cancelled);
    assert_eq!(script.projection.unresolved_calls().count(), 0);

    assert_eq!(
        script.refuse(script.grant_event("t2", "m1")),
        "the member is not online"
    );
    assert_eq!(
        script.refuse(script.grant_event("t2", "m2")),
        "the member is not online"
    );
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "new",
            "m1",
            Purpose::Summary {}
        ))),
        "the member is not online"
    );
    script.ok(Event::MemberRestored(MemberRestored {
        member_id: member("m1"),
    }));
    assert_eq!(script.member_state("m1").status, MemberStatus::Online {});
    script.start("new", "m1", Purpose::Summary {});
}

#[test]
fn floor_grants_are_exact_and_never_replace_a_holder() {
    let mut script = discussing();
    let next = script.next();
    let grant_at = |at| {
        Event::FloorGranted(FloorGrant {
            token: token("t1"),
            member_id: member("m1"),
            granted_at_sequence: at,
            forced_by_user: true,
        })
    };
    assert_eq!(
        script.refuse(grant_at(next + 1)),
        "a grant records its own event sequence"
    );
    assert_eq!(
        script.refuse(grant_at(next - 1)),
        "a grant records its own event sequence"
    );
    script.ok(grant_at(next));
    assert_eq!(
        script
            .room()
            .floor
            .holder
            .as_ref()
            .unwrap()
            .granted_at_sequence,
        next
    );
    assert_eq!(
        script.refuse(script.grant_event("t2", "m2")),
        "the floor is already held"
    );
    assert_eq!(
        script.refuse(script.grant_event("t1", "m1")),
        "the floor is already held"
    );
    let mismatch = "revocation does not match the held token";
    assert_eq!(script.refuse(revoke("t2", "m1")), mismatch);
    assert_eq!(script.refuse(revoke("t1", "m2")), mismatch);
    script.ok(revoke("t1", "m1"));
    assert!(script.room().floor.holder.is_none());
    assert_eq!(script.refuse(revoke("t1", "m1")), mismatch);
    assert!(matches!(
        script.projection.floor_token(&token("t1")).unwrap().end,
        Some(GroupFloorTokenEnd::Revoked { .. })
    ));
    assert_eq!(
        script.refuse(script.grant_event("t1", "m2")),
        "the floor token was already used"
    );
}

#[test]
fn quiet_facts_agree_with_the_round_and_store_no_deadline() {
    let mut script = discussing();
    let round = script.room().floor.round_sequence;
    let started = |round_sequence| {
        Event::QuietStarted(QuietStarted {
            round_sequence,
            duration_ms: 10_000,
        })
    };
    let cancelled = |round_sequence| {
        Event::QuietCancelled(QuietCancelled {
            round_sequence,
            reason: QuietCancelReason::UserMessage,
        })
    };
    assert_eq!(
        script.refuse(cancelled(round)),
        "quiet is not running",
        "nothing to cancel"
    );
    assert_eq!(
        script.refuse(started(round + 1)),
        "quiet does not name the current round"
    );
    let at = script.ok(started(round));
    assert_eq!(
        script.room().floor.quiet,
        Some(QuietCountdown {
            started_at_sequence: at,
            duration_ms: 10_000,
        })
    );
    assert_eq!(script.refuse(started(round)), "quiet is already running");
    assert_eq!(
        script.refuse(cancelled(round + 9)),
        "quiet cancel does not name the running round"
    );

    // The user's message is recorded first and the cancel row follows it.
    script.user_says("client-1");
    assert_ne!(script.room().floor.round_sequence, round);
    assert!(script.room().floor.quiet.is_some(), "no invented cancel");
    script.ok(cancelled(round));
    assert!(script.room().floor.quiet.is_none());

    // A countdown nobody cancelled ends with the phase; the contract has no expiry row.
    let current = script.room().floor.round_sequence;
    script.ok(started(current));
    script.phase(GroupPhase::ListingDecisions);
    assert!(script.room().floor.quiet.is_none());
}

#[test]
fn author_handoff_fences_late_content_and_does_not_rewrite_accepted_work() {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    script.start("old-list", "m1", Purpose::ListDecisions {});
    script.ok(Event::AuthorHandoff(AuthorHandoff {
        member_id: member("m2"),
    }));
    assert_eq!(
        script.refuse(Event::CallSettled(
            script.submitted("old-list", decision_list(vec![]))
        )),
        "the author was replaced after this call started"
    );
    let wrong_author = script.started("old-owner", "m1", Purpose::ListDecisions {});
    assert_eq!(
        script.refuse(Event::CallStarted(wrong_author)),
        "the call does not belong to the selected author"
    );
    script.end("old-list", GroupCallOutcome::Cancelled);
    let accepted = script.call(
        "new-list",
        "m2",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 1, &["a", "b"])]),
    );
    let decisions = script.room().decisions.clone();
    script.ok(Event::AuthorHandoff(AuthorHandoff {
        member_id: member("m3"),
    }));
    assert_eq!(script.room().decisions, decisions);
    assert_eq!(
        script
            .projection
            .call(&call("new-list"))
            .unwrap()
            .settlement
            .as_ref()
            .unwrap()
            .sequence,
        accepted
    );
}

#[test]
fn a_joined_member_cannot_bid_or_hold_the_floor_until_the_next_round() {
    let mut script = discussing();
    let newcomer = member("m4");
    let before = script.room().floor.round_sequence;
    script.ok(Event::MemberJoined(MemberAdded {
        member: profile("m4"),
    }));
    assert!(
        script
            .projection
            .member_waits_for_discussion_round(&newcomer)
    );
    assert_eq!(script.room().floor.round_sequence, before);
    let started = script.started(
        "early-bid",
        "m4",
        Purpose::FloorBid {
            round_sequence: before,
            bid_generation: script.room().floor.bid_generation,
        },
    );
    assert_eq!(
        script.refuse(Event::CallStarted(started)),
        "the new member joins the floor on the next round"
    );
    assert_eq!(
        script.refuse(script.grant_event("early-floor", "m4")),
        "the new member joins the floor on the next round"
    );
    script.ok(Event::UserMessage(user_message(
        "next-round",
        "The next round may begin",
    )));
    assert!(script.room().floor.round_sequence > before);
    assert!(
        !script
            .projection
            .member_waits_for_discussion_round(&newcomer)
    );
    script.grant("new-floor", "m4");
}

#[test]
fn resuming_a_paused_discussion_admits_its_joined_members() {
    let mut script = discussing();
    let newcomer = member("m4");
    let round = script.room().floor.round_sequence;
    script.ok(Event::Paused(Paused {
        reason: PauseReason::User,
    }));
    script.ok(Event::MemberJoined(MemberAdded {
        member: profile("m4"),
    }));
    assert_eq!(script.room().floor.round_sequence, round);
    assert!(
        script
            .projection
            .member_waits_for_discussion_round(&newcomer)
    );
    let resumed = script.ok(Event::Resumed(Resumed {
        reason: PauseReason::User,
    }));
    assert_eq!(script.room().floor.round_sequence, resumed);
    assert!(
        !script
            .projection
            .member_waits_for_discussion_round(&newcomer)
    );
}
