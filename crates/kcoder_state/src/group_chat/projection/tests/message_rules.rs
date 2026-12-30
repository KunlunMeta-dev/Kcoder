//! Discussion rounds, bids and messages. `Script::refuse` also proves nothing moved.
use super::*;

#[test]
fn entering_discussion_opens_a_round_for_the_first_bid() {
    let mut script = Script::new();
    let at = script.phase(GroupPhase::Discussing);
    assert_eq!(script.room().floor.round_sequence, at);
    script.start("bid", "m1", script.bid());
    script.submit("bid", pass());
    assert!(script.room().floor.passed.contains(&member("m1")));
}

#[test]
fn a_user_message_advances_the_round_and_invents_no_bids_cleared() {
    let mut script = discussing();
    script.start("bid", "m1", script.bid());
    script.submit("bid", bid_request());
    script.start("pass", "m2", script.bid());
    script.submit("pass", pass());
    let generation = script.bid_generation();

    let at = script.user_says("client-1");
    let floor = &script.room().floor;
    assert_eq!(floor.round_sequence, at);
    assert_eq!(floor.bid_generation, generation);
    assert_eq!(floor.queued.len(), 1, "the row that clears it is separate");
    assert!(floor.passed.is_empty(), "a new round clears passes");

    assert_eq!(
        script.refuse(clear_bids(generation)),
        "bids clear must name the next generation"
    );
    assert_eq!(
        script.refuse(clear_bids(generation + 2)),
        "bids clear must name the next generation"
    );
    script.ok(clear_bids(generation + 1));
    assert!(script.room().floor.queued.is_empty());
    assert_eq!(script.bid_generation(), generation + 1);
}

#[test]
fn old_round_bids_survive_member_speech_and_old_generations_do_not_requeue() {
    let mut script = discussing();
    let first_round = script.room().floor.round_sequence;
    let bid = script.bid();
    for (id, who) in [("late-bid", "m1"), ("late-pass", "m2"), ("queued", "m3")] {
        script.start(id, who, bid.clone());
    }
    assert_eq!(script.room().floor.awaiting.len(), 3);

    let at = script.submit("queued", bid_request());
    let queued = script.room().floor.queued[0].clone();
    assert_eq!(queued.member_id, member("m3"));
    assert_eq!(queued.bid_sequence, at);
    assert_eq!(queued.round_sequence, first_round);
    assert_eq!(queued.bid_generation, 1);
    assert_eq!(
        queued.tag,
        BidTag::Challenge,
        "from the accepted submission"
    );
    assert!(!script.room().floor.awaiting.contains(&member("m3")));

    // m3 keeps its queued bid while m1 speaks, although that message starts a new round.
    script.speak("speak-1", "t1", "m1");
    let second_round = script.room().floor.round_sequence;
    assert_ne!(second_round, first_round);
    assert_eq!(script.room().floor.queued, [queued]);

    // A late bid enters with its own round, and a late pass is settled and dropped.
    script.submit("late-bid", bid_request());
    assert_eq!(script.room().floor.queued[1].round_sequence, first_round);
    script.submit("late-pass", pass());
    assert!(script.room().floor.passed.is_empty());
    assert!(script.room().floor.awaiting.is_empty());
    assert!(
        script
            .projection
            .call(&call("late-pass"))
            .unwrap()
            .is_settled()
    );

    // A stale start is refused outright.
    assert_eq!(
        script.refuse(Event::CallStarted(script.started("old", "m2", bid))),
        "a bid call must name the current round and generation"
    );
    assert_eq!(
        script.refuse(Event::CallStarted(script.started(
            "future",
            "m2",
            Purpose::FloorBid {
                round_sequence: second_round,
                bid_generation: 2,
            }
        ))),
        "a bid call must name the current round and generation"
    );
}

#[test]
fn results_of_a_cleared_generation_are_not_accepted() {
    let mut script = discussing();
    let bid = script.bid();
    script.start("old-bid", "m1", bid.clone());
    script.start("old-pass", "m2", bid);
    script.user_says("client-1");
    script.ok(clear_bids(2));
    assert!(script.room().floor.awaiting.is_empty());

    assert_eq!(
        script.refuse_submission("old-bid", bid_request()),
        "the bid belongs to a cleared generation"
    );
    assert_eq!(
        script.refuse_submission("old-pass", pass()),
        "the pass belongs to a cleared generation"
    );
    script.end("old-bid", GroupCallOutcome::Cancelled);
    script.end("old-pass", GroupCallOutcome::Timeout);
    assert!(script.room().floor.queued.is_empty());
    assert!(script.room().floor.passed.is_empty());
}

#[test]
fn a_member_holds_one_queued_bid_and_a_new_bid_replaces_a_pass() {
    let mut script = discussing();
    let bid = script.bid();
    script.start("pass", "m1", bid.clone());
    script.start("bid-1", "m1", bid.clone());
    script.start("bid-2", "m1", bid);
    script.submit("pass", pass());
    assert!(script.room().floor.passed.contains(&member("m1")));
    assert!(
        script.room().floor.awaiting.contains(&member("m1")),
        "two of its bid calls are still live"
    );
    script.submit("bid-1", bid_request());
    assert!(script.room().floor.passed.is_empty());
    assert_eq!(
        script.refuse_submission("bid-2", bid_request()),
        "the member already holds a queued bid"
    );
    script.end("bid-2", GroupCallOutcome::NoSubmission);
    assert!(script.room().floor.awaiting.is_empty());

    // Being granted the floor consumes the bid.
    script.grant("t1", "m1");
    assert!(script.room().floor.queued.is_empty());
}

#[test]
fn speech_must_use_the_held_token_and_counts_exactly_once() {
    let mut script = discussing();
    let speak = |id: &str| Purpose::Speak {
        floor_token: token(id),
    };
    let used = "a speak call must use the member's held token";
    assert_eq!(
        script.refuse(Event::CallStarted(script.started("s", "m1", speak("t1")))),
        used
    );
    script.grant("t1", "m1");
    assert_eq!(
        script.refuse(Event::CallStarted(script.started("s", "m2", speak("t1")))),
        used
    );
    assert_eq!(
        script.refuse(Event::CallStarted(script.started("s", "m1", speak("t2")))),
        used
    );

    // A revoked token cannot deliver content, though the call can still end.
    script.start("revoked", "m1", speak("t1"));
    script.ok(revoke("t1", "m1"));
    assert_eq!(
        script.refuse_submission("revoked", message()),
        "the call's floor token is no longer held"
    );
    assert_eq!(
        script.refuse_submission("revoked", pass()),
        "the call's floor token is no longer held"
    );
    script.end("revoked", GroupCallOutcome::Cancelled);
    assert_eq!(script.room().usage.discussion_messages, 0);
    assert_eq!(script.member_state("m1").speak_count, 0);

    // A failed attempt keeps the token until a row says otherwise.
    script.grant("t2", "m1");
    script.start("failed", "m1", speak("t2"));
    script.end("failed", GroupCallOutcome::ProviderError);
    assert!(script.room().floor.holder.is_some());
    let mut retry = script.started("retry", "m1", speak("t2"));
    retry.retry_of = Some(call("failed"));
    script.ok(Event::CallStarted(retry));
    let at = script.submit("retry", message());

    assert!(script.room().floor.holder.is_none(), "a message spends it");
    assert_eq!(script.room().floor.round_sequence, at);
    assert_eq!(script.room().usage.discussion_messages, 1);
    assert_eq!(script.member_state("m1").speak_count, 1);
    assert_eq!(script.member_state("m1").last_spoke_sequence, Some(at));
    assert!(matches!(
        &script.projection.floor_token(&token("t2")).unwrap().end,
        Some(GroupFloorTokenEnd::Spent { sequence, call_id })
            if *sequence == at && *call_id == call("retry")
    ));
    assert_eq!(
        script.refuse(revoke("t2", "m1")),
        "revocation does not match the held token"
    );
    assert_eq!(
        script.refuse(Event::CallSettled(script.submitted("retry", message()))),
        "the call is already settled"
    );
    assert_eq!(script.room().usage.discussion_messages, 1);
}

#[test]
fn passing_with_the_floor_spends_it_without_a_message() {
    let mut script = discussing();
    let round = script.room().floor.round_sequence;
    script.grant("t1", "m1");
    script.call(
        "pass",
        "m1",
        Purpose::Speak {
            floor_token: token("t1"),
        },
        pass(),
    );
    let floor = &script.room().floor;
    assert!(floor.holder.is_none());
    assert!(floor.passed.contains(&member("m1")));
    assert_eq!(floor.round_sequence, round);
    assert_eq!(script.room().usage.discussion_messages, 0);
    assert_eq!(script.member_state("m1").speak_count, 0);
}

/// A held call whose round moved on under it, with another member's current pass recorded.
fn old_speak_call_after_a_user_message() -> Script {
    let mut script = discussing();
    script.grant("t1", "m1");
    script.start(
        "speak",
        "m1",
        Purpose::Speak {
            floor_token: token("t1"),
        },
    );
    script.user_says("client-1");
    script.ok(clear_bids(2));
    script.call("pass-2", "m2", script.bid(), pass());
    script
}

#[test]
fn a_pass_with_the_floor_answers_only_a_round_its_call_saw() {
    let mut script = old_speak_call_after_a_user_message();
    let at = script.submit("speak", pass());

    let floor = &script.room().floor;
    assert!(floor.holder.is_none(), "the token is spent all the same");
    assert!(!floor.passed.contains(&member("m1")));
    assert!(floor.passed.contains(&member("m2")));
    assert!(matches!(
        &script.projection.floor_token(&token("t1")).unwrap().end,
        Some(GroupFloorTokenEnd::Spent { sequence, .. }) if *sequence == at
    ));
    // The settlement counts once, like any accepted one: it only says nothing about the round.
    let usage = script.room().usage;
    assert_eq!(usage.measured_tokens, 200);
    assert_eq!(script.missed("m1"), 0);
    assert_eq!(
        script.refuse(Event::CallSettled(script.submitted("speak", pass()))),
        "the call is already settled"
    );

    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert!(replayed == script.projection);
}

#[test]
fn a_held_call_started_after_the_round_began_can_pass_it() {
    let mut script = discussing();
    script.grant("t1", "m1");
    script.user_says("client-1");
    let purpose = Purpose::Speak {
        floor_token: token("t1"),
    };
    script.call("speak", "m1", purpose, pass());
    assert!(script.room().floor.passed.contains(&member("m1")));
}

#[test]
fn an_old_held_call_can_still_speak_and_opens_a_new_round() {
    let mut script = old_speak_call_after_a_user_message();
    let at = script.submit("speak", message());
    let floor = &script.room().floor;
    assert_eq!(floor.round_sequence, at);
    assert!(floor.passed.is_empty());
    assert_eq!(script.member_state("m1").speak_count, 1);
}

#[test]
fn the_bid_generation_fact_follows_only_real_rows() {
    let mut script = Script::new();
    let created = *script.projection.bid_generation().unwrap();
    assert_eq!(
        (created.sequence, created.generation, created.reason),
        (1, 1, None)
    );

    // Nothing but `BidsCleared` moves it, whatever else starts a round.
    script.phase(GroupPhase::Discussing);
    script.user_says("client-1");
    assert!(*script.projection.bid_generation().unwrap() == created);

    let refused = script.refuse(clear_bids(3));
    assert_eq!(refused, "bids clear must name the next generation");
    assert!(*script.projection.bid_generation().unwrap() == created);

    let at = script.ok(clear_bids(2));
    let cleared = *script.projection.bid_generation().unwrap();
    assert_eq!(
        (cleared.sequence, cleared.generation, cleared.reason),
        (at, 2, Some(BidsClearReason::UserMessage))
    );
    assert_eq!(cleared.generation, script.bid_generation());

    assert!(GroupProjection::new(room_id()).bid_generation().is_none());
    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert_eq!(replayed.bid_generation(), Some(&cleared));
}

#[test]
fn message_identities_are_durable_and_conflicts_are_detected() {
    let mut script = discussing();
    let original = user_message("client-1", SECRET);
    let at = script.ok(Event::UserMessage(original.clone()));

    assert_eq!(
        script.projection.reconcile_client_message(&original),
        GroupClientMessageMatch::Original { sequence: at }
    );
    assert_eq!(
        script
            .projection
            .reconcile_client_message(&user_message("client-1", "other")),
        GroupClientMessageMatch::Conflict { sequence: at }
    );
    assert_eq!(
        script
            .projection
            .reconcile_client_message(&user_message("client-2", "other")),
        GroupClientMessageMatch::New
    );
    let found = script
        .projection
        .client_message(&ClientMessageId::new("client-1"))
        .unwrap();
    assert_eq!(found.sequence, at);
    assert_eq!(found.message, &original);

    let duplicate = "the client message id is already recorded";
    assert_eq!(script.refuse(Event::UserMessage(original)), duplicate);
    assert_eq!(
        script.refuse(Event::UserMessage(user_message("client-1", "other"))),
        duplicate
    );
    assert_eq!(script.projection.messages().count(), 1);
    assert_eq!(
        script.refuse(Event::UserMessage(UserMessage {
            mentions: vec![member("m9")],
            ..user_message("client-2", SECRET)
        })),
        "a mention names an unknown member"
    );
}

#[test]
fn questions_are_skipped_only_where_they_were_asked() {
    let mut script = discussing();
    let skip = |message_sequence| Event::QuestionSkipped(QuestionSkipped { message_sequence });
    let user_at = script.user_says("client-1");
    script.grant("t1", "m1");
    let speak = Purpose::Speak {
        floor_token: token("t1"),
    };
    script.start("plain", "m1", speak);
    assert_eq!(
        script.refuse_submission(
            "plain",
            AcceptedSubmission::MemberMessage(speech(false, &["m9"]))
        ),
        "a mention names an unknown member"
    );
    let plain_at = script.submit("plain", message());
    script.grant("t2", "m2");
    let asked_at = script.call(
        "asked",
        "m2",
        Purpose::Speak {
            floor_token: token("t2"),
        },
        AcceptedSubmission::MemberMessage(speech(true, &["m1"])),
    );

    let missing = "skip does not name a member question";
    assert_eq!(script.refuse(skip(user_at)), missing);
    assert_eq!(script.refuse(skip(plain_at)), missing);
    assert_eq!(script.refuse(skip(asked_at + 50)), missing);
    let at = script.ok(skip(asked_at));
    assert_eq!(
        script.refuse(skip(asked_at)),
        "the question was already skipped"
    );
    let GroupMessage::Member(asked) = script.projection.message_at(asked_at).unwrap() else {
        panic!("not a member message");
    };
    assert_eq!(asked.question_skipped_at, Some(at));
    assert_eq!(asked.floor_token, &token("t2"));
    assert_eq!(asked.accepted.member_id, &member("m2"));
}
