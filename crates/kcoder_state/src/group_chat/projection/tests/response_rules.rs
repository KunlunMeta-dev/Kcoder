//! Consecutive-miss accounting. The count applies what each settlement recorded; nothing here
//! infers a retry or decides that a member went offline.
use super::*;

use GroupCallOutcome as Outcome;
use GroupResponseEffect as Effect;

fn proposal_call(script: &mut Script, id: &str, who: &str) {
    script.start(id, who, Purpose::Proposal {});
}

fn set_missed(script: &mut Script, who: &str, count: u32) {
    let facts = script.projection.facts.as_mut().unwrap();
    let member = facts
        .room
        .members
        .iter_mut()
        .find(|item| item.profile.member_id == member(who))
        .unwrap();
    member.missed_responses = count;
}

#[test]
fn misses_run_through_neutral_results_until_the_member_responds() {
    let mut script = discussing();
    proposal_call(&mut script, "a", "m1");
    script.end("a", Outcome::Timeout);
    assert_eq!(script.missed("m1"), 1);

    proposal_call(&mut script, "b", "m1");
    script.end("b", Outcome::RateLimited);
    proposal_call(&mut script, "c", "m1");
    script.end("c", Outcome::Cancelled);
    assert_eq!(script.missed("m1"), 1, "neutral results keep the series");

    proposal_call(&mut script, "d", "m1");
    script.end("d", Outcome::Timeout);
    assert_eq!(script.missed("m1"), 2);
    assert_eq!(
        script.missed("m2"),
        0,
        "the count belongs to the call's member"
    );

    proposal_call(&mut script, "e", "m1");
    script.submit("e", proposal());
    assert_eq!(script.missed("m1"), 0);

    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert!(replayed == script.projection);
}

#[test]
fn a_failure_counts_only_when_the_coordinator_says_retries_ran_out() {
    let mut script = discussing();
    for outcome in [Outcome::NoSubmission, Outcome::ProviderError] {
        let first = format!("first-{outcome:?}");
        let retry = format!("retry-{outcome:?}");
        let before = script.missed("m1");
        proposal_call(&mut script, &first, "m1");
        script.end_as(&first, outcome, Effect::NotCounted);
        assert_eq!(script.missed("m1"), before, "a retry is still to come");

        let mut started = script.started(&retry, "m1", Purpose::Proposal {});
        started.retry_of = Some(call(&first));
        script.ok(Event::CallStarted(started));
        script.end_as(&retry, outcome, Effect::Missed);
        assert_eq!(script.missed("m1"), before + 1, "retries are exhausted");
    }
}

#[test]
fn a_rejected_credential_is_not_a_miss() {
    use kcoder_types::ProviderFailureCategory as Category;
    let mut script = discussing();
    for (id, category) in [
        ("auth", Category::AuthenticationError),
        ("forbidden", Category::Forbidden),
    ] {
        proposal_call(&mut script, id, "m1");
        let settled = CallSettled {
            provider_failure: Some(category),
            response_effect: Some(Effect::NotCounted),
            ..script.ended(id, Outcome::ProviderError)
        };
        let claimed_miss = CallSettled {
            response_effect: Some(Effect::Missed),
            ..settled.clone()
        };
        assert!(GroupEventEnvelope::new(9, 1, Event::CallSettled(claimed_miss)).is_err());
        script.ok(Event::CallSettled(settled));
    }
    assert_eq!(script.missed("m1"), 0);
    assert_eq!(
        script.member_state("m1").status,
        MemberStatus::Online {},
        "going offline is its own row"
    );
}

#[test]
fn the_threshold_writes_no_row_and_a_restore_starts_a_new_series() {
    let mut script = discussing();
    let threshold = script.room().policy.offline_after_missed;
    let phase = script.room().phase;
    for index in 0..threshold {
        let id = format!("miss-{index}");
        proposal_call(&mut script, &id, "m1");
        script.end(&id, Outcome::Timeout);
    }
    assert_eq!(script.missed("m1"), threshold);
    assert_eq!(script.member_state("m1").status, MemberStatus::Online {});
    assert_eq!(script.room().phase, phase);

    script.ok(offline("m1"));
    assert_eq!(
        script.missed("m1"),
        threshold,
        "offline keeps what led to it"
    );
    script.ok(Event::MemberRestored(MemberRestored {
        member_id: member("m1"),
    }));
    assert_eq!(script.missed("m1"), 0);
    proposal_call(&mut script, "after", "m1");
    script.end("after", Outcome::Timeout);
    assert_eq!(script.missed("m1"), 1);
}

#[test]
fn a_duplicate_settlement_changes_no_count() {
    let mut script = discussing();
    proposal_call(&mut script, "a", "m1");
    let settled = script.ended("a", Outcome::Timeout);
    script.ok(Event::CallSettled(settled.clone()));
    assert_eq!(
        script.refuse(Event::CallSettled(settled)),
        "the call is already settled"
    );
    assert_eq!(script.missed("m1"), 1);
}

#[test]
fn an_overflowing_count_rolls_back_the_whole_settlement() {
    let mut script = discussing();
    proposal_call(&mut script, "a", "m1");
    set_missed(&mut script, "m1", u32::MAX);
    let usage = script.room().usage;
    let settled = CallSettled {
        usage: measured(50),
        ..script.ended("a", Outcome::Timeout)
    };
    assert!(matches!(
        script.attempt(Event::CallSettled(settled)),
        GroupProjectionError::Overflow {
            kind: GroupEventKind::CallSettled,
            field: "member missed responses",
            ..
        }
    ));
    assert_eq!(script.room().usage, usage, "the usage went back with it");
    assert_eq!(script.missed("m1"), u32::MAX);
    assert!(!script.projection.call(&call("a")).unwrap().is_settled());
    assert_eq!(script.projection.unresolved_calls().count(), 1);

    script.end_as("a", Outcome::NoSubmission, Effect::NotCounted);
    assert_eq!(script.missed("m1"), u32::MAX);
    proposal_call(&mut script, "b", "m1");
    script.submit("b", proposal());
    assert_eq!(script.missed("m1"), 0);
}

#[test]
fn a_refused_submission_does_not_reset_the_count() {
    let mut script = discussing();
    proposal_call(&mut script, "miss", "m1");
    script.end("miss", Outcome::Timeout);
    script.start("old-bid", "m1", script.bid());
    script.user_says("client-1");
    script.ok(clear_bids(2));
    assert_eq!(
        script.refuse_submission("old-bid", bid_request()),
        "the bid belongs to a cleared generation"
    );
    assert_eq!(script.missed("m1"), 1);
}

#[test]
fn a_settlement_without_accounting_is_refused_and_changes_nothing() {
    let mut script = discussing();
    proposal_call(&mut script, "miss", "m1");
    script.end("miss", Outcome::Timeout);
    proposal_call(&mut script, "legacy", "m1");
    let next = script.next();
    for settled in [
        script.ended("legacy", Outcome::Timeout),
        script.submitted("legacy", proposal()),
    ] {
        let legacy = CallSettled {
            response_effect: None,
            usage: measured(50),
            ..settled
        };
        assert_eq!(
            script.attempt(Event::CallSettled(legacy)),
            GroupProjectionError::MissingResponseEffect { sequence: next }
        );
    }
    assert_eq!(script.missed("m1"), 1);
    assert_eq!(script.room().usage.measured_tokens, 0);
    assert_eq!(script.projection.proposals().count(), 0);
    assert!(
        !script
            .projection
            .call(&call("legacy"))
            .unwrap()
            .is_settled()
    );
    assert!(!script.projection.is_read_only(), "this is not a freeze");
}

#[test]
fn a_call_that_outlives_its_member_or_the_room_still_ends() {
    let mut script = planned();
    script.phase(GroupPhase::AwaitingFinal);
    script.start("gone", "m3", Purpose::Summary {});
    script.start("late", "m1", Purpose::Summary {});
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m3"),
    }));
    script.end("gone", Outcome::Timeout);
    assert_eq!(
        script.missed("m3"),
        1,
        "history stays with the removed member"
    );

    script.ok(plan_final(1, 'a', false));
    script.ok(Event::RoomClosed(RoomClosed {
        closed_from: GroupPhase::Finalized,
    }));
    let tokens = script.room().usage.measured_tokens;
    script.ok(Event::CallSettled(CallSettled {
        usage: measured(9),
        ..script.ended("late", Outcome::Cancelled)
    }));
    assert_eq!(script.room().usage.measured_tokens, tokens + 9);
    assert_eq!(script.missed("m1"), 0);
}
