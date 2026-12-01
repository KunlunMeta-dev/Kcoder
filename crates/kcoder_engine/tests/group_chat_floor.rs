//! The floor policy against real State rows: every room here is folded by `GroupProjection`
//! from validated envelopes, with no parallel model of the fold. Corrupted states that real
//! rows cannot reach are in `src/group_chat/floor/tests.rs`. The seeded invariants of plan
//! section 8.3 are the last module here.

use kcoder_engine::group_chat::floor::*;
use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[path = "../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;

use fixtures::*;

const WINDOW_MS: u64 = 20_000;
const QUIET_MS: u64 = 10_000;

fn at(millis: u64) -> FloorInstant {
    FloorInstant::new(1, millis)
}

fn ids(names: &[&str]) -> Vec<GroupMemberId> {
    names.iter().copied().map(member).collect()
}

/// The fixture's three-member discussion, with the clear its entry requires.
fn open_room() -> Script {
    let mut script = discussing();
    clear(&mut script, BidsClearReason::PhaseChanged);
    script
}

/// A room of `size` members, m1 upward, in `Discussing` with the entry cleared.
fn room_of(size: usize) -> Script {
    let mut room = configuration(ROOM);
    room.members = (1..=size)
        .map(|index| profile(&format!("m{index}")))
        .collect();
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    script.ok(Event::RoomCreated(room));
    script.phase(GroupPhase::Discussing);
    clear(&mut script, BidsClearReason::PhaseChanged);
    script
}

/// Decides, and proves the policy left the projection exactly as it found it.
fn decide(script: &Script, runtime: &FloorRuntime<'_>) -> FloorDecision {
    let before = script.projection.clone();
    let outcome = decide_floor(&script.projection, runtime).unwrap();
    assert!(script.projection == before, "the policy changed its source");
    outcome.decision
}

fn next(script: &Script) -> FloorDecision {
    decide(script, &FloorRuntime::at(at(0)))
}

#[track_caller]
fn granted(decision: FloorDecision) -> GroupMemberId {
    match decision {
        FloorDecision::Grant(selection) => selection.member_id,
        other => panic!("expected a grant, got {other:?}"),
    }
}

fn queue(script: &mut Script, id: &str, who: &str) -> u64 {
    let bid = script.bid();
    script.call(id, who, bid, bid_request())
}

fn pass_bid(script: &mut Script, id: &str, who: &str) -> u64 {
    let bid = script.bid();
    script.call(id, who, bid, pass())
}

fn ask(script: &mut Script, id: &str, who: &str) -> u64 {
    let bid = script.bid();
    script.start(id, who, bid)
}

fn speak_purpose(token_id: &str) -> Purpose {
    Purpose::Speak {
        floor_token: token(token_id),
    }
}

/// A grant with its Speak call running.
fn speaking(script: &mut Script, id: &str, token_id: &str, who: &str) {
    script.grant(token_id, who);
    script.start(id, who, speak_purpose(token_id));
}

fn says(script: &mut Script, id: &str, mentions: &[&str], interrupt: bool) -> u64 {
    script.ok(Event::UserMessage(UserMessage {
        mentions: ids(mentions),
        interrupt,
        ..user_message(id, "text")
    }))
}

fn clear(script: &mut Script, reason: BidsClearReason) {
    let bid_generation = script.bid_generation() + 1;
    script.ok(Event::BidsCleared(BidsCleared {
        bid_generation,
        reason,
    }));
}

fn window(script: &Script, opened_at: FloorInstant, requested: &[&str]) -> BidWindow {
    BidWindow {
        round_sequence: script.room().floor.round_sequence,
        bid_generation: script.bid_generation(),
        opened_at,
        requested: ids(requested).into_iter().collect(),
    }
}

fn revise_charter(script: &mut Script) {
    let revision = script.room().charter_revision + 1;
    script.ok(Event::CharterRevised(CharterRevised {
        revision,
        charter: charter("revised"),
    }));
}

/// Leaves and re-enters the discussion, which opens a new round without clearing the queue.
fn reenter_discussion(script: &mut Script) {
    script.phase(GroupPhase::ListingDecisions);
    script.phase(GroupPhase::Discussing);
}

fn removed(who: &str) -> Event {
    Event::MemberRemoved(MemberRemoved {
        member_id: member(who),
    })
}

fn restored(who: &str) -> Event {
    Event::MemberRestored(MemberRestored {
        member_id: member(who),
    })
}

fn pause() -> Event {
    Event::Paused(Paused {
        reason: PauseReason::User,
    })
}

/// A room whose three members all passed the current round.
fn everyone_passed() -> Script {
    let mut script = open_room();
    for who in ["m1", "m2", "m3"] {
        pass_bid(&mut script, &format!("pass-{who}"), who);
    }
    script
}

fn start_quiet(script: &mut Script) -> u64 {
    let round_sequence = script.room().floor.round_sequence;
    script.ok(Event::QuietStarted(QuietStarted {
        round_sequence,
        duration_ms: QUIET_MS,
    }))
}

fn frozen(mut script: Script, row: &[u8]) -> Script {
    assert_eq!(
        script.projection.apply(&decoded(row)).unwrap(),
        GroupProjectionStep::Frozen
    );
    script
}

mod fail_closed {
    use super::*;

    #[test]
    fn nothing_is_decided_outside_a_running_discussion() {
        let error = decide_floor(&GroupProjection::new(room_id()), &FloorRuntime::at(at(0)));
        assert_eq!(error, Err(FloorPolicyError::MissingRoom));

        let mut paused = open_room();
        paused.ok(pause());
        let mut proposing = Script::new();
        proposing.phase(GroupPhase::Proposing);
        let mut finalized = planned();
        finalized.phase(GroupPhase::AwaitingFinal);
        finalized.ok(plan_final(1, 'a', false));
        let mut closed = Script::new();
        closed.ok(Event::RoomClosed(RoomClosed {
            closed_from: GroupPhase::Configuring,
        }));
        let table = [
            (
                Script::new(),
                FloorPolicyError::NotDiscussing(GroupPhase::Configuring),
            ),
            (
                proposing,
                FloorPolicyError::NotDiscussing(GroupPhase::Proposing),
            ),
            (paused, FloorPolicyError::Paused(PauseReason::User)),
            (finalized, FloorPolicyError::Terminal(GroupPhase::Finalized)),
            (closed, FloorPolicyError::Terminal(GroupPhase::Closed)),
        ];
        for (script, expected) in table {
            let result = decide_floor(&script.projection, &FloorRuntime::at(at(0)));
            assert_eq!(result, Err(expected));
        }
    }

    #[test]
    fn a_frozen_projection_decides_nothing_even_with_a_candidate_queued() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        let message = says(&mut script, "client-1", &["m2"], false);
        ask(&mut script, "bid-2", "m2");
        for row in [unknown_row(script.next()), future_row(script.next())] {
            let script = frozen(
                Script {
                    projection: script.projection.clone(),
                    rows: Vec::new(),
                },
                &row,
            );
            let projection = &script.projection;
            let incomplete = FloorPolicyError::IncompleteProjection;
            assert_eq!(
                decide_floor(projection, &FloorRuntime::at(at(0))),
                Err(incomplete)
            );
            assert_eq!(
                check_floor_submission(projection, &call("speak-1")),
                Err(FloorSubmissionRejection::Unavailable(incomplete))
            );
            assert_eq!(
                classify_bid_result(projection, &call("bid-2"), FloorBidResult::PassTurn),
                Err(incomplete)
            );
            assert_eq!(pending_user_mentions(projection, message), Err(incomplete));
            assert_eq!(member_mention_targets(projection, message), Err(incomplete));
        }
    }

    #[test]
    fn a_held_token_blocks_every_second_grant() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        queue(&mut script, "bid-2", "m2");
        script.grant("token-1", "m1");
        let holder = script.room().floor.holder.clone().unwrap();
        let mentions = {
            let message = says(&mut script, "client-1", &["m2"], false);
            clear(&mut script, BidsClearReason::UserMessage);
            pending_user_mentions(&script.projection, message).unwrap()
        };
        let runtime = FloorRuntime {
            user_mentions: &mentions,
            ..FloorRuntime::at(at(0))
        };
        assert_eq!(
            decide(&script, &runtime),
            FloorDecision::Held { grant: holder }
        );
        assert_eq!(
            script.refuse(script.grant_event("token-2", "m2")),
            "the floor is already held"
        );
    }
}

mod selection {
    use super::*;

    #[test]
    fn the_plans_worked_example_holds_on_real_rows() {
        let mut script = open_room();
        // Bid order B, C, A: m2 has sequence one, m3 two and m1 three of the example.
        queue(&mut script, "bid-1", "m2");
        queue(&mut script, "bid-2", "m3");
        queue(&mut script, "bid-3", "m1");
        assert_eq!(granted(next(&script)), member("m2"));
        script.speak("speak-1", "token-1", "m2");
        queue(&mut script, "bid-4", "m2");
        assert_eq!(granted(next(&script)), member("m3"));
        script.speak("speak-2", "token-2", "m3");
        queue(&mut script, "bid-5", "m3");
        assert_eq!(granted(next(&script)), member("m1"));
    }

    #[test]
    fn longest_wait_beats_arrival_order() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        script.speak("speak-1", "token-1", "m1");
        queue(&mut script, "bid-2", "m2");
        script.speak("speak-2", "token-2", "m2");
        queue(&mut script, "bid-3", "m3");
        script.speak("speak-3", "token-3", "m3");
        // m3 and m2 arrive first, and m1 has waited longest since it spoke.
        queue(&mut script, "bid-4", "m3");
        queue(&mut script, "bid-5", "m2");
        queue(&mut script, "bid-6", "m1");
        assert_eq!(granted(next(&script)), member("m1"));
    }

    #[test]
    fn importance_and_tag_never_change_the_winner() {
        for (first, second, first_tag, second_tag) in [
            (1, 5, BidTag::Add, BidTag::Object),
            (5, 1, BidTag::Object, BidTag::Add),
            (3, 3, BidTag::Challenge, BidTag::Challenge),
        ] {
            let mut script = room_of(2);
            let bid = script.bid();
            let request = |importance, tag| {
                AcceptedSubmission::FloorRequested(AcceptedFloorRequest {
                    tag,
                    importance,
                    reason: SECRET.into(),
                })
            };
            script.call("bid-1", "m2", bid.clone(), request(first, first_tag));
            script.call("bid-2", "m1", bid, request(second, second_tag));
            assert_eq!(granted(next(&script)), member("m2"));
        }
    }

    #[test]
    fn a_sole_real_candidate_may_follow_itself_past_a_filtered_bid() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        queue(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        script.speak("speak-1", "token-1", "m1");
        pass_bid(&mut script, "bid-4", "m3");
        queue(&mut script, "bid-5", "m1");
        script.ok(offline("m2"));
        // Two rows are queued, one candidate is real: counting rows would leave nobody.
        assert_eq!(script.room().floor.queued.len(), 2);
        assert_eq!(granted(next(&script)), member("m1"));
    }

    #[test]
    fn an_offline_or_removed_member_is_never_chosen() {
        let table: [fn(&str) -> Event; 2] = [offline, removed];
        for leave in table {
            let mut script = open_room();
            queue(&mut script, "bid-1", "m1");
            queue(&mut script, "bid-2", "m2");
            queue(&mut script, "bid-3", "m3");
            script.ok(leave("m1"));
            assert_eq!(granted(next(&script)), member("m2"));
        }
    }

    #[test]
    fn a_filtered_candidate_returns_with_its_bid_when_restored() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        queue(&mut script, "bid-2", "m2");
        queue(&mut script, "bid-3", "m3");
        script.ok(offline("m1"));
        assert_eq!(granted(next(&script)), member("m2"));
        script.ok(restored("m1"));
        assert_eq!(granted(next(&script)), member("m1"));
    }
}

mod mentions {
    use super::*;

    fn mentions_of(script: &Script, sequence: u64) -> Vec<PendingUserMention> {
        pending_user_mentions(&script.projection, sequence).unwrap()
    }

    fn with_mentions<'a>(mentions: &'a [PendingUserMention]) -> FloorRuntime<'a> {
        FloorRuntime {
            user_mentions: mentions,
            ..FloorRuntime::at(at(0))
        }
    }

    #[test]
    fn user_mentions_are_fifo_and_need_no_bid() {
        let mut script = open_room();
        let message = says(&mut script, "client-1", &["m3", "m1", "m3"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        queue(&mut script, "bid-1", "m2");
        let mut pending = mentions_of(&script, message);
        let order = pending
            .iter()
            .map(|mention| mention.member_id().clone())
            .collect::<Vec<_>>();
        assert_eq!(order, ids(&["m3", "m1"]));

        let first = match decide(&script, &with_mentions(&pending)) {
            FloorDecision::Grant(selection) => selection,
            other => panic!("expected a forced grant, got {other:?}"),
        };
        assert_eq!(first.member_id, member("m3"));
        assert_eq!(first.forced_by.as_ref(), Some(&pending[0]));
        pending.remove(0);

        // A forced member may pass, and the next mention is still next.
        speaking(&mut script, "speak-1", "token-1", "m3");
        script.submit("speak-1", pass());
        assert_eq!(
            granted(decide(&script, &with_mentions(&pending))),
            member("m1")
        );
    }

    #[test]
    fn a_user_mention_overrides_the_fairness_order_and_the_window() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        script.speak("speak-1", "token-1", "m1");
        let message = says(&mut script, "client-1", &["m1"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        queue(&mut script, "bid-2", "m2");
        let pending = mentions_of(&script, message);
        // m1 spoke last and m2 never did; m3 is unanswered; no window is open.
        assert_eq!(
            granted(decide(&script, &with_mentions(&pending))),
            member("m1")
        );
    }

    #[test]
    fn offline_targets_are_dropped_and_a_restore_does_not_revive_them() {
        type Leave = fn(&str) -> Event;
        let table: [(&str, Leave); 2] = [("offline", offline), ("removed", removed)];
        for (name, leave) in table {
            let mut script = open_room();
            script.ok(leave("m2"));
            let message = says(&mut script, "client-1", &["m2", "m3"], false);
            clear(&mut script, BidsClearReason::UserMessage);
            let pending = mentions_of(&script, message);
            let outcome = decide_floor(&script.projection, &with_mentions(&pending)).unwrap();
            assert_eq!(granted(outcome.decision), member("m3"), "{name}");
            assert_eq!(outcome.dropped_user_mentions, pending[..1], "{name}");
        }

        let mut script = open_room();
        script.ok(offline("m2"));
        let message = says(&mut script, "client-1", &["m2"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let pending = mentions_of(&script, message);
        let outcome = decide_floor(&script.projection, &with_mentions(&pending)).unwrap();
        assert_eq!(outcome.dropped_user_mentions, pending);
        assert!(matches!(
            outcome.decision,
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m3"])
        ));
        // The coordinator removed the dropped mention, so the restore finds nothing to serve.
        script.ok(restored("m2"));
        assert!(matches!(
            decide(&script, &with_mentions(&[])),
            FloorDecision::OpenBidWindow { .. }
        ));
    }

    #[test]
    fn a_mention_of_an_unknown_member_never_reaches_the_policy() {
        let mut script = open_room();
        assert_eq!(
            script.refuse(Event::UserMessage(UserMessage {
                mentions: ids(&["ghost"]),
                ..user_message("client-1", "text")
            })),
            "a mention names an unknown member"
        );
        let sequence = says(&mut script, "client-2", &[], false);
        assert!(mentions_of(&script, sequence).is_empty());
    }

    #[test]
    fn a_member_mention_cannot_become_a_user_mention() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        let message = script.submit(
            "speak-1",
            AcceptedSubmission::MemberMessage(speech(false, &["m3"])),
        );
        assert!(mentions_of(&script, message).is_empty());
        assert!(mentions_of(&script, message + 100).is_empty());
    }

    #[test]
    fn a_mention_is_checked_against_this_rooms_rows() {
        let mut source = open_room();
        let message = says(&mut source, "client-1", &["m2"], false);
        let pending = mentions_of(&source, message);

        // The same sequence in another history is not that message.
        let mut other = open_room();
        queue(&mut other, "bid-1", "m1");
        let outcome = decide_floor(&other.projection, &with_mentions(&pending)).unwrap();
        assert_eq!(outcome.dropped_user_mentions, pending);
        assert_ne!(
            outcome.decision,
            FloorDecision::Grant(FloorSelection {
                member_id: member("m2"),
                forced_by: pending.first().cloned(),
            })
        );

        // A mention does not outlive the discussion it was made in.
        reenter_discussion(&mut source);
        let outcome = decide_floor(&source.projection, &with_mentions(&pending)).unwrap();
        assert_eq!(outcome.dropped_user_mentions, pending);
    }

    #[test]
    fn member_mentions_ask_online_targets_and_grant_no_priority() {
        let mut script = room_of(5);
        queue(&mut script, "bid-1", "m3");
        script.speak("speak-1", "token-1", "m3");
        script.ok(offline("m5"));
        queue(&mut script, "bid-2", "m2");
        queue(&mut script, "bid-3", "m1");
        speaking(&mut script, "speak-2", "token-2", "m1");
        let message = script.submit(
            "speak-2",
            AcceptedSubmission::MemberMessage(speech(false, &["m3", "m5", "m2", "m1", "m3"])),
        );
        // Not offline m5, not queued m2 and not the author: only m3 owes a new decision.
        let targets = member_mention_targets(&script.projection, message).unwrap();
        assert_eq!(targets, ids(&["m3"]));
        assert!(
            member_mention_targets(&script.projection, message - 1)
                .unwrap()
                .is_empty()
        );

        // m3 answers at once and is mentioned, and m2 still wins by waiting longer.
        queue(&mut script, "bid-4", "m3");
        pass_bid(&mut script, "bid-5", "m4");
        queue(&mut script, "bid-6", "m1");
        assert_eq!(granted(next(&script)), member("m2"));
    }

    #[test]
    fn a_member_mention_reaches_a_target_that_passed_the_round_before() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        speaking(&mut script, "speak-1", "token-1", "m1");
        let message = script.submit(
            "speak-1",
            AcceptedSubmission::MemberMessage(speech(false, &["m3"])),
        );
        assert_eq!(
            member_mention_targets(&script.projection, message).unwrap(),
            ids(&["m3"])
        );
        // The mention reopens m3's bid. m2 can wait while m3 has the chance to answer.
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. }
                if request == ids(&["m1", "m3"])
        ));
    }

    #[test]
    fn mentions_are_served_in_row_order_whatever_order_the_caller_holds() {
        let mut script = open_room();
        let first = says(&mut script, "client-1", &["m3", "m1"], false);
        let second = says(&mut script, "client-2", &["m2"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let mut pending = mentions_of(&script, first);
        pending.extend(mentions_of(&script, second));
        let expected = pending.clone();
        pending.reverse();
        for mention in expected {
            let decision = decide(&script, &with_mentions(&pending));
            assert_eq!(
                decision,
                FloorDecision::Grant(FloorSelection {
                    member_id: mention.member_id().clone(),
                    forced_by: Some(mention.clone()),
                })
            );
            pending.retain(|item| *item != mention);
        }
    }

    #[test]
    fn a_proposal_consumes_nothing() {
        let mut script = open_room();
        let message = says(&mut script, "client-1", &["m2"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let pending = mentions_of(&script, message);
        // With no confirmed grant, the same mention answers the same way every time.
        for _ in 0..2 {
            let outcome = decide_floor(&script.projection, &with_mentions(&pending)).unwrap();
            assert!(outcome.dropped_user_mentions.is_empty());
            assert_eq!(granted(outcome.decision), member("m2"));
        }
    }

    #[test]
    fn a_forced_pass_is_a_pass_and_leaves_the_others_undecided() {
        let mut script = open_room();
        let message = says(&mut script, "client-1", &["m1"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let pending = mentions_of(&script, message);
        assert_eq!(
            granted(decide(&script, &with_mentions(&pending))),
            member("m1")
        );
        speaking(&mut script, "speak-1", "token-1", "m1");
        script.submit("speak-1", pass());
        assert!(script.room().floor.passed.contains(&member("m1")));
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m2", "m3"])
        ));
    }
}

mod late_results {
    use super::*;

    fn disposition(script: &Script, id: &str, result: FloorBidResult) -> FloorBidDisposition {
        classify_bid_result(&script.projection, &call(id), result).unwrap()
    }

    #[test]
    fn a_late_bid_of_an_older_member_round_stays_eligible() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        let old_round = script.room().floor.round_sequence;
        ask(&mut script, "bid-late", "m3");
        pass_bid(&mut script, "bid-2", "m2");
        script.speak("speak-1", "token-1", "m1");
        assert!(script.room().floor.round_sequence > old_round);
        assert_eq!(
            disposition(&script, "bid-late", FloorBidResult::RequestFloor),
            FloorBidDisposition::Queue
        );
        script.submit("bid-late", bid_request());
        let bid = script.room().floor.queued[0].clone();
        assert_eq!(bid.round_sequence, old_round);
        pass_bid(&mut script, "bid-3", "m1");
        pass_bid(&mut script, "bid-4", "m2");
        assert_eq!(granted(next(&script)), member("m3"));
    }

    #[test]
    fn a_late_pass_is_not_a_pass_of_the_current_round() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        ask(&mut script, "bid-late", "m3");
        pass_bid(&mut script, "bid-2", "m2");
        script.speak("speak-1", "token-1", "m1");
        assert_eq!(
            disposition(&script, "bid-late", FloorBidResult::PassTurn),
            FloorBidDisposition::LatePass
        );
        script.submit("bid-late", pass());
        assert!(script.room().floor.passed.is_empty());
        // The stale result leaves m3 due for a fresh bid. Only m2's in-round pass can defer.
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m3"])
        ));
    }

    #[test]
    fn a_pass_of_the_current_round_is_recognised_by_its_call() {
        let mut script = open_room();
        ask(&mut script, "bid-1", "m1");
        assert_eq!(
            disposition(&script, "bid-1", FloorBidResult::PassTurn),
            FloorBidDisposition::CurrentPass
        );
    }

    #[test]
    fn a_live_older_round_call_is_pending_and_not_asked_again() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        ask(&mut script, "bid-late", "m3");
        pass_bid(&mut script, "bid-2", "m2");
        script.speak("speak-1", "token-1", "m1");
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, pending, .. }
                if request == ids(&["m1"]) && pending == ids(&["m3"])
        ));
    }

    #[test]
    fn a_second_request_from_a_queued_member_is_void() {
        let mut script = open_room();
        ask(&mut script, "bid-1", "m1");
        queue(&mut script, "bid-2", "m1");
        assert_eq!(
            disposition(&script, "bid-1", FloorBidResult::RequestFloor),
            FloorBidDisposition::Void(FloorBidVoid::AlreadyQueued)
        );
        assert_eq!(
            script.refuse_submission("bid-1", bid_request()),
            "the member already holds a queued bid"
        );
    }

    #[test]
    fn results_of_absent_or_foreign_members_and_calls_are_refused() {
        let mut script = open_room();
        ask(&mut script, "bid-1", "m2");
        script.ok(offline("m2"));
        assert_eq!(
            disposition(&script, "bid-1", FloorBidResult::RequestFloor),
            FloorBidDisposition::Void(FloorBidVoid::MemberNotOnline)
        );
        queue(&mut script, "bid-2", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        for id in ["nothing", "bid-2", "speak-1"] {
            assert_eq!(
                classify_bid_result(&script.projection, &call(id), FloorBidResult::PassTurn),
                Err(FloorPolicyError::NotALiveBidCall),
                "{id}"
            );
        }
    }
}

/// `UserMessage`, `CharterRevised` and `PhaseChanged` each come before their `BidsCleared` row.
mod invalidation_gap {
    use super::*;

    #[test]
    fn a_queued_bid_cannot_win_between_the_user_message_and_the_clear() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        says(&mut script, "client-1", &[], false);
        // The generation did not move, so nothing but the round says this bid is stale.
        assert_eq!(script.room().floor.queued[0].bid_generation, 2);
        assert_eq!(script.bid_generation(), 2);
        assert_eq!(
            next(&script),
            FloorDecision::ClearBids {
                next_generation: 3,
                reason: BidsClearReason::UserMessage,
            }
        );
    }

    #[test]
    fn a_settlement_after_the_user_message_is_no_proof_of_freshness() {
        let mut script = open_room();
        ask(&mut script, "bid-old", "m2");
        let user = says(&mut script, "client-1", &[], false);
        assert_eq!(
            classify_bid_result(
                &script.projection,
                &call("bid-old"),
                FloorBidResult::RequestFloor
            ),
            Ok(FloorBidDisposition::Void(FloorBidVoid::Invalidated(
                BidsClearReason::UserMessage
            )))
        );
        // Even a coordinator that wrote it anyway gets no grant: the fold takes this row.
        script.submit("bid-old", bid_request());
        let bid = &script.room().floor.queued[0];
        assert!(bid.bid_sequence > user && bid.round_sequence < user);
        assert_eq!(
            next(&script),
            FloorDecision::ClearBids {
                next_generation: 3,
                reason: BidsClearReason::UserMessage,
            }
        );
    }

    #[test]
    fn a_live_old_call_alone_asks_for_the_clear() {
        let mut script = open_room();
        ask(&mut script, "bid-old", "m2");
        says(&mut script, "client-1", &[], false);
        assert!(matches!(
            next(&script),
            FloorDecision::ClearBids {
                next_generation: 3,
                ..
            }
        ));
        clear(&mut script, BidsClearReason::UserMessage);
        // Its generation is over. It neither blocks the room nor counts as pending.
        assert_eq!(
            classify_bid_result(
                &script.projection,
                &call("bid-old"),
                FloorBidResult::RequestFloor
            ),
            Ok(FloorBidDisposition::Void(FloorBidVoid::ClearedGeneration))
        );
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, pending, .. }
                if request == ids(&["m1", "m2", "m3"]) && pending.is_empty()
        ));
    }

    #[test]
    fn nothing_is_scheduled_until_the_boundary_is_cleared() {
        let mut script = open_room();
        says(&mut script, "client-1", &[], false);
        queue(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        // Even answers to the new round wait: the clear about to be written would void them.
        assert!(matches!(next(&script), FloorDecision::ClearBids { .. }));
        clear(&mut script, BidsClearReason::UserMessage);
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m2", "m3"])
        ));
    }

    #[test]
    fn the_entry_into_discussion_needs_its_own_clear() {
        let mut script = discussing();
        let at = script.last();
        assert_eq!(
            next(&script),
            FloorDecision::ClearBids {
                next_generation: 2,
                reason: BidsClearReason::PhaseChanged,
            }
        );
        clear(&mut script, BidsClearReason::PhaseChanged);
        let fact = script.projection.bid_generation().unwrap();
        assert!(fact.sequence > at);
        assert!(matches!(next(&script), FloorDecision::OpenBidWindow { .. }));
    }

    /// Nothing is queued and no call is live: only the durable fact can see this boundary.
    #[test]
    fn an_empty_queue_proves_no_reset() {
        type Boundary = fn(&mut Script);
        let table: [(&str, Boundary, BidsClearReason); 3] = [
            (
                "user",
                |script| {
                    says(script, "client-1", &[], false);
                },
                BidsClearReason::UserMessage,
            ),
            ("charter", revise_charter, BidsClearReason::CharterRevised),
            ("phase", reenter_discussion, BidsClearReason::PhaseChanged),
        ];
        for (name, boundary, reason) in table {
            let mut script = open_room();
            boundary(&mut script);
            let floor = &script.room().floor;
            assert!(
                floor.queued.is_empty() && floor.awaiting.is_empty(),
                "{name}"
            );
            assert_eq!(script.projection.unresolved_calls().count(), 0, "{name}");
            assert_eq!(
                next(&script),
                FloorDecision::ClearBids {
                    next_generation: 3,
                    reason,
                },
                "{name}"
            );
        }
    }

    #[test]
    fn passes_under_the_old_charter_cannot_prove_quiet() {
        let mut script = room_of(2);
        pass_bid(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));

        revise_charter(&mut script);
        assert_eq!(script.room().floor.passed.len(), 2);
        assert_eq!(
            next(&script),
            FloorDecision::ClearBids {
                next_generation: 3,
                reason: BidsClearReason::CharterRevised,
            }
        );
        clear(&mut script, BidsClearReason::CharterRevised);
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m2"])
        ));
        pass_bid(&mut script, "bid-3", "m1");
        pass_bid(&mut script, "bid-4", "m2");
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));
    }

    #[test]
    fn one_clear_answers_every_boundary_before_it_and_clearing_never_loops() {
        let mut script = open_room();
        says(&mut script, "client-1", &[], false);
        revise_charter(&mut script);
        says(&mut script, "client-2", &[], false);
        assert!(matches!(
            next(&script),
            FloorDecision::ClearBids {
                reason: BidsClearReason::UserMessage,
                ..
            }
        ));
        clear(&mut script, BidsClearReason::UserMessage);
        for _ in 0..3 {
            assert!(!matches!(next(&script), FloorDecision::ClearBids { .. }));
        }
        for who in ["m1", "m2", "m3"] {
            pass_bid(&mut script, &format!("bid-{who}"), who);
            assert!(!matches!(next(&script), FloorDecision::ClearBids { .. }));
        }
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));
    }

    #[test]
    fn a_window_does_not_outlive_the_generation_it_opened_in() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        says(&mut script, "client-1", &[], false);
        let old = window(&script, at(0), &["m2", "m3"]);
        clear(&mut script, BidsClearReason::UserMessage);
        let runtime = FloorRuntime {
            bid_window: Some(&old),
            ..FloorRuntime::at(at(WINDOW_MS * 2))
        };
        assert!(matches!(
            decide(&script, &runtime),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m2", "m3"])
        ));
    }

    #[test]
    fn a_phase_or_charter_change_voids_bids_before_its_clear() {
        type Change = fn(&mut Script);
        let table: [(Change, BidsClearReason); 2] = [
            (reenter_discussion, BidsClearReason::PhaseChanged),
            (revise_charter, BidsClearReason::CharterRevised),
        ];
        for (change, reason) in table {
            let mut script = open_room();
            queue(&mut script, "bid-1", "m1");
            change(&mut script);
            assert_eq!(
                next(&script),
                FloorDecision::ClearBids {
                    next_generation: 3,
                    reason,
                }
            );
        }
    }

    #[test]
    fn a_user_message_charter_or_phase_change_discards_previous_passes() {
        type Change = fn(&mut Script);
        let changes: [(Change, BidsClearReason); 3] = [
            (
                |script| {
                    says(script, "new-topic", &[], false);
                },
                BidsClearReason::UserMessage,
            ),
            (revise_charter, BidsClearReason::CharterRevised),
            (reenter_discussion, BidsClearReason::PhaseChanged),
        ];
        for (change, reason) in changes {
            let mut script = open_room();
            queue(&mut script, "first", "m1");
            pass_bid(&mut script, "pass-m2", "m2");
            queue(&mut script, "queued", "m3");
            script.speak("speech-1", "token-1", "m1");
            assert!(matches!(
                next(&script),
                FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1"])
            ));

            change(&mut script);
            clear(&mut script, reason);
            assert!(matches!(
                next(&script),
                FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m2", "m3"])
            ));
        }
    }

    #[test]
    fn the_latest_fact_names_the_clear() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        says(&mut script, "client-1", &[], false);
        revise_charter(&mut script);
        assert!(matches!(
            next(&script),
            FloorDecision::ClearBids {
                reason: BidsClearReason::CharterRevised,
                ..
            }
        ));
    }

    #[test]
    fn a_bid_after_the_charters_clear_can_win() {
        let mut script = open_room();
        revise_charter(&mut script);
        clear(&mut script, BidsClearReason::CharterRevised);
        queue(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        assert_eq!(granted(next(&script)), member("m1"));
    }
}

mod held_token {
    use super::*;
    use FloorSubmissionRejection as Rejection;

    fn check(script: &Script, id: &str) -> Result<FloorGrant, Rejection> {
        check_floor_submission(&script.projection, &call(id))
    }

    fn holding() -> Script {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        script
    }

    #[test]
    fn a_user_message_without_interrupt_preserves_the_token() {
        let mut script = holding();
        let grant = script.room().floor.holder.clone().unwrap();
        says(&mut script, "client-1", &[], false);
        assert!(matches!(next(&script), FloorDecision::ClearBids { .. }));
        assert_eq!(check(&script, "speak-1").unwrap(), grant);
        clear(&mut script, BidsClearReason::UserMessage);
        assert_eq!(script.bid_generation(), 3);
        assert_eq!(
            next(&script),
            FloorDecision::Held {
                grant: grant.clone()
            }
        );
        // The old call may still speak, on the context it had.
        assert_eq!(check(&script, "speak-1").unwrap(), grant);
        script.submit("speak-1", message());
        assert_eq!(script.member_state("m1").speak_count, 1);
    }

    #[test]
    fn the_clear_is_still_proposed_while_the_token_survives() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        queue(&mut script, "bid-2", "m2");
        speaking(&mut script, "speak-1", "token-1", "m1");
        says(&mut script, "client-1", &[], false);
        assert!(matches!(next(&script), FloorDecision::ClearBids { .. }));
        clear(&mut script, BidsClearReason::UserMessage);
        assert!(matches!(next(&script), FloorDecision::Held { .. }));
        assert!(check(&script, "speak-1").is_ok());
    }

    #[test]
    fn each_explicit_end_stops_the_token_before_its_row_exists() {
        type Change = fn(&mut Script);
        let table: [(&str, Change, FloorRevokeReason); 5] = [
            (
                "interrupt",
                |script| {
                    says(script, "client-1", &[], true);
                },
                FloorRevokeReason::UserInterrupted,
            ),
            (
                "offline",
                |script| {
                    script.ok(offline("m1"));
                },
                FloorRevokeReason::MemberOffline,
            ),
            (
                "removal",
                |script| {
                    script.ok(removed("m1"));
                },
                FloorRevokeReason::MemberRemoved,
            ),
            ("charter", revise_charter, FloorRevokeReason::PhaseChanged),
            ("phase", reenter_discussion, FloorRevokeReason::PhaseChanged),
        ];
        for (name, change, reason) in table {
            let mut script = holding();
            let grant = script.room().floor.holder.clone().unwrap();
            change(&mut script);
            assert_eq!(
                next(&script),
                FloorDecision::RevokeHolder {
                    grant: grant.clone(),
                    reason,
                },
                "{name}"
            );
            assert_eq!(
                check(&script, "speak-1").unwrap_err(),
                Rejection::TokenEnded(reason),
                "{name}"
            );
        }
    }

    #[test]
    fn a_pause_stops_the_token_though_the_fold_would_accept_it() {
        let mut script = holding();
        script.ok(pause());
        assert_eq!(
            check(&script, "speak-1").unwrap_err(),
            Rejection::Unavailable(FloorPolicyError::Paused(PauseReason::User))
        );
        // The fold has no opinion on pauses, which is why this check has to exist.
        script.submit("speak-1", message());
    }

    #[test]
    fn an_interrupt_older_than_the_grant_does_not_touch_it() {
        let mut script = open_room();
        says(&mut script, "client-1", &[], true);
        clear(&mut script, BidsClearReason::UserMessage);
        queue(&mut script, "bid-1", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        assert!(matches!(next(&script), FloorDecision::Held { .. }));
        assert!(check(&script, "speak-1").is_ok());
    }

    #[test]
    fn a_charter_revised_after_the_grant_ends_a_call_started_under_it_too() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        script.grant("token-1", "m1");
        revise_charter(&mut script);
        script.start("speak-1", "m1", speak_purpose("token-1"));
        assert_eq!(
            check(&script, "speak-1").unwrap_err(),
            Rejection::TokenEnded(FloorRevokeReason::PhaseChanged)
        );
    }

    #[test]
    fn a_revoked_token_never_becomes_a_message() {
        let mut script = holding();
        script.ok(revoke("token-1", "m1"));
        assert_eq!(
            check(&script, "speak-1").unwrap_err(),
            Rejection::TokenRevoked(FloorRevokeReason::Timeout)
        );
        assert_eq!(
            script.refuse_submission("speak-1", message()),
            "the call's floor token is no longer held"
        );
        // A later grant to the same member does not revive the older token.
        script.grant("token-2", "m1");
        assert_eq!(
            check(&script, "speak-1").unwrap_err(),
            Rejection::TokenRevoked(FloorRevokeReason::Timeout)
        );
        assert_eq!(
            script.refuse_submission("speak-1", message()),
            "the call's floor token is no longer held"
        );
        assert_no_message_survives_replay(&script);
    }

    #[test]
    fn a_spent_token_cannot_speak_twice() {
        let mut script = holding();
        script.submit("speak-1", pass());
        script.grant("token-2", "m2");
        assert_eq!(
            script.refuse(Event::CallStarted(script.started(
                "speak-2",
                "m1",
                speak_purpose("token-1")
            ))),
            "a speak call must use the member's held token"
        );
        assert_eq!(check(&script, "speak-1"), Err(Rejection::AlreadySettled));
        assert_no_message_survives_replay(&script);
    }

    #[test]
    fn a_second_live_call_on_a_spent_token_is_refused() {
        let mut script = holding();
        script.start("speak-2", "m1", speak_purpose("token-1"));
        script.submit("speak-1", message());
        assert_eq!(check(&script, "speak-2"), Err(Rejection::TokenSpent));
        assert_eq!(
            script.refuse_submission("speak-2", message()),
            "the call's floor token is no longer held"
        );
    }

    #[test]
    fn a_foreign_token_is_refused_by_policy_and_fold() {
        let script = holding();
        assert_eq!(
            script.refuse(Event::CallStarted(script.started(
                "speak-2",
                "m2",
                speak_purpose("token-1")
            ))),
            "a speak call must use the member's held token"
        );
        assert_eq!(check(&script, "nothing"), Err(Rejection::UnknownCall));
    }

    #[test]
    fn a_call_of_another_purpose_is_not_a_submission() {
        let mut script = open_room();
        ask(&mut script, "bid-1", "m1");
        assert_eq!(check(&script, "bid-1"), Err(Rejection::NotSpeakCall));
    }

    #[test]
    fn a_token_from_before_a_restart_is_ended_by_its_revocation_row() {
        let mut script = holding();
        script.ok(pause());
        script.ok(Event::FloorRevoked(FloorRevoked {
            token: token("token-1"),
            member_id: member("m1"),
            reason: FloorRevokeReason::HostRestarted,
        }));
        script.ok(Event::Resumed(Resumed {
            reason: PauseReason::User,
        }));
        assert_eq!(
            check(&script, "speak-1"),
            Err(Rejection::TokenRevoked(FloorRevokeReason::HostRestarted))
        );
    }

    /// The rows that were actually written replay to the same room, with no message in it.
    fn assert_no_message_survives_replay(script: &Script) {
        let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
        assert!(replayed == script.projection);
        assert_eq!(replayed.messages().count(), 0);
        assert_eq!(replayed.room().unwrap().usage.discussion_messages, 0);
    }

    /// Replayed from the first row, with no runtime input at all: the rows alone say that the
    /// old call's pass does not answer the round it never saw.
    #[test]
    fn a_pass_that_never_saw_the_round_cannot_make_it_quiet() {
        let mut script = holding();
        says(&mut script, "client-1", &[], false);
        clear(&mut script, BidsClearReason::UserMessage);
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        assert!(check(&script, "speak-1").is_ok());
        script.submit("speak-1", pass());

        let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
        assert!(replayed == script.projection);
        let room = replayed.room().unwrap();
        assert!(room.floor.holder.is_none());
        assert!(!room.floor.passed.contains(&member("m1")));
        let outcome = decide_floor(&replayed, &FloorRuntime::at(at(0))).unwrap();
        assert!(matches!(
            outcome.decision,
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1"])
        ));

        // Its real answer to this round does complete it.
        pass_bid(&mut script, "bid-4", "m1");
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));
    }

    #[test]
    fn a_held_call_started_after_the_round_began_can_answer_it() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        script.grant("token-1", "m1");
        says(&mut script, "client-1", &[], false);
        clear(&mut script, BidsClearReason::UserMessage);
        script.start("speak-1", "m1", speak_purpose("token-1"));
        script.submit("speak-1", pass());
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));
    }
}

/// Plan sections 7.2 and 14: a room below two online members pauses, whatever else is true.
mod minimum_roster {
    use super::*;
    use FloorSubmissionRejection as Rejection;

    fn pause_required(reason: PauseReason) -> FloorDecision {
        FloorDecision::PauseRequired { reason }
    }

    /// Two members that passed the round, with the countdown started and past its deadline
    /// after `leave` members go offline.
    fn expired_countdown(leave: &[&str]) -> (Script, QuietTimer) {
        let mut script = room_of(2);
        pass_bid(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        assert!(matches!(next(&script), FloorDecision::StartQuiet { .. }));
        let started_at_sequence = start_quiet(&mut script);
        for who in leave {
            script.ok(offline(who));
        }
        let timer = QuietTimer {
            started_at_sequence,
            started_at: at(0),
        };
        (script, timer)
    }

    #[test]
    fn a_countdown_never_elapses_below_the_roster() {
        let table: [(&[&str], PauseReason); 2] = [
            (&["m1", "m2"], PauseReason::AllOffline),
            (&["m2"], PauseReason::TooFewMembers),
        ];
        for (leave, reason) in table {
            let (script, timer) = expired_countdown(leave);
            let runtime = FloorRuntime {
                quiet_timer: Some(timer),
                ..FloorRuntime::at(at(QUIET_MS * 10))
            };
            assert_eq!(decide(&script, &runtime), pause_required(reason));
        }
    }

    #[test]
    fn a_full_roster_still_elapses_on_the_same_history() {
        let (script, timer) = expired_countdown(&[]);
        let runtime = FloorRuntime {
            quiet_timer: Some(timer),
            ..FloorRuntime::at(at(QUIET_MS * 10))
        };
        assert!(matches!(
            decide(&script, &runtime),
            FloorDecision::QuietElapsed { .. }
        ));
    }

    #[test]
    fn quiet_does_not_start_below_the_roster() {
        let mut script = open_room();
        pass_bid(&mut script, "bid-1", "m1");
        script.ok(offline("m2"));
        script.ok(removed("m3"));
        assert_eq!(next(&script), pause_required(PauseReason::TooFewMembers));
    }

    #[test]
    fn a_lone_bidder_is_not_granted() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        script.ok(offline("m2"));
        script.ok(offline("m3"));
        assert_eq!(next(&script), pause_required(PauseReason::TooFewMembers));
    }

    #[test]
    fn a_user_mention_does_not_force_a_grant_below_the_roster() {
        let mut script = open_room();
        let message = says(&mut script, "client-1", &["m1"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let pending = pending_user_mentions(&script.projection, message).unwrap();
        script.ok(offline("m2"));
        script.ok(offline("m3"));
        let runtime = FloorRuntime {
            user_mentions: &pending,
            ..FloorRuntime::at(at(0))
        };
        let outcome = decide_floor(&script.projection, &runtime).unwrap();
        assert_eq!(outcome.decision, pause_required(PauseReason::TooFewMembers));
        // The request stays pending: it is the room that cannot act, not the mention.
        assert!(outcome.dropped_user_mentions.is_empty());
    }

    #[test]
    fn a_held_token_cannot_submit_below_the_roster() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        speaking(&mut script, "speak-1", "token-1", "m1");
        script.ok(offline("m2"));
        assert!(check_floor_submission(&script.projection, &call("speak-1")).is_ok());
        script.ok(offline("m3"));
        assert_eq!(next(&script), pause_required(PauseReason::TooFewMembers));
        assert_eq!(
            check_floor_submission(&script.projection, &call("speak-1")),
            Err(Rejection::BelowMinimumRoster(PauseReason::TooFewMembers))
        );
    }

    #[test]
    fn nobody_online_needs_its_own_pause() {
        let mut script = room_of(2);
        script.ok(offline("m1"));
        script.ok(offline("m2"));
        assert_eq!(next(&script), pause_required(PauseReason::AllOffline));
    }

    #[test]
    fn a_sole_candidate_with_another_member_online_is_an_ordinary_grant() {
        let mut script = room_of(2);
        queue(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        assert_eq!(granted(next(&script)), member("m1"));
    }
}

mod bid_window {
    use super::*;

    /// m1 queued, m2 with a live call, m3 passed.
    fn mixed_round() -> Script {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        ask(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        script
    }

    fn with_window<'a>(window: &'a BidWindow, now: FloorInstant) -> FloorRuntime<'a> {
        FloorRuntime {
            bid_window: Some(window),
            ..FloorRuntime::at(now)
        }
    }

    #[test]
    fn a_new_round_opens_a_window_for_every_undecided_member() {
        let script = open_room();
        assert_eq!(
            next(&script),
            FloorDecision::OpenBidWindow {
                round_sequence: script.room().floor.round_sequence,
                bid_generation: 2,
                request: ids(&["m1", "m2", "m3"]),
                pending: Vec::new(),
            }
        );
    }

    #[test]
    fn a_pass_can_defer_one_request_while_the_queue_advances() {
        let mut script = open_room();
        queue(&mut script, "first", "m1");
        pass_bid(&mut script, "pass-m2", "m2");
        queue(&mut script, "queued", "m3");
        script.speak("speech-1", "token-1", "m1");

        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1"])
        ));
        assert!(script.room().floor.passed.is_empty());
        assert!(
            script
                .projection
                .member_passed_previous_round(&member("m2"))
        );

        pass_bid(&mut script, "pass-m1", "m1");
        assert_eq!(granted(next(&script)), member("m3"));
        script.speak("speech-2", "token-2", "m3");
        assert!(
            !script
                .projection
                .member_passed_previous_round(&member("m2"))
        );
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m2", "m3"])
        ));
    }

    #[test]
    fn a_deferred_member_is_asked_in_the_same_round_when_other_bids_are_exhausted() {
        let mut script = open_room();
        queue(&mut script, "bid-m1", "m1");
        pass_bid(&mut script, "pass-m2", "m2");
        ask(&mut script, "previous-timeout", "m3");
        script.end("previous-timeout", GroupCallOutcome::Timeout);
        script.speak("speech-1", "token-1", "m1");

        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m3"])
        ));
        pass_bid(&mut script, "pass-m1", "m1");
        ask(&mut script, "current-timeout", "m3");
        script.end("current-timeout", GroupCallOutcome::Timeout);
        let first_window = window(&script, at(0), &["m1", "m3"]);
        assert!(matches!(
            decide(&script, &with_window(&first_window, at(1))),
            FloorDecision::RequestBids { members, .. } if members == ids(&["m2"])
        ));
        assert!(matches!(
            decide(&script, &with_window(&first_window, at(WINDOW_MS))),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m2"])
        ));

        ask(&mut script, "fallback", "m2");
        script.end("fallback", GroupCallOutcome::Timeout);
        let asked = window(&script, at(0), &["m1", "m2", "m3"]);
        assert_eq!(
            decide(&script, &with_window(&asked, at(WINDOW_MS))),
            FloorDecision::Stalled {
                pending: Vec::new(),
                unanswered: ids(&["m2", "m3"])
            }
        );
    }

    #[test]
    fn a_mention_or_open_question_can_change_who_is_asked() {
        for (question, expected) in [
            (false, ids(&["m1", "m2"])),
            (true, ids(&["m1", "m2", "m3"])),
        ] {
            let mut script = room_of(4);
            queue(&mut script, "first", "m1");
            pass_bid(&mut script, "pass-m2", "m2");
            pass_bid(&mut script, "pass-m3", "m3");
            queue(&mut script, "queued", "m4");
            speaking(&mut script, "speech-1", "token-1", "m1");
            script.submit(
                "speech-1",
                AcceptedSubmission::MemberMessage(speech(question, &["m2"])),
            );

            assert!(matches!(
                next(&script),
                FloorDecision::OpenBidWindow { request, .. } if request == expected
            ));
        }
    }

    #[test]
    fn queued_selection_waits_for_expiry_and_no_longer() {
        let script = mixed_round();
        let window = window(&script, at(1_000), &["m2"]);
        let deadline = at(1_000 + WINDOW_MS);
        for (now, expected) in [
            (
                1_000,
                FloorDecision::AwaitBids {
                    deadline,
                    pending: ids(&["m2"]),
                },
            ),
            (
                1_000 + WINDOW_MS - 1,
                FloorDecision::AwaitBids {
                    deadline,
                    pending: ids(&["m2"]),
                },
            ),
            (
                1_000 + WINDOW_MS,
                FloorDecision::Grant(FloorSelection {
                    member_id: member("m1"),
                    forced_by: None,
                }),
            ),
            (
                u64::MAX,
                FloorDecision::Grant(FloorSelection {
                    member_id: member("m1"),
                    forced_by: None,
                }),
            ),
        ] {
            assert_eq!(
                decide(&script, &with_window(&window, at(now))),
                expected,
                "now={now}"
            );
        }
        // The grant at expiry inferred nothing about the member still working.
        let floor = &script.room().floor;
        assert!(!floor.passed.contains(&member("m2")));
        assert!(floor.awaiting.contains(&member("m2")));
    }

    #[test]
    fn an_empty_awaiting_set_ends_the_wait_early() {
        let mut script = mixed_round();
        let window = window(&script, at(1_000), &["m2"]);
        script.submit("bid-2", pass());
        assert_eq!(
            granted(decide(&script, &with_window(&window, at(1_001)))),
            member("m1")
        );
    }

    #[test]
    fn a_window_with_no_result_stalls_and_is_not_quiet() {
        let mut script = open_room();
        pass_bid(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        ask(&mut script, "bid-3", "m3");
        let window = window(&script, at(0), &["m3"]);
        assert_eq!(
            decide(&script, &with_window(&window, at(WINDOW_MS))),
            FloorDecision::Stalled {
                pending: ids(&["m3"]),
                unanswered: Vec::new(),
            }
        );
        assert!(!script.room().floor.passed.contains(&member("m3")));
    }

    #[test]
    fn a_member_that_never_answered_is_unanswered_and_never_asked_twice() {
        for outcome in [
            GroupCallOutcome::Timeout,
            GroupCallOutcome::NoSubmission,
            GroupCallOutcome::ProviderError,
            GroupCallOutcome::RateLimited,
            GroupCallOutcome::Cancelled,
        ] {
            let mut script = open_room();
            pass_bid(&mut script, "bid-1", "m1");
            pass_bid(&mut script, "bid-2", "m2");
            ask(&mut script, "bid-3", "m3");
            let window = window(&script, at(0), &["m3"]);
            script.end("bid-3", outcome);
            let stalled = FloorDecision::Stalled {
                pending: Vec::new(),
                unanswered: ids(&["m3"]),
            };
            // No retry and no quiet before expiry, at expiry and long after it.
            for now in [1, WINDOW_MS, WINDOW_MS * 100] {
                assert_eq!(
                    decide(&script, &with_window(&window, at(now))),
                    stalled,
                    "{outcome:?} at {now}"
                );
            }
        }
    }

    #[test]
    fn a_failed_call_is_not_a_pass_when_a_queue_moves_past_it() {
        let mut script = mixed_round();
        let window = window(&script, at(0), &["m2"]);
        script.end("bid-2", GroupCallOutcome::Timeout);
        assert_eq!(
            granted(decide(&script, &with_window(&window, at(1)))),
            member("m1")
        );
        assert!(!script.room().floor.passed.contains(&member("m2")));
    }

    #[test]
    fn an_unasked_member_is_asked_once_and_an_expired_window_renews_for_it() {
        let mut script = open_room();
        pass_bid(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        let round_sequence = script.room().floor.round_sequence;
        let mut renewed = window(&script, at(0), &[]);
        assert_eq!(
            decide(&script, &with_window(&renewed, at(1))),
            FloorDecision::RequestBids {
                round_sequence,
                bid_generation: 2,
                members: ids(&["m3"]),
            }
        );
        // Nobody asked it, so nothing about it has stalled yet.
        assert_eq!(
            decide(&script, &with_window(&renewed, at(WINDOW_MS))),
            FloorDecision::OpenBidWindow {
                round_sequence,
                bid_generation: 2,
                request: ids(&["m3"]),
                pending: Vec::new(),
            }
        );
        renewed.opened_at = at(WINDOW_MS);
        renewed.requested.insert(member("m3"));
        ask(&mut script, "bid-3", "m3");
        script.end("bid-3", GroupCallOutcome::Timeout);
        // One ask per window record, so a failed answer stalls and no request repeats.
        assert_eq!(
            decide(&script, &with_window(&renewed, at(WINDOW_MS * 3))),
            FloorDecision::Stalled {
                pending: Vec::new(),
                unanswered: ids(&["m3"]),
            }
        );
    }

    #[test]
    fn a_grant_at_expiry_does_not_wait_for_an_unasked_member() {
        let mut script = open_room();
        queue(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        let window = window(&script, at(0), &[]);
        assert_eq!(
            granted(decide(&script, &with_window(&window, at(WINDOW_MS)))),
            member("m1")
        );
    }

    #[test]
    fn untrustworthy_timing_never_advances_a_queue() {
        let script = mixed_round();
        let invalid = FloorDecision::TimingInvalid {
            timer: FloorTimer::BidWindow,
        };
        let opens = |decision: &FloorDecision| {
            matches!(
                decision,
                FloorDecision::OpenBidWindow { request, pending, .. }
                    if request.is_empty() && *pending == ids(&["m2"])
            )
        };
        // Each of these would pass as expired if the clock were trusted blindly.
        let table = [
            ("backwards", at(5_000), at(4_999)),
            ("restarted", at(0), FloorInstant::new(2, WINDOW_MS * 10)),
            ("deadline overflow", at(u64::MAX - 1), at(u64::MAX)),
        ];
        for (name, opened_at, now) in table {
            let window = window(&script, opened_at, &["m2"]);
            assert_eq!(
                decide(&script, &with_window(&window, now)),
                invalid,
                "{name}"
            );
        }
        let mut other_round = window(&script, at(0), &["m2"]);
        other_round.round_sequence += 1;
        let mut other_generation = window(&script, at(0), &["m2"]);
        other_generation.bid_generation += 1;
        for stale in [other_round, other_generation] {
            assert!(opens(&decide(&script, &with_window(&stale, at(WINDOW_MS)))));
        }
        // A restart has no window at all, and that starts a new one instead of expiring.
        assert!(opens(&next(&script)));
    }

    #[test]
    fn an_offline_members_live_call_holds_nothing_up() {
        let mut script = mixed_round();
        script.ok(offline("m2"));
        assert_eq!(granted(next(&script)), member("m1"));
    }
}

mod quiet {
    use super::*;

    fn question(script: &mut Script, call_id: &str, token_id: &str, who: &str) -> u64 {
        queue(script, &format!("bid-{call_id}"), who);
        speaking(script, call_id, token_id, who);
        script.submit(
            call_id,
            AcceptedSubmission::MemberMessage(speech(true, &[])),
        )
    }

    fn all_pass(script: &mut Script, prefix: &str) {
        for who in ["m1", "m2", "m3"] {
            pass_bid(script, &format!("{prefix}-{who}"), who);
        }
    }

    fn start_decision(script: &Script) -> FloorDecision {
        FloorDecision::StartQuiet {
            round_sequence: script.room().floor.round_sequence,
            duration_ms: QUIET_MS,
        }
    }

    fn typing_at(now: u64, typed: u64) -> FloorRuntime<'static> {
        FloorRuntime {
            last_typing: Some(at(typed)),
            ..FloorRuntime::at(at(now))
        }
    }

    #[test]
    fn quiet_starts_only_when_every_online_member_explicitly_passed() {
        let script = everyone_passed();
        assert_eq!(next(&script), start_decision(&script));

        let mut two_passed = open_room();
        pass_bid(&mut two_passed, "bid-1", "m1");
        pass_bid(&mut two_passed, "bid-2", "m2");
        assert!(matches!(
            next(&two_passed),
            FloorDecision::OpenBidWindow { .. }
        ));

        // An offline member owes nothing, so the online ones decide it.
        two_passed.ok(offline("m3"));
        assert_eq!(next(&two_passed), start_decision(&two_passed));
    }

    #[test]
    fn a_queued_bid_or_holder_means_no_quiet() {
        let mut queued = open_room();
        queue(&mut queued, "bid-1", "m1");
        pass_bid(&mut queued, "bid-2", "m2");
        pass_bid(&mut queued, "bid-3", "m3");
        assert_eq!(granted(next(&queued)), member("m1"));
        queued.grant("token-1", "m1");
        assert!(matches!(next(&queued), FloorDecision::Held { .. }));
    }

    #[test]
    fn a_new_message_clears_the_passes_it_reacts_to() {
        let mut script = everyone_passed();
        says(&mut script, "client-1", &[], false);
        clear(&mut script, BidsClearReason::UserMessage);
        assert!(matches!(
            next(&script),
            FloorDecision::OpenBidWindow { request, .. } if request == ids(&["m1", "m2", "m3"])
        ));
    }

    #[test]
    fn an_open_question_blocks_quiet_until_skipped_or_answered() {
        let mut skipped = open_room();
        let asked = question(&mut skipped, "speak-1", "token-1", "m1");
        all_pass(&mut skipped, "bid");
        let blocked = FloorDecision::QuietBlocked {
            open_questions: vec![asked],
            user_typing: false,
        };
        assert_eq!(next(&skipped), blocked);
        skipped.ok(Event::QuestionSkipped(QuestionSkipped {
            message_sequence: asked,
        }));
        assert_eq!(next(&skipped), start_decision(&skipped));

        let mut answered = open_room();
        question(&mut answered, "speak-1", "token-1", "m1");
        says(&mut answered, "client-1", &[], false);
        clear(&mut answered, BidsClearReason::UserMessage);
        all_pass(&mut answered, "bid");
        assert_eq!(next(&answered), start_decision(&answered));
    }

    #[test]
    fn only_the_answered_questions_close() {
        let mut script = open_room();
        let first = question(&mut script, "speak-1", "token-1", "m1");
        let second = question(&mut script, "speak-2", "token-2", "m2");
        script.ok(Event::QuestionSkipped(QuestionSkipped {
            message_sequence: first,
        }));
        all_pass(&mut script, "bid");
        assert_eq!(
            next(&script),
            FloorDecision::QuietBlocked {
                open_questions: vec![second],
                user_typing: false,
            }
        );
    }

    #[test]
    fn a_question_asked_after_the_users_reply_is_open() {
        let mut script = open_room();
        says(&mut script, "client-1", &[], false);
        clear(&mut script, BidsClearReason::UserMessage);
        let asked = question(&mut script, "speak-1", "token-1", "m1");
        all_pass(&mut script, "bid");
        assert_eq!(
            next(&script),
            FloorDecision::QuietBlocked {
                open_questions: vec![asked],
                user_typing: false,
            }
        );
    }

    #[test]
    fn typing_blocks_quiet_through_the_five_second_boundary() {
        let script = everyone_passed();
        let blocked = FloorDecision::QuietBlocked {
            open_questions: Vec::new(),
            user_typing: true,
        };
        for (now, typed, expected) in [
            (1_000, 1_000, blocked.clone()),
            (5_999, 1_000, blocked.clone()),
            (6_000, 1_000, blocked),
            (6_001, 1_000, start_decision(&script)),
        ] {
            assert_eq!(decide(&script, &typing_at(now, typed)), expected, "{now}");
        }
    }

    #[test]
    fn malformed_typing_never_starts_quiet() {
        let script = everyone_passed();
        let invalid = FloorDecision::TimingInvalid {
            timer: FloorTimer::UserTyping,
        };
        assert_eq!(decide(&script, &typing_at(999, 1_000)), invalid);
        let restarted = FloorRuntime {
            last_typing: Some(FloorInstant::new(9, 0)),
            ..FloorRuntime::at(at(100_000))
        };
        assert_eq!(decide(&script, &restarted), invalid);
    }

    #[test]
    fn the_countdown_runs_on_its_timer_and_only_while_every_condition_holds() {
        let mut script = everyone_passed();
        let started = start_quiet(&mut script);
        let round_sequence = script.room().floor.round_sequence;
        let timer = QuietTimer {
            started_at_sequence: started,
            started_at: at(1_000),
        };
        let running = |now| FloorRuntime {
            quiet_timer: Some(timer),
            ..FloorRuntime::at(at(now))
        };
        let counting = FloorDecision::QuietCounting {
            deadline: at(1_000 + QUIET_MS),
        };
        assert_eq!(decide(&script, &running(1_000)), counting);
        assert_eq!(decide(&script, &running(1_000 + QUIET_MS - 1)), counting);
        assert_eq!(
            decide(&script, &running(1_000 + QUIET_MS)),
            FloorDecision::QuietElapsed { round_sequence }
        );
    }

    #[test]
    fn a_countdown_without_a_trustworthy_timer_never_elapses() {
        let mut script = everyone_passed();
        let started = start_quiet(&mut script);
        let invalid = FloorDecision::TimingInvalid {
            timer: FloorTimer::QuietCountdown,
        };
        // Recovery holds the row and no deadline.
        assert_eq!(decide(&script, &FloorRuntime::at(at(u64::MAX))), invalid);
        for (timer, now) in [
            (
                QuietTimer {
                    started_at_sequence: started,
                    started_at: at(5_000),
                },
                at(4_999),
            ),
            (
                QuietTimer {
                    started_at_sequence: started,
                    started_at: at(0),
                },
                FloorInstant::new(2, u64::MAX),
            ),
            (
                QuietTimer {
                    started_at_sequence: started + 1,
                    started_at: at(0),
                },
                at(u64::MAX),
            ),
            (
                QuietTimer {
                    started_at_sequence: started,
                    started_at: at(u64::MAX - 1),
                },
                at(u64::MAX),
            ),
        ] {
            let runtime = FloorRuntime {
                quiet_timer: Some(timer),
                ..FloorRuntime::at(now)
            };
            assert_eq!(decide(&script, &runtime), invalid, "{timer:?}");
        }
    }

    #[test]
    fn user_activity_proposes_the_matching_cancel() {
        let mut typing = everyone_passed();
        start_quiet(&mut typing);
        assert_eq!(
            decide(&typing, &typing_at(100, 100)),
            FloorDecision::CancelQuiet {
                round_sequence: typing.room().floor.round_sequence,
                reason: QuietCancelReason::UserTyping,
            }
        );

        let mut message = everyone_passed();
        start_quiet(&mut message);
        let user = says(&mut message, "client-1", &[], false);
        assert!(matches!(next(&message), FloorDecision::ClearBids { .. }));
        clear(&mut message, BidsClearReason::UserMessage);
        assert_eq!(
            next(&message),
            FloorDecision::CancelQuiet {
                round_sequence: user,
                reason: QuietCancelReason::UserMessage,
            }
        );
        // The proposal is the row the fold takes, and it does end the countdown.
        message.ok(Event::QuietCancelled(QuietCancelled {
            round_sequence: user,
            reason: QuietCancelReason::UserMessage,
        }));
        assert_eq!(message.room().floor.quiet, None);
    }

    #[test]
    fn a_restored_member_breaks_a_running_countdown() {
        let mut script = open_room();
        script.ok(offline("m3"));
        pass_bid(&mut script, "bid-1", "m1");
        pass_bid(&mut script, "bid-2", "m2");
        start_quiet(&mut script);
        script.ok(restored("m3"));
        assert_eq!(
            next(&script),
            FloorDecision::CancelQuiet {
                round_sequence: script.room().floor.round_sequence,
                reason: QuietCancelReason::UserAction,
            }
        );
    }

    #[test]
    fn expired_typing_does_not_cancel_a_countdown() {
        let mut script = everyone_passed();
        let started = start_quiet(&mut script);
        let runtime = FloorRuntime {
            quiet_timer: Some(QuietTimer {
                started_at_sequence: started,
                started_at: at(0),
            }),
            last_typing: Some(at(0)),
            ..FloorRuntime::at(at(5_001))
        };
        assert!(matches!(
            decide(&script, &runtime),
            FloorDecision::QuietCounting { .. }
        ));
    }
}

/// The six invariants of plan section 8.3, driven by seeded sequences over 2 to 5 members. A
/// small driver plays the coordinator: it executes each proposal as real rows, and the fold
/// decides what becomes true. It keeps only what a coordinator would remember, so there is no
/// second model of the room. Seeds are fixed, so a failure replays exactly.
mod invariants {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    /// splitmix64: the same everywhere, and no dependency for a few lines of arithmetic.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut value = self.0;
            value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            value ^ (value >> 31)
        }

        fn below(&mut self, bound: usize) -> usize {
            (self.next() % bound as u64) as usize
        }

        fn chance(&mut self, percent: u64) -> bool {
            self.next() % 100 < percent
        }

        fn shuffle<T>(&mut self, items: &mut [T]) {
            for index in (1..items.len()).rev() {
                items.swap(index, self.below(index + 1));
            }
        }
    }

    /// How hostile a sequence is, in percent. `FAIR` is the assumption of invariant 3.
    #[derive(Clone, Copy)]
    struct Mix {
        user_message: u64,
        mention: u64,
        interrupt: u64,
        leave: u64,
        no_response: u64,
        bid_pass: u64,
        holder_pass: u64,
        abandon: u64,
        late_result: u64,
    }

    const FAIR: Mix = Mix {
        user_message: 0,
        mention: 0,
        interrupt: 0,
        leave: 0,
        no_response: 0,
        bid_pass: 0,
        holder_pass: 10,
        abandon: 0,
        late_result: 25,
    };

    const LEAVING: Mix = Mix { leave: 6, ..FAIR };

    const HOSTILE: Mix = Mix {
        user_message: 8,
        mention: 25,
        interrupt: 25,
        leave: 4,
        no_response: 20,
        bid_pass: 40,
        holder_pass: 25,
        abandon: 15,
        late_result: 25,
    };

    /// What the sequences actually reached, so that a suite which stopped exercising an
    /// invariant fails instead of passing on nothing.
    #[derive(Default)]
    struct Coverage {
        sequences: u64,
        grants: u64,
        forced_grants: u64,
        messages: u64,
        stale_token_attempts: u64,
        stale_bids_written: u64,
        clears: u64,
        no_answers: u64,
        stalls: u64,
        quiets: u64,
        fairness_waits: u64,
        queued_members_left: u64,
        pauses: u64,
        old_passes: u64,
    }

    impl Coverage {
        fn add(&mut self, other: &Self) {
            self.sequences += other.sequences;
            self.grants += other.grants;
            self.forced_grants += other.forced_grants;
            self.messages += other.messages;
            self.stale_token_attempts += other.stale_token_attempts;
            self.stale_bids_written += other.stale_bids_written;
            self.clears += other.clears;
            self.no_answers += other.no_answers;
            self.stalls += other.stalls;
            self.quiets += other.quiets;
            self.fairness_waits += other.fairness_waits;
            self.queued_members_left += other.queued_members_left;
            self.pauses += other.pauses;
            self.old_passes += other.old_passes;
        }
    }

    struct Driver {
        script: Script,
        rng: Rng,
        mix: Mix,
        clock: u64,
        next_id: u64,
        window: Option<BidWindow>,
        mentions: Vec<PendingUserMention>,
        live_bids: Vec<String>,
        speak_call: Option<String>,
        /// Speak calls whose token ended first, kept live to attack the room with.
        stale_speak_calls: Vec<String>,
        tokens: Vec<String>,
        /// Members whose call ended with no answer, and the round that left unanswered.
        no_answer: BTreeMap<GroupMemberId, u64>,
        /// For each queued member, how often each other member spoke since it queued.
        spoke_since_bid: BTreeMap<GroupMemberId, BTreeMap<GroupMemberId, u32>>,
        /// Member messages this driver wrote through a passing submission check.
        accepted_messages: u64,
        coverage: Coverage,
    }

    impl Driver {
        fn new(size: usize, seed: u64, mix: Mix) -> Self {
            Self {
                script: room_of(size),
                rng: Rng(seed),
                mix,
                clock: 0,
                next_id: 0,
                window: None,
                mentions: Vec::new(),
                live_bids: Vec::new(),
                speak_call: None,
                stale_speak_calls: Vec::new(),
                tokens: Vec::new(),
                no_answer: BTreeMap::new(),
                spoke_since_bid: BTreeMap::new(),
                accepted_messages: 0,
                coverage: Coverage::default(),
            }
        }

        fn id(&mut self, prefix: &str) -> String {
            self.next_id += 1;
            format!("{prefix}-{}", self.next_id)
        }

        fn room(&self) -> &GroupRoomState {
            self.script.room()
        }

        fn online(&self) -> Vec<GroupMemberId> {
            self.room()
                .members
                .iter()
                .filter(|item| matches!(item.status, MemberStatus::Online {}))
                .map(|item| item.profile.member_id.clone())
                .collect()
        }

        /// One proposal, executed. False once the sequence reached a resting point.
        fn step(&mut self) -> bool {
            if self.rng.chance(self.mix.user_message) {
                self.user_message();
            }
            if self.rng.chance(self.mix.leave) {
                self.member_leaves();
            }
            if !self.live_bids.is_empty() && self.rng.chance(self.mix.late_result) {
                self.deliver_random_bid();
            }
            self.check_always();
            let runtime = FloorRuntime {
                now: at(self.clock),
                bid_window: self.window.as_ref(),
                quiet_timer: None,
                last_typing: None,
                user_mentions: &self.mentions,
            };
            let outcome = decide_floor(&self.script.projection, &runtime).unwrap();
            self.mentions
                .retain(|mention| !outcome.dropped_user_mentions.contains(mention));
            match outcome.decision {
                FloorDecision::RevokeHolder { grant, reason } => self.revoke(&grant, reason),
                FloorDecision::ClearBids {
                    next_generation,
                    reason,
                } => self.clear(next_generation, reason),
                FloorDecision::Held { .. } => self.finish_speech(),
                FloorDecision::Grant(selection) => self.grant(selection),
                FloorDecision::OpenBidWindow {
                    round_sequence,
                    bid_generation,
                    request,
                    ..
                } => {
                    // A renewal of this round's window keeps the record of who was asked.
                    let requested = self
                        .window
                        .take()
                        .filter(|window| {
                            window.round_sequence == round_sequence
                                && window.bid_generation == bid_generation
                        })
                        .map(|window| window.requested)
                        .unwrap_or_default();
                    self.window = Some(BidWindow {
                        round_sequence,
                        bid_generation,
                        opened_at: at(self.clock),
                        requested,
                    });
                    self.request(request);
                }
                FloorDecision::RequestBids { members, .. } => self.request(members),
                FloorDecision::AwaitBids { deadline, .. } => {
                    if self.rng.chance(25) || self.live_bids.is_empty() {
                        self.clock = deadline.millis();
                    } else {
                        self.deliver_random_bid();
                    }
                }
                FloorDecision::Stalled {
                    pending,
                    unanswered,
                } => {
                    self.check_stall(&pending, &unanswered);
                    return false;
                }
                FloorDecision::StartQuiet { .. } => {
                    self.check_quiet();
                    return false;
                }
                FloorDecision::PauseRequired { .. } => {
                    assert!(self.online().len() < GROUP_MIN_MEMBERS);
                    self.coverage.pauses += 1;
                    return false;
                }
                other => panic!("nothing in this driver leads to {other:?}"),
            }
            true
        }

        fn user_message(&mut self) {
            let client = self.id("client");
            let online = self.online();
            let mut mentions = Vec::new();
            if !online.is_empty() && self.rng.chance(self.mix.mention) {
                mentions.push(online[self.rng.below(online.len())].clone());
            }
            let interrupt = self.rng.chance(self.mix.interrupt);
            let sequence = self.script.ok(Event::UserMessage(UserMessage {
                mentions,
                interrupt,
                ..user_message(&client, "text")
            }));
            self.mentions
                .extend(pending_user_mentions(&self.script.projection, sequence).unwrap());
            // A stale call landing in the gap before the clear is the case that matters.
            if !self.live_bids.is_empty() && self.rng.chance(50) {
                self.write_stale_bid();
            }
        }

        /// Writes a voided bid the way a careless coordinator would: the fold allows it, so
        /// the policy has to keep it from winning on its own.
        fn write_stale_bid(&mut self) {
            let index = self.rng.below(self.live_bids.len());
            let id = self.live_bids[index].clone();
            let verdict = classify_bid_result(
                &self.script.projection,
                &call(&id),
                FloorBidResult::RequestFloor,
            )
            .unwrap();
            let stale = FloorBidVoid::Invalidated(BidsClearReason::UserMessage);
            let caller = &self.script.projection.call(&call(&id)).unwrap().start;
            // The fold refuses a removed member's content, so that row cannot be written.
            if verdict == FloorBidDisposition::Void(stale)
                && self.online().contains(&caller.member_id)
            {
                self.coverage.stale_bids_written += 1;
                self.live_bids.remove(index);
                self.script.submit(&id, bid_request());
            }
        }

        fn member_leaves(&mut self) {
            let online = self.online();
            if online.len() <= 1 {
                return;
            }
            let who = online[self.rng.below(online.len())].clone();
            let queued = self.room().floor.queued.iter();
            if queued.clone().any(|bid| bid.member_id == who) {
                self.coverage.queued_members_left += 1;
            }
            self.spoke_since_bid.remove(&who);
            let event = if self.rng.chance(50) {
                offline(who.as_str())
            } else {
                removed(who.as_str())
            };
            self.script.ok(event);
        }

        fn revoke(&mut self, grant: &FloorGrant, reason: FloorRevokeReason) {
            self.script.ok(Event::FloorRevoked(FloorRevoked {
                token: grant.token.clone(),
                member_id: grant.member_id.clone(),
                reason,
            }));
            if let Some(id) = self.speak_call.take() {
                self.stale_speak_calls.push(id);
            }
        }

        fn clear(&mut self, next_generation: u64, reason: BidsClearReason) {
            self.script.ok(Event::BidsCleared(BidsCleared {
                bid_generation: next_generation,
                reason,
            }));
            self.coverage.clears += 1;
            self.spoke_since_bid.clear();
        }

        fn latest_user_message(&self) -> u64 {
            self.script
                .projection
                .messages()
                .filter_map(|message| match message {
                    GroupMessage::User(user) => Some(user.sequence),
                    GroupMessage::Member(_) => None,
                })
                .last()
                .unwrap_or(0)
        }

        fn grant(&mut self, selection: FloorSelection) {
            let floor = &self.room().floor;
            assert!(floor.holder.is_none(), "invariant 1: a second grant");
            let who = selection.member_id.clone();
            let forced = selection.forced_by.is_some();
            if !forced {
                // Invariant 6: a bid from before the latest user message cannot win.
                let bid = floor.queued.iter().find(|bid| bid.member_id == who);
                let bid = bid.expect("an unforced grant needs a queued bid");
                let latest_user = self.latest_user_message();
                assert!(
                    bid.round_sequence >= latest_user,
                    "invariant 6: a bid of round {} won after user message {latest_user}",
                    bid.round_sequence
                );
                assert_eq!(bid.bid_generation, floor.bid_generation);
            }
            assert!(self.online().contains(&who), "only online members speak");
            assert!(self.online().len() >= GROUP_MIN_MEMBERS);
            if let Some(mention) = &selection.forced_by {
                self.mentions.retain(|pending| pending != mention);
                self.coverage.forced_grants += 1;
            }
            self.coverage.grants += 1;
            let token_id = self.id("token");
            let call_id = self.id("speak");
            self.script.ok(Event::FloorGranted(FloorGrant {
                token: token(&token_id),
                member_id: who.clone(),
                granted_at_sequence: self.script.next(),
                forced_by_user: forced,
            }));
            self.spoke_since_bid.remove(&who);
            // Invariant 1 from the other side: the fold agrees nobody else can be granted.
            let second = self.script.grant_event("second-token", who.as_str());
            assert_eq!(self.script.refuse(second), "the floor is already held");
            self.script
                .start(&call_id, who.as_str(), speak_purpose(&token_id));
            self.tokens.push(token_id);
            self.speak_call = Some(call_id);
        }

        fn finish_speech(&mut self) {
            let id = self.speak_call.clone().expect("a held token has a call");
            if self.rng.chance(self.mix.abandon) {
                // The call stays live after its token ended, ready to submit too late.
                let grant = self.room().floor.holder.clone().unwrap();
                self.revoke(&grant, FloorRevokeReason::Timeout);
                return;
            }
            let grant = check_floor_submission(&self.script.projection, &call(&id)).unwrap();
            let who = grant.member_id;
            self.speak_call = None;
            if self.rng.chance(self.mix.holder_pass) {
                let start = &self.script.projection.call(&call(&id)).unwrap().start;
                let round = self.room().floor.round_sequence;
                let saw_round = start.snapshot.input_event_watermark >= round;
                self.script.submit(&id, pass());
                // The fold alone decides what this pass answers; the driver only checks it.
                assert_eq!(self.room().floor.passed.contains(&who), saw_round);
                if saw_round {
                    self.no_answer.remove(&who);
                } else {
                    self.coverage.old_passes += 1;
                }
                return;
            }
            let online = self.online();
            let queued = self.room().floor.queued.iter();
            let queued = queued
                .filter(|bid| online.contains(&bid.member_id))
                .cloned()
                .collect::<Vec<_>>();
            self.script.submit(&id, message());
            self.accepted_messages += 1;
            self.coverage.messages += 1;
            self.record_speech(&who, &queued);
        }

        /// Invariant 3: nobody speaks twice ahead of a member that stayed queued.
        fn record_speech(&mut self, speaker: &GroupMemberId, queued: &[FloorBid]) {
            for bid in queued.iter().filter(|bid| bid.member_id != *speaker) {
                let waiting = &bid.member_id;
                let spoke = self.spoke_since_bid.entry(waiting.clone()).or_default();
                let count = spoke.entry(speaker.clone()).or_default();
                *count += 1;
                assert!(
                    *count <= 1 || self.mix.user_message > 0,
                    "invariant 3: {speaker:?} spoke {count} times ahead of {waiting:?}"
                );
                self.coverage.fairness_waits += 1;
            }
        }

        fn request(&mut self, members: Vec<GroupMemberId>) {
            for who in members {
                let id = self.id("bid");
                ask(&mut self.script, &id, who.as_str());
                self.live_bids.push(id);
                let window = self.window.as_mut().expect("requests belong to a window");
                window.requested.insert(who);
            }
        }

        fn deliver_random_bid(&mut self) {
            let index = self.rng.below(self.live_bids.len());
            let id = self.live_bids.remove(index);
            let fact = self.script.projection.call(&call(&id)).unwrap();
            let who = fact.start.member_id.clone();
            let purpose = fact.start.purpose.clone();
            if self.rng.chance(self.mix.no_response) {
                // Only a call made for this round can leave this round unanswered. An older
                // call that times out says nothing about a pass the member already gave.
                let floor = &self.room().floor;
                let current = Purpose::FloorBid {
                    round_sequence: floor.round_sequence,
                    bid_generation: floor.bid_generation,
                };
                if purpose == current {
                    self.no_answer.insert(who, floor.round_sequence);
                    self.coverage.no_answers += 1;
                }
                self.script.end(&id, GroupCallOutcome::Timeout);
                return;
            }
            let result = if self.rng.chance(self.mix.bid_pass) {
                FloorBidResult::PassTurn
            } else {
                FloorBidResult::RequestFloor
            };
            match classify_bid_result(&self.script.projection, &call(&id), result).unwrap() {
                FloorBidDisposition::Queue => {
                    self.script.submit(&id, bid_request());
                    self.no_answer.remove(&who);
                    self.spoke_since_bid.remove(&who);
                }
                FloorBidDisposition::CurrentPass => {
                    self.script.submit(&id, pass());
                    self.no_answer.remove(&who);
                }
                FloorBidDisposition::LatePass => {
                    self.script.submit(&id, pass());
                }
                FloorBidDisposition::Void(_) => {
                    self.script.end(&id, GroupCallOutcome::Cancelled);
                }
            }
        }

        /// Checked before every decision, whatever the sequence is doing.
        fn check_always(&mut self) {
            // Invariant 1: at most one token is live, and it is the holder's.
            let live = self
                .tokens
                .iter()
                .filter(|id| {
                    let fact = self.script.projection.floor_token(&token(id));
                    fact.is_some_and(|fact| fact.end.is_none())
                })
                .count();
            assert!(live <= 1, "invariant 1: {live} live tokens");
            assert_eq!(live, usize::from(self.room().floor.holder.is_some()));

            // Invariant 2: a stale token's content is refused by policy and by the fold.
            for id in self.stale_speak_calls.clone() {
                assert!(check_floor_submission(&self.script.projection, &call(&id)).is_err());
                let row = Event::CallSettled(self.script.submitted(&id, message()));
                let _ = self.script.attempt(row);
                self.coverage.stale_token_attempts += 1;
            }
            let member_messages = self
                .script
                .projection
                .messages()
                .filter(|message| matches!(message, GroupMessage::Member(_)))
                .count() as u64;
            assert_eq!(
                member_messages, self.accepted_messages,
                "invariant 2: a message appeared that no current token submitted"
            );

            // No member ever has two live bid calls of one generation.
            let generation = self.room().floor.bid_generation;
            let mut callers = BTreeSet::new();
            for fact in self.script.projection.unresolved_calls() {
                let current = matches!(
                    fact.start.purpose,
                    Purpose::FloorBid { bid_generation, .. } if bid_generation == generation
                );
                assert!(!current || callers.insert(fact.start.member_id.clone()));
            }
        }

        /// Invariant 5: nothing undecided was turned into a pass on the way here.
        fn check_stall(&mut self, pending: &[GroupMemberId], unanswered: &[GroupMemberId]) {
            assert!(!pending.is_empty() || !unanswered.is_empty());
            for who in pending.iter().chain(unanswered) {
                assert!(
                    !self.room().floor.passed.contains(who),
                    "invariant 5: {who:?} stalled and counted as passed"
                );
            }
            self.coverage.stalls += 1;
        }

        /// Invariant 5: quiet needs an explicit current pass from everyone online.
        fn check_quiet(&mut self) {
            let floor = &self.room().floor;
            for who in self.online() {
                assert!(
                    floor.passed.contains(&who),
                    "invariant 5: {who:?} is silent"
                );
                assert!(!floor.awaiting.contains(&who));
                assert_ne!(
                    self.no_answer.get(&who),
                    Some(&floor.round_sequence),
                    "invariant 5: {who:?} never answered this round"
                );
            }
            self.coverage.quiets += 1;
        }

        /// Ends every live call and proves the whole history replays to the same state.
        fn finish(mut self) -> Coverage {
            let mut live = std::mem::take(&mut self.live_bids);
            live.append(&mut self.stale_speak_calls);
            live.extend(self.speak_call.take());
            for id in live {
                self.script.end(&id, GroupCallOutcome::Cancelled);
            }
            let replayed = GroupProjection::replay(room_id(), &self.script.rows).unwrap();
            assert!(replayed == self.script.projection, "replay diverged");
            self.coverage.sequences = 1;
            self.coverage
        }
    }

    fn suite(mix: Mix, per_size: u64, steps: usize, salt: u64) -> Coverage {
        let mut total = Coverage::default();
        for size in 2..=5 {
            for index in 0..per_size {
                let seed = salt ^ (index << 8) ^ size as u64;
                let mut driver = Driver::new(size, seed, mix);
                for _ in 0..steps {
                    if !driver.step() {
                        break;
                    }
                }
                total.add(&driver.finish());
            }
        }
        total
    }

    /// Invariants 1, 2 and 3 with the bound's assumptions all true: a fixed online roster,
    /// continuous queuing and no user-forced exception.
    #[test]
    fn a_queued_member_waits_for_each_other_member_at_most_once() {
        let coverage = suite(FAIR, 750, 120, 0xfa12);
        assert_eq!(coverage.sequences, 3_000);
        assert!(coverage.messages > 10_000);
        assert!(coverage.fairness_waits > 10_000);
        assert_eq!(coverage.forced_grants, 0);
    }

    /// The bound under a shrinking roster: filtered members never win or count against it.
    #[test]
    fn the_bound_survives_members_leaving() {
        let coverage = suite(LEAVING, 500, 120, 0x1eaf);
        assert_eq!(coverage.sequences, 2_000);
        assert!(coverage.queued_members_left > 100);
        assert!(coverage.fairness_waits > 1_000);
    }

    /// Invariants 1, 2, 5 and 6 with everything going wrong at once.
    #[test]
    fn every_invariant_survives_hostile_sequences() {
        let coverage = suite(HOSTILE, 1_250, 80, 0xbad5);
        assert_eq!(coverage.sequences, 5_000);
        assert!(coverage.grants > 1_000);
        assert!(coverage.forced_grants > 100);
        assert!(coverage.stale_token_attempts > 100);
        assert!(coverage.stale_bids_written > 100);
        assert!(coverage.clears > 100);
        assert!(coverage.no_answers > 100);
        assert!(coverage.stalls > 100);
        assert!(coverage.quiets > 100);
        assert!(coverage.pauses > 10);
        assert!(coverage.old_passes > 10);
    }

    fn permutations(items: &[String]) -> Vec<Vec<String>> {
        if items.len() <= 1 {
            return vec![items.to_vec()];
        }
        let mut result = Vec::new();
        for index in 0..items.len() {
            let mut rest = items.to_vec();
            let head = rest.remove(index);
            for mut tail in permutations(&rest) {
                tail.insert(0, head.clone());
                result.push(tail);
            }
        }
        result
    }

    /// Invariant 4: whatever the arrival order inside a window, the longest wait wins. Every
    /// permutation runs for each seeded speaking history.
    #[test]
    fn arrival_order_never_beats_a_longer_wait() {
        for size in 2..=5 {
            for seed in 0..40 {
                let mut rng = Rng(seed ^ ((size as u64) << 32));
                let mut order = (1..=size)
                    .map(|index| format!("m{index}"))
                    .collect::<Vec<_>>();
                rng.shuffle(&mut order);
                let mut history = room_of(size);
                for (index, who) in order.iter().enumerate() {
                    queue(&mut history, &format!("bid-{index}"), who);
                    let (speech, token_id) = (format!("speak-{index}"), format!("token-{index}"));
                    history.speak(&speech, &token_id, who);
                }
                for arrival in permutations(&order) {
                    let mut script = Script {
                        projection: history.projection.clone(),
                        rows: Vec::new(),
                    };
                    for (index, who) in arrival.iter().enumerate() {
                        queue(&mut script, &format!("late-{index}"), who);
                    }
                    assert_eq!(
                        granted(next(&script)),
                        member(&order[0]),
                        "seed {seed}, arrival {arrival:?}"
                    );
                }
            }
        }
    }

    /// The bound is conditional, and this is its condition: a user mention can put a member
    /// ahead twice, which no bid can.
    #[test]
    fn a_user_forced_grant_is_the_one_way_past_the_bound() {
        let mut script = room_of(3);
        let first = says(&mut script, "client-1", &["m2"], false);
        let second = says(&mut script, "client-2", &["m2"], false);
        clear(&mut script, BidsClearReason::UserMessage);
        queue(&mut script, "bid-1", "m1");
        let mut pending = pending_user_mentions(&script.projection, first).unwrap();
        pending.extend(pending_user_mentions(&script.projection, second).unwrap());

        for index in 0..2 {
            let runtime = FloorRuntime {
                user_mentions: &pending,
                ..FloorRuntime::at(at(0))
            };
            assert_eq!(granted(decide(&script, &runtime)), member("m2"));
            pending.remove(0);
            script.speak(&format!("speak-{index}"), &format!("token-{index}"), "m2");
        }
        // m1 stayed queued while m2 spoke twice. Without a mention the order is back.
        assert_eq!(script.member_state("m2").speak_count, 2);
        assert_eq!(script.room().floor.queued[0].member_id, member("m1"));
        pass_bid(&mut script, "bid-2", "m2");
        pass_bid(&mut script, "bid-3", "m3");
        assert_eq!(granted(next(&script)), member("m1"));
    }
}
