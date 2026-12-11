//! Decisions, sealed receipts and reveals. `Script::refuse` also proves nothing moved.
use super::*;

#[test]
fn voting_cannot_open_on_a_charter_the_room_has_left() {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 1, &["a", "b"])]),
    );
    script.phase(GroupPhase::Voting);
    let opened = script.voting_open(1, &["m1"], &[("d1", 1)]);
    script.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter: charter("next"),
    }));
    assert_eq!(
        script.refuse(opened),
        "snapshot does not name the current charter"
    );
}

#[test]
fn voting_and_ballots_use_the_phase_snapshot() {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 1, &["a", "b"])]),
    );
    script.phase(GroupPhase::Voting);
    let frozen = *script.projection.phase_snapshot().unwrap();
    script.user_says("deferred");
    let Event::VotingOpened(mut later) = script.voting_open(1, &["m1"], &[("d1", 1)]) else {
        unreachable!()
    };
    later.snapshot.input_event_watermark = script.last();
    assert_eq!(
        script.refuse(Event::VotingOpened(later)),
        "voting must open on the phase snapshot"
    );
    script.ok(script.voting_open(1, &["m1"], &[("d1", 1)]));
    assert_eq!(
        script.projection.open_voting().unwrap().opened.snapshot,
        frozen
    );
    let purpose = Purpose::Ballot { ballot_revision: 1 };
    let mut ballot = script.started("ballot", "m1", purpose.clone());
    assert_eq!(ballot.snapshot, frozen);
    ballot.snapshot.input_event_watermark = script.last();
    assert_eq!(
        script.refuse(Event::CallStarted(ballot)),
        "a parallel call must use the phase snapshot"
    );

    // The round stays open until its void is written, and a ballot still answers that round.
    script.phase(GroupPhase::Discussing);
    assert_eq!(
        script.refuse(Event::CallStarted(script.started("late", "m1", purpose))),
        "a ballot call must use the opened voting snapshot"
    );
}

#[test]
fn decisions_keep_their_identity_through_edits_and_removal() {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    let listed = decision_list(vec![
        draft("d1", 1, &["a", "b"]),
        draft("d2", 1, &["x", "y"]),
    ]);
    script.start("list-1", "m1", Purpose::ListDecisions {});
    let at = script.submit("list-1", listed.clone());
    script.start("list-2", "m1", Purpose::ListDecisions {});
    assert_eq!(
        script.refuse_submission("list-2", listed),
        "the decision id is already used"
    );
    assert_eq!(script.room().decisions.len(), 2);
    assert_eq!(script.room().decisions[0].state, DecisionState::Draft);

    let edit = |value| Event::DecisionEdited(DecisionEdited { draft: value });
    assert_eq!(
        script.refuse(edit(draft("d9", 2, &["a", "b"]))),
        "the decision does not exist"
    );
    assert_eq!(
        script.refuse(edit(draft("d1", 1, &["a", "c"]))),
        "a decision edit must increase its option revision"
    );
    script.ok(edit(draft("d1", 3, &["a", "c"])));
    assert_eq!(script.room().decisions[0].draft.option_revision, 3);
    let fact = script.projection.decision(&decision_id("d1")).unwrap();
    assert_eq!(fact.source_call, call("list-1"));
    assert_eq!(fact.revisions.len(), 2);
    assert_eq!(fact.revisions[0].sequence, at);
    assert_eq!(fact.revisions[0].draft.option_revision, 1);

    let confirm = |refs| Event::DecisionsConfirmed(DecisionsConfirmed { decisions: refs });
    let stale = "confirmation does not name the current option revision";
    assert_eq!(script.refuse(confirm(vec![revision_ref("d1", 1)])), stale);
    assert_eq!(
        script.refuse(confirm(vec![revision_ref("d9", 1)])),
        "the decision does not exist"
    );
    script.ok(confirm(vec![revision_ref("d1", 3), revision_ref("d2", 1)]));
    assert_eq!(script.projection.decision_confirmations().len(), 1);
    script.ok(confirm(Vec::new()));

    let remove = |id| {
        Event::DecisionRemoved(DecisionRemoved {
            decision_id: decision_id(id),
        })
    };
    assert_eq!(script.refuse(remove("d9")), "the decision does not exist");
    let removed_at = script.ok(remove("d2"));
    assert_eq!(script.room().decisions.len(), 1);
    assert_eq!(script.refuse(remove("d2")), "the decision does not exist");
    assert_eq!(
        script
            .projection
            .decision(&decision_id("d2"))
            .unwrap()
            .removed_at,
        Some(removed_at)
    );
    assert_eq!(
        script.refuse(confirm(vec![revision_ref("d2", 1)])),
        "the decision does not exist"
    );
    script.start("list-3", "m1", Purpose::ListDecisions {});
    assert_eq!(
        script.refuse_submission("list-3", decision_list(vec![draft("d2", 1, &["x", "y"])])),
        "the decision id is already used"
    );
}

#[test]
fn voting_opens_on_real_members_and_current_revisions() {
    let mut script = Script::new();
    script.phase(GroupPhase::ListingDecisions);
    script.call(
        "list",
        "m1",
        Purpose::ListDecisions {},
        decision_list(vec![draft("d1", 2, &["a", "b"])]),
    );
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m4"),
    }));
    let wrong_phase = script.voting_open(1, &["m1"], &[("d1", 2)]);
    let Event::VotingOpened(mut opened) = wrong_phase else {
        unreachable!()
    };
    opened.snapshot.phase = GroupPhase::Voting;
    assert_eq!(
        script.refuse(Event::VotingOpened(opened)),
        "snapshot does not name the current phase"
    );
    script.phase(GroupPhase::Voting);

    let roster = "the voting roster names a member that cannot vote";
    assert_eq!(
        script.refuse(script.voting_open(1, &["m9"], &[("d1", 2)])),
        roster
    );
    assert_eq!(
        script.refuse(script.voting_open(1, &["m1", "m4"], &[("d1", 2)])),
        roster
    );
    assert_eq!(
        script.refuse(script.voting_open(1, &["m1"], &[("d1", 1)])),
        "voting does not name the current option revision"
    );
    assert_eq!(
        script.refuse(script.voting_open(1, &["m1"], &[("d9", 1)])),
        "the decision does not exist"
    );
    let Event::VotingOpened(mut future) = script.voting_open(1, &["m1"], &[("d1", 2)]) else {
        unreachable!()
    };
    future.snapshot.input_event_watermark = script.next();
    assert_eq!(
        script.refuse(Event::VotingOpened(future)),
        "snapshot watermark is not an earlier event"
    );
    script.ok(script.voting_open(3, &["m1", "m2"], &[("d1", 2)]));
    assert_eq!(script.room().decisions[0].state, DecisionState::Voting);
    assert_eq!(
        script.refuse(script.voting_open(4, &["m1"], &[("d1", 2)])),
        "voting is already open"
    );
    script.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 3,
        reason: VotingVoidReason::UserAbandoned,
    }));
    assert_eq!(
        script.refuse(script.voting_open(3, &["m1"], &[("d1", 2)])),
        "ballot revision must increase"
    );
    assert_eq!(
        script.refuse(script.voting_open(2, &["m1"], &[("d1", 2)])),
        "ballot revision must increase"
    );
}

#[test]
fn the_opened_roster_is_a_snapshot_of_its_moment() {
    let mut script = voting();
    let roster = script.projection.open_voting().unwrap().opened.clone();
    script.ok(Event::MemberAdded(MemberAdded {
        member: profile("m4"),
    }));
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m3"),
    }));
    assert_eq!(script.projection.open_voting().unwrap().opened, roster);
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "b",
            "m4",
            Purpose::Ballot { ballot_revision: 1 }
        ))),
        "the member is not on the voting roster"
    );
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "b",
            "m1",
            Purpose::Ballot { ballot_revision: 9 }
        ))),
        "that ballot revision is not open"
    );
}

#[test]
fn sealed_receipts_bind_their_round_slot_and_reference() {
    let mut script = voting();
    ballot_call(&mut script, "b1", "m1");
    ballot_call(&mut script, "b2", "m2");
    ballot_call(&mut script, "b1-again", "m1");

    let pinned = "the receipt does not name an opened decision revision";
    assert_eq!(
        script.refuse_submission("b1", sealed(vec![receipt("r1", "d1", "m1", 2, 1)])),
        pinned
    );
    assert_eq!(
        script.refuse_submission("b1", sealed(vec![receipt("r1", "d9", "m1", 1, 1)])),
        pinned
    );
    let at = script.submit(
        "b1",
        sealed(vec![
            receipt("r1", "d1", "m1", 1, 1),
            receipt("r2", "d2", "m1", 1, 1),
        ]),
    );
    let fact = script
        .projection
        .ballot_receipt(&SealedBallotRef::new("r1"))
        .unwrap();
    assert_eq!(fact.sequence, at);
    assert_eq!(fact.call_id, call("b1"));
    assert_eq!(fact.voided_at, None);

    assert_eq!(
        script.refuse_submission("b2", sealed(vec![receipt("r1", "d1", "m2", 1, 1)])),
        "the ballot reference was already used"
    );
    assert_eq!(
        script.refuse_submission("b1-again", sealed(vec![receipt("r3", "d1", "m1", 1, 1)])),
        "the member already sealed that decision"
    );
    script.end("b1-again", GroupCallOutcome::Cancelled);
    assert_eq!(
        script.projection.open_voting().unwrap().receipts.len(),
        2,
        "refused and failed calls add no receipt"
    );
}

#[test]
fn a_reveal_must_match_the_opened_round_and_its_receipts() {
    let mut script = voting();
    let roster = ["m1", "m2", "m3"];
    ballot_call(&mut script, "b1", "m1");
    script.submit(
        "b1",
        sealed(vec![
            receipt("r1", "d1", "m1", 1, 1),
            receipt("r2", "d2", "m1", 1, 1),
        ]),
    );
    ballot_call(&mut script, "b2", "m2");
    script.end("b2", GroupCallOutcome::Timeout);

    let d1 = |ballots| decision_reveal("d1", 1, &["a", "b"], ballots, 3);
    let d2 = |ballots| decision_reveal("d2", 1, &["x", "y", "z"], ballots, 3);
    let good_d1 = || vec![revealed("r1", "d1", "m1", (1, 1), &["a", "b"])];
    let good_d2 = || vec![revealed("r2", "d2", "m1", (1, 1), &["x", "y", "z"])];

    assert_eq!(
        script.refuse(reveal(9, &roster, vec![d1(vec![]), d2(vec![])])),
        "that ballot revision is not open"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &["m1", "m2"],
            vec![
                decision_reveal("d1", 1, &["a", "b"], good_d1(), 2),
                decision_reveal("d2", 1, &["x", "y", "z"], good_d2(), 2),
            ]
        )),
        "the reveal does not use the opened roster"
    );
    assert_eq!(
        script.refuse(reveal(1, &roster, vec![d1(good_d1())])),
        "the reveal does not cover the opened decisions"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &roster,
            vec![
                d1(good_d1()),
                decision_reveal("d2", 2, &["x", "y", "z"], vec![], 3)
            ]
        )),
        "the reveal does not name an opened decision revision"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &roster,
            vec![
                d1(good_d1()),
                decision_reveal("d2", 1, &["x", "y", "w"], vec![], 3)
            ]
        )),
        "the tally does not cover the decision's options"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &roster,
            vec![
                d1(vec![revealed("forged", "d1", "m2", (1, 1), &["a", "b"])]),
                d2(good_d2())
            ]
        )),
        "a revealed ballot has no accepted receipt"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &roster,
            vec![
                d1(vec![revealed("r2", "d1", "m1", (1, 1), &["a", "b"])]),
                d2(vec![])
            ]
        )),
        "a revealed ballot does not match its receipt"
    );
    assert_eq!(
        script.refuse(reveal(
            1,
            &roster,
            vec![
                d1(vec![revealed("r1", "d1", "m2", (1, 1), &["a", "b"])]),
                d2(good_d2())
            ]
        )),
        "the revealed ballot belongs to another member"
    );
    assert_eq!(
        script.refuse(reveal(1, &roster, vec![d1(good_d1()), d2(vec![])])),
        "the reveal omits an accepted receipt"
    );

    let at = script.ok(reveal(1, &roster, vec![d1(good_d1()), d2(good_d2())]));
    let room = script.room();
    assert_eq!(room.decisions[0].state, DecisionState::Tallied);
    assert!(room.decisions[0].tally.is_some());
    assert!(
        room.decisions[0].resolution.is_none(),
        "a tally adopts nothing"
    );
    assert!(script.projection.open_voting().is_none());
    assert!(matches!(
        script.projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Revealed { sequence, .. }) if sequence == at
    ));
    assert_eq!(
        script.refuse(reveal(1, &roster, vec![d1(good_d1()), d2(good_d2())])),
        "that ballot revision is not open"
    );
}

#[test]
fn a_decision_changed_during_voting_blocks_the_reveal_until_voided() {
    let mut script = voting();
    let roster = ["m1", "m2", "m3"];
    script.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft("d1", 2, &["a", "c"]),
    }));
    let reveal_all = reveal(
        1,
        &roster,
        vec![
            decision_reveal("d1", 1, &["a", "b"], vec![], 3),
            decision_reveal("d2", 1, &["x", "y", "z"], vec![], 3),
        ],
    );
    assert_eq!(
        script.refuse(reveal_all.clone()),
        "the decision changed after voting opened"
    );
    script.ok(Event::DecisionRemoved(DecisionRemoved {
        decision_id: decision_id("d2"),
    }));
    assert_eq!(
        script.refuse(reveal_all),
        "the decision changed after voting opened"
    );
    script.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::DecisionEdited,
    }));
    assert_eq!(script.room().decisions.len(), 1);
    assert_eq!(script.room().decisions[0].state, DecisionState::Draft);
    assert_eq!(script.room().decisions[0].draft.option_revision, 2);
}

#[test]
fn voiding_takes_receipts_out_of_the_count_without_exposing_or_freeing_them() {
    let mut script = voting();
    ballot_call(&mut script, "b1", "m1");
    script.submit("b1", sealed(vec![receipt("r1", "d1", "m1", 1, 1)]));
    ballot_call(&mut script, "late", "m2");
    let voided = |revision| {
        Event::VotingVoided(VotingVoided {
            ballot_revision: revision,
            reason: VotingVoidReason::CharterRevised,
        })
    };
    assert_eq!(script.refuse(voided(2)), "that ballot revision is not open");
    let at = script.ok(voided(1));
    assert_eq!(script.refuse(voided(1)), "that ballot revision is not open");
    assert_eq!(
        script
            .projection
            .ballot_receipt(&SealedBallotRef::new("r1"))
            .unwrap()
            .voided_at,
        Some(at)
    );
    assert!(matches!(
        script.projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Voided { sequence, .. }) if sequence == at
    ));
    assert_eq!(script.room().decisions[0].state, DecisionState::Draft);

    // A ballot still in flight cannot land, and its reveal has nothing to stand on.
    assert_eq!(
        script.refuse_submission("late", sealed(vec![receipt("r2", "d1", "m2", 1, 1)])),
        "that ballot revision is not open"
    );
    script.end("late", GroupCallOutcome::Cancelled);
    assert_eq!(
        script.refuse(reveal(
            1,
            &["m1", "m2", "m3"],
            vec![decision_reveal(
                "d1",
                1,
                &["a", "b"],
                vec![revealed("r1", "d1", "m1", (1, 1), &["a", "b"])],
                3
            )]
        )),
        "that ballot revision is not open"
    );

    // A later round has a fresh slot for the member, and the old reference stays spent.
    script.ok(script.voting_open(2, &["m1"], &[("d1", 1)]));
    script.start("b2", "m1", Purpose::Ballot { ballot_revision: 2 });
    assert_eq!(
        script.refuse_submission("b2", sealed(vec![receipt("r1", "d1", "m1", 1, 2)])),
        "the ballot reference was already used"
    );
    script.submit("b2", sealed(vec![receipt("r3", "d1", "m1", 1, 2)]));
}

#[test]
fn ballot_content_exists_only_after_the_reveal() {
    let mut script = voting();
    ballot_call(&mut script, "b1", "m1");
    script.submit("b1", sealed(vec![receipt("r1", "d1", "m1", 1, 1)]));

    let sealed_text = serde_json::to_string(&script.rows).unwrap();
    assert!(!sealed_text.contains("ranking"));
    let state = serde_json::to_string(script.room()).unwrap();
    assert!(!state.contains("ranking"));
    assert!(script.projection.open_voting().unwrap().end.is_none());

    script.ok(reveal(
        1,
        &["m1", "m2", "m3"],
        vec![
            decision_reveal(
                "d1",
                1,
                &["a", "b"],
                vec![revealed("r1", "d1", "m1", (1, 1), &["a", "b"])],
                3,
            ),
            decision_reveal("d2", 1, &["x", "y", "z"], vec![], 3),
        ],
    ));
    let Some(GroupVotingEnd::Revealed { reveal, .. }) =
        &script.projection.voting_round(1).unwrap().end
    else {
        panic!("not revealed");
    };
    assert_eq!(reveal.decisions[0].ballots.len(), 1);
    let debug = format!("{:?}", script.projection.voting_round(1).unwrap());
    assert!(!debug.contains(SECRET) && !debug.contains("ranking"));
}

#[test]
fn a_resolution_is_a_user_fact_about_the_current_revision() {
    let mut script = voting();
    let resolve = |decision: &str, revision, chosen: &str| {
        Event::DecisionResolved(UserResolution {
            source: Default::default(),
            decision_id: decision_id(decision),
            option_revision: revision,
            chosen: option_id(chosen),
            overrode_tally: false,
            adopted_without_user: false,
            adjudicator: None,
            rationale: None,
        })
    };
    let blocked = "the decision cannot be resolved now";
    assert_eq!(script.refuse(resolve("d1", 1, "a")), blocked);
    script.ok(Event::VotingVoided(VotingVoided {
        ballot_revision: 1,
        reason: VotingVoidReason::UserAbandoned,
    }));
    assert_eq!(
        script.refuse(resolve("d9", 1, "a")),
        "the decision does not exist"
    );
    assert_eq!(
        script.refuse(resolve("d1", 2, "a")),
        "the resolution does not name the current option revision"
    );
    assert_eq!(
        script.refuse(resolve("d1", 1, "x")),
        "the resolution does not name an existing option"
    );
    script.ok(resolve("d1", 1, "b"));
    let decision = &script.room().decisions[0];
    assert_eq!(decision.state, DecisionState::Resolved);
    assert_eq!(decision.resolution.as_ref().unwrap().chosen, option_id("b"));
    assert_eq!(script.refuse(resolve("d1", 1, "a")), blocked);
    let frozen = "a resolved decision cannot change";
    assert_eq!(
        script.refuse(Event::DecisionEdited(DecisionEdited {
            draft: draft("d1", 2, &["a", "b"]),
        })),
        frozen
    );
    assert_eq!(
        script.refuse(Event::DecisionRemoved(DecisionRemoved {
            decision_id: decision_id("d1"),
        })),
        frozen
    );
    assert_eq!(
        script.refuse(script.voting_open(2, &["m1"], &[("d1", 1)])),
        "the decision cannot be voted on now"
    );
}

#[test]
fn editing_a_tallied_decision_clears_the_stale_tally_but_keeps_the_reveal() {
    let mut script = voting();
    script.ok(reveal(
        1,
        &["m1", "m2", "m3"],
        vec![
            decision_reveal("d1", 1, &["a", "b"], vec![], 3),
            decision_reveal("d2", 1, &["x", "y", "z"], vec![], 3),
        ],
    ));
    script.ok(Event::DecisionEdited(DecisionEdited {
        draft: draft("d1", 2, &["a", "c"]),
    }));
    assert_eq!(script.room().decisions[0].state, DecisionState::Draft);
    assert!(script.room().decisions[0].tally.is_none());
    assert!(matches!(
        script.projection.voting_round(1).unwrap().end,
        Some(GroupVotingEnd::Revealed { .. })
    ));

    // A tallied decision can be voted on again, as a user-requested revote.
    script.ok(script.voting_open(2, &["m1"], &[("d1", 2), ("d2", 1)]));
    assert_eq!(script.room().decisions[1].state, DecisionState::Voting);
    assert!(script.room().decisions[1].tally.is_none());
}
