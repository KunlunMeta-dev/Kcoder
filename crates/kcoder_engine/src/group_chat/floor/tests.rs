//! Rules that real rows can never reach. The fold refuses these states, so a room is folded
//! from real rows and then corrupted here to prove the policy does not depend on that refusal.
//! Behaviour reachable from real rows is covered in `tests/group_chat_floor.rs`.
use super::eligibility::{BidExclusion, assess_bid, eligible_bids, select};
use super::facts::FloorFacts;
use super::timing::{Typing, typing_state};
use super::{FloorInstant, FloorPolicyError, FloorRuntime, USER_TYPING_FRESH_MS, decide};
use kcoder_state::group_chat::*;
use kcoder_types::StudioWorkMode;
use kcoder_types::group_chat::*;

use GroupCallPurpose as Purpose;
use GroupEvent as Event;

#[path = "../../../../kcoder_state/src/group_chat/projection/tests/fixtures.rs"]
mod fixtures;

use fixtures::*;

type Corrupt = fn(&mut GroupRoomState);

/// A discussion with `m1` queued in the current round.
fn queued_room() -> Script {
    let mut script = discussing();
    let bid = script.bid();
    script.call("bid-1", "m1", bid, bid_request());
    script
}

fn exclusion(script: &Script, corrupt: impl FnOnce(&mut GroupRoomState)) -> Option<BidExclusion> {
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    corrupt(&mut room);
    facts.room = &room;
    assess_bid(&facts, &room.floor.queued[0]).err()
}

#[test]
fn impossible_bids_are_filtered_whatever_produced_them() {
    let script = queued_room();
    assert_eq!(exclusion(&script, |_| {}), None);
    let table: [(&str, Corrupt, BidExclusion); 8] = [
        (
            "obsolete generation",
            |room| room.floor.bid_generation += 1,
            BidExclusion::ObsoleteGeneration,
        ),
        (
            "future generation",
            |room| room.floor.queued[0].bid_generation += 1,
            BidExclusion::FutureGeneration,
        ),
        (
            "future round",
            |room| room.floor.queued[0].round_sequence = room.floor.round_sequence + 1,
            BidExclusion::ImpossibleOrder,
        ),
        (
            "sequence past the log",
            |room| room.floor.queued[0].bid_sequence = room.last_sequence + 1,
            BidExclusion::ImpossibleOrder,
        ),
        (
            "bid before its own round",
            |room| room.floor.queued[0].bid_sequence = room.floor.queued[0].round_sequence,
            BidExclusion::ImpossibleOrder,
        ),
        (
            "unknown member",
            |room| room.floor.queued[0].member_id = member("ghost"),
            BidExclusion::UnknownMember,
        ),
        (
            "removed member",
            |room| room.members[0].status = MemberStatus::Removed {},
            BidExclusion::NotOnline,
        ),
        (
            "speech past the log",
            |room| room.members[0].last_spoke_sequence = Some(room.last_sequence + 1),
            BidExclusion::ImpossibleSpeech,
        ),
    ];
    for (name, corrupt, expected) in table {
        assert_eq!(exclusion(&script, corrupt), Some(expected), "{name}");
    }
}

#[test]
fn extreme_values_neither_overflow_nor_pass_the_filter() {
    let script = queued_room();
    let at_limit = exclusion(&script, |room| {
        room.floor.queued[0].round_sequence = u64::MAX;
        room.floor.queued[0].bid_sequence = u64::MAX;
    });
    assert_eq!(at_limit, Some(BidExclusion::ImpossibleOrder));
    // A wait is compared, never computed, so the widest gap has nothing to underflow.
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    room.last_sequence = u64::MAX;
    room.members[0].last_spoke_sequence = Some(u64::MAX);
    room.members[0].speak_count = u64::MAX;
    let mut other = room.floor.queued[0].clone();
    other.member_id = member("m2");
    room.floor.queued.push(other);
    facts.room = &room;
    let eligible = eligible_bids(&facts);
    assert_eq!(eligible.len(), 2);
    assert_eq!(
        select(&eligible, None).map(|candidate| candidate.member_id),
        Some(&member("m2"))
    );
}

/// `m1` and `m2` queued, with bid sequences five and six. Real speech sequences are unique,
/// so equal waits exist only here.
fn tied_pair(script: &Script, tweak: impl FnOnce(&mut GroupRoomState)) -> GroupMemberId {
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    let mut other = room.floor.queued[0].clone();
    other.member_id = member("m2");
    other.bid_sequence += 1;
    room.floor.queued.push(other);
    room.last_sequence += 1;
    room.members[0].last_spoke_sequence = Some(1);
    room.members[1].last_spoke_sequence = Some(1);
    tweak(&mut room);
    facts.room = &room;
    select(&eligible_bids(&facts), facts.last_speaker)
        .unwrap()
        .member_id
        .clone()
}

#[test]
fn ties_fall_through_the_exact_ranking() {
    let script = queued_room();
    let table: [(&str, Corrupt, &str); 4] = [
        ("earlier bid", |_| {}, "m1"),
        (
            "fewer speeches beats an earlier bid",
            |room| room.members[0].speak_count = 1,
            "m2",
        ),
        (
            "a longer wait beats fewer speeches",
            |room| {
                room.members[0].speak_count = 9;
                room.members[1].last_spoke_sequence = Some(2);
            },
            "m1",
        ),
        (
            "never spoken beats any speech",
            |room| {
                room.members[0].last_spoke_sequence = Some(1);
                room.members[1].last_spoke_sequence = None;
                room.members[1].speak_count = 9;
            },
            "m2",
        ),
    ];
    for (name, tweak, winner) in table {
        assert_eq!(tied_pair(&script, tweak), member(winner), "{name}");
    }
}

#[test]
fn a_self_follow_loses_only_to_another_candidate() {
    let script = queued_room();
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    let mut other = room.floor.queued[0].clone();
    other.member_id = member("m2");
    other.bid_sequence += 1;
    room.last_sequence += 1;
    room.floor.queued.push(other);
    // m1 would win every other rule, so only the exclusion can put m2 first.
    room.members[1].last_spoke_sequence = Some(1);
    facts.room = &room;
    let m1 = member("m1");
    let eligible = eligible_bids(&facts);
    assert_eq!(
        select(&eligible, Some(&m1)).map(|candidate| candidate.member_id),
        Some(&member("m2"))
    );
    assert_eq!(
        select(&eligible[..1], Some(&m1)).map(|candidate| candidate.member_id),
        Some(&m1)
    );
    assert_eq!(
        select(&eligible, None).map(|candidate| candidate.member_id),
        Some(&m1)
    );
    assert_eq!(select(&[], Some(&m1)), None);
}

#[test]
fn identical_candidates_resolve_the_same_way_in_any_queue_order() {
    let script = queued_room();
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    let mut twin = room.floor.queued[0].clone();
    twin.member_id = member("m2");
    room.floor.queued.insert(0, twin);
    let mut reversed = room.clone();
    reversed.floor.queued.reverse();
    for room in [&room, &reversed] {
        facts.room = room;
        assert_eq!(
            select(&eligible_bids(&facts), None).map(|candidate| candidate.member_id),
            Some(&member("m1"))
        );
    }
}

#[test]
fn an_exhausted_generation_fails_closed_instead_of_wrapping() {
    let mut script = queued_room();
    script.user_says("client-1");
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let mut room = facts.room.clone();
    room.floor.bid_generation = u64::MAX;
    room.floor.queued[0].bid_generation = u64::MAX;
    facts.room = &room;
    let runtime = FloorRuntime::at(FloorInstant::new(1, 0));
    assert_eq!(
        decide(&facts, &runtime, None),
        Err(FloorPolicyError::GenerationExhausted)
    );
}

#[test]
fn the_latest_uncleared_boundary_names_the_clear() {
    use BidsClearReason::{CharterRevised, PhaseChanged, UserMessage};
    let script = queued_room();
    let mut facts = FloorFacts::read(&script.projection).unwrap();
    let table = [
        // established, user, charter, phase, expected
        (9, 7, 8, 6, None),
        (9, 9, 1, 1, None),
        (9, 10, 1, 1, Some(UserMessage)),
        (9, 10, 11, 1, Some(CharterRevised)),
        (9, 10, 11, 12, Some(PhaseChanged)),
        (9, 13, 11, 12, Some(UserMessage)),
        (11, 10, 12, 1, Some(CharterRevised)),
    ];
    for (established, user, charter, phase, expected) in table {
        facts.generation_established_at = established;
        facts.latest_user = user;
        facts.charter_sequence = charter;
        facts.phase_entered_at = phase;
        assert_eq!(facts.uncleared_boundary(), expected);
    }
}

#[test]
fn typing_is_fresh_through_the_exact_boundary() {
    let at = FloorInstant::new(1, 100);
    let table = [
        (100, Typing::Fresh),
        (100 + USER_TYPING_FRESH_MS - 1, Typing::Fresh),
        (100 + USER_TYPING_FRESH_MS, Typing::Fresh),
        (100 + USER_TYPING_FRESH_MS + 1, Typing::Idle),
        (99, Typing::Invalid),
    ];
    for (now, expected) in table {
        let state = typing_state(FloorInstant::new(1, now), Some(at));
        assert_eq!(state, expected, "now={now}");
    }
    assert_eq!(USER_TYPING_FRESH_MS, 5_000);
    let restarted = FloorInstant::new(2, 10_000);
    assert_eq!(typing_state(restarted, Some(at)), Typing::Invalid);
    assert_eq!(typing_state(restarted, None), Typing::Idle);
}
