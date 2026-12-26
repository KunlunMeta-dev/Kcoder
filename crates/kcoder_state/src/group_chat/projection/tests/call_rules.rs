//! Call lifecycle, usage and accepted content. `Script::refuse` also proves nothing moved.
use super::*;

#[test]
fn a_serial_phase_can_see_newer_input_but_not_older_than_it_began() {
    let mut script = Script::new();
    script.user_says("before");
    script.phase(GroupPhase::Drafting);
    script.user_says("during");
    let purpose = Purpose::Draft { plan_version: 1 };
    let mut older = script.started("older", "m1", purpose.clone());
    older.snapshot.input_event_watermark = 1;
    assert_eq!(
        script.refuse(Event::CallStarted(older)),
        "a call cannot see less than its phase began with"
    );
    let newer = script.started("newer", "m1", purpose);
    assert_eq!(newer.snapshot.input_event_watermark, script.last());
    script.ok(Event::CallStarted(newer));
}

#[test]
fn every_parallel_phase_freezes_its_input() {
    for phase in [
        GroupPhase::Proposing,
        GroupPhase::Reviewing,
        GroupPhase::Voting,
        GroupPhase::Auditing,
    ] {
        let mut script = Script::new();
        script.phase(phase);
        let frozen = *script.projection.phase_snapshot().unwrap();
        script.user_says("deferred");
        let mut later = script.started("later", "m1", Purpose::Proposal {});
        assert_eq!(later.snapshot, frozen);
        later.snapshot.input_event_watermark = script.last();
        assert_eq!(
            script.refuse(Event::CallStarted(later.clone())),
            "a parallel call must use the phase snapshot",
            "{phase:?}"
        );

        // A summary states its own input, within the same limits as any new row.
        let mut summary = script.started("summary", "m2", Purpose::Summary {});
        assert_eq!(summary.snapshot, later.snapshot);
        script.ok(Event::CallStarted(summary.clone()));
        summary.call_id = call("future-summary");
        summary.snapshot.input_event_watermark = script.next();
        assert_eq!(
            script.refuse(Event::CallStarted(summary)),
            "snapshot watermark is not an earlier event"
        );
    }
}

#[test]
fn discussion_input_can_move_forward_but_not_behind_its_phase() {
    let mut script = Script::new();
    script.user_says("before");
    script.phase(GroupPhase::Discussing);
    script.user_says("during");
    let mut older = script.started("older", "m1", script.bid());
    older.snapshot.input_event_watermark = 1;
    assert_eq!(
        script.refuse(Event::CallStarted(older)),
        "a call cannot see less than its phase began with"
    );
    let newer = script.started("newer", "m1", script.bid());
    assert_eq!(newer.snapshot.input_event_watermark, script.last());
    script.ok(Event::CallStarted(newer));
    script.submit("newer", bid_request());
    assert_eq!(script.room().floor.queued.len(), 1);
}

#[test]
fn a_call_start_needs_a_real_member_model_and_snapshot() {
    let mut script = discussing();
    let started = script.started("c", "m1", Purpose::Summary {});
    let start = |value: CallStarted| Event::CallStarted(value);

    assert_eq!(
        script.refuse(start(CallStarted {
            member_id: member("m9"),
            ..started.clone()
        })),
        "the member does not exist"
    );
    assert_eq!(
        script.refuse(start(CallStarted {
            model_selection: model("m2"),
            ..started.clone()
        })),
        "the call does not use the member's model selection"
    );
    let with_snapshot = |edit: fn(&mut GroupPhaseSnapshot)| {
        let mut value = started.clone();
        edit(&mut value.snapshot);
        start(value)
    };
    let stale = "snapshot does not name the current phase";
    assert_eq!(
        script.refuse(with_snapshot(|s| s.phase_generation = 1)),
        stale
    );
    assert_eq!(
        script.refuse(with_snapshot(|s| s.phase_generation = 9)),
        stale
    );
    assert_eq!(
        script.refuse(with_snapshot(|s| s.phase = GroupPhase::Voting)),
        stale
    );
    assert_eq!(
        script.refuse(with_snapshot(|s| s.charter_revision = 2)),
        "snapshot does not name the current charter"
    );
    let mut future = started.clone();
    future.snapshot.input_event_watermark = script.next();
    assert_eq!(
        script.refuse(start(future)),
        "snapshot watermark is not an earlier event"
    );

    let at = script.ok(start(started.clone()));
    assert_eq!(
        script.refuse(start(started.clone())),
        "the call id is already used"
    );
    let fact = script.projection.call(&call("c")).unwrap();
    assert_eq!(fact.started_sequence, at);
    assert_eq!(*fact.start, started);
    assert!(!fact.is_settled());
}

#[test]
fn a_retry_names_an_earlier_terminal_call() {
    let mut script = discussing();
    let retry = |script: &Script, target: &str| {
        let mut started = script.started("retry", "m1", Purpose::Proposal {});
        started.retry_of = Some(call(target));
        Event::CallStarted(started)
    };
    let refused = "a retry must name an earlier terminal call";
    assert_eq!(script.refuse(retry(&script, "missing")), refused);
    script.start("live", "m1", Purpose::Proposal {});
    assert_eq!(script.refuse(retry(&script, "live")), refused);

    // Naming itself never reaches the fold: Types refuses it.
    let mut own = script.started("own", "m1", Purpose::Proposal {});
    own.retry_of = Some(call("own"));
    assert!(GroupEventEnvelope::new(9, 1, Event::CallStarted(own)).is_err());

    script.end("live", GroupCallOutcome::Timeout);
    script.ok(retry(&script, "live"));
}

#[test]
fn a_settlement_needs_its_exact_start_and_happens_once() {
    let mut script = discussing();
    let mut missing = {
        script.start("real", "m1", Purpose::Proposal {});
        script.ended("real", GroupCallOutcome::Timeout)
    };
    missing.call_id = call("missing");
    assert_eq!(
        script.refuse(Event::CallSettled(missing)),
        "the call never started"
    );
    let mismatch = "the settlement does not match its start";
    let mut other_member = script.ended("real", GroupCallOutcome::Timeout);
    other_member.member_id = member("m2");
    assert_eq!(script.refuse(Event::CallSettled(other_member)), mismatch);
    let mut other_purpose = script.ended("real", GroupCallOutcome::Timeout);
    other_purpose.purpose = Purpose::Review {};
    assert_eq!(script.refuse(Event::CallSettled(other_purpose)), mismatch);

    let settled = CallSettled {
        usage: measured(10),
        ..script.ended("real", GroupCallOutcome::Timeout)
    };
    script.ok(Event::CallSettled(settled.clone()));
    assert_eq!(script.room().usage.measured_tokens, 10);
    assert_eq!(
        script.refuse(Event::CallSettled(settled)),
        "the call is already settled"
    );
    assert_eq!(
        script.refuse(Event::CallSettled(
            script.ended("real", GroupCallOutcome::Cancelled)
        )),
        "the call is already settled"
    );
    assert_eq!(script.room().usage.measured_tokens, 10);
}

#[test]
fn only_a_current_submitted_settlement_carries_content() {
    let mut script = discussing();
    script.start("before-charter", "m1", Purpose::Proposal {});
    script.start("before-phase", "m2", Purpose::Proposal {});
    script.ok(Event::CharterRevised(CharterRevised {
        revision: 2,
        charter: charter("next"),
    }));
    assert_eq!(
        script.refuse_submission("before-charter", proposal()),
        "the call used an earlier charter"
    );
    script.phase(GroupPhase::Reviewing);
    assert_eq!(
        script.refuse_submission("before-phase", proposal()),
        "the call belongs to an earlier phase"
    );

    // An old snapshot can still end, and what it spent still counts.
    script.ok(Event::CallSettled(CallSettled {
        usage: measured(30),
        ..script.ended("before-charter", GroupCallOutcome::Cancelled)
    }));
    script.ok(Event::CallSettled(CallSettled {
        usage: GroupCallUsage::Estimated {
            total_tokens: 12,
            input_tokens: 10,
            output_tokens: 2,
            method: UsageEstimateMethod::Characters,
        },
        ..script.ended("before-phase", GroupCallOutcome::Timeout)
    }));
    assert_eq!(script.room().usage.measured_tokens, 30);
    assert_eq!(script.room().usage.estimated_tokens, 12);
    assert_eq!(script.projection.proposals().count(), 0);

    script.start("gone", "m3", Purpose::Proposal {});
    script.ok(Event::MemberRemoved(MemberRemoved {
        member_id: member("m3"),
    }));
    assert_eq!(
        script.refuse_submission("gone", proposal()),
        "a removed member cannot contribute content"
    );
}

#[test]
fn usage_accumulates_by_accuracy_with_checked_sums() {
    let mut script = discussing();
    for id in ["a", "b", "c", "d", "e"] {
        script.start(id, "m1", Purpose::Summary {});
    }
    let settled = |script: &Script, id: &str, usage| {
        Event::CallSettled(CallSettled {
            usage,
            ..script.ended(id, GroupCallOutcome::Timeout)
        })
    };
    let estimated = |total_tokens| GroupCallUsage::Estimated {
        total_tokens,
        input_tokens: 0,
        output_tokens: 0,
        method: UsageEstimateMethod::Characters,
    };

    script.ok(settled(&script, "a", measured(u64::MAX)));
    let overflow = script.attempt(settled(&script, "b", measured(1)));
    assert!(matches!(
        overflow,
        GroupProjectionError::Overflow {
            kind: GroupEventKind::CallSettled,
            field: "measured token usage",
            ..
        }
    ));
    assert!(!script.projection.call(&call("b")).unwrap().is_settled());

    script.ok(settled(&script, "b", estimated(u64::MAX)));
    let overflow = script.attempt(settled(&script, "c", estimated(1)));
    assert!(matches!(
        overflow,
        GroupProjectionError::Overflow {
            field: "estimated token usage",
            ..
        }
    ));

    script.ok(settled(&script, "c", GroupCallUsage::Unknown {}));
    script.ok(settled(&script, "d", GroupCallUsage::Unknown {}));
    let usage = script.room().usage;
    assert_eq!(usage.unknown_usage_calls, 2);
    assert_eq!(
        usage.measured_tokens,
        u64::MAX,
        "unknown is not zero tokens"
    );
    assert_eq!(usage.estimated_tokens, u64::MAX);
    assert_eq!(usage.discussion_messages, 0);
    assert_eq!(script.projection.unresolved_calls().count(), 1);
}

#[test]
fn unresolved_starts_are_reported_and_never_settled_by_the_fold() {
    let mut script = discussing();
    script.start("a", "m1", Purpose::Proposal {});
    script.start("b", "m2", Purpose::Proposal {});
    script.submit("b", proposal());
    let unresolved: Vec<_> = script
        .projection
        .unresolved_calls()
        .map(|fact| fact.start.call_id.clone())
        .collect();
    assert_eq!(unresolved, [call("a")]);
    assert!(script.projection.proposal(&call("a")).is_none());

    let replayed = GroupProjection::replay(room_id(), &script.rows).unwrap();
    assert_eq!(replayed.unresolved_calls().count(), 1);
    assert_eq!(script.room().usage.unknown_usage_calls, 0);
}

#[test]
fn content_is_attributed_and_references_must_exist() {
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    let at = script.call("proposal-1", "m1", Purpose::Proposal {}, proposal());
    script.start("failed", "m2", Purpose::Proposal {});
    script.end("failed", GroupCallOutcome::Timeout);
    script.phase(GroupPhase::Reviewing);

    let accepted = script.projection.proposal(&call("proposal-1")).unwrap();
    assert_eq!(accepted.sequence, at);
    assert_eq!(accepted.member_id, &member("m1"));
    assert_eq!(accepted.call_id, &call("proposal-1"));
    assert_eq!(accepted.content.title, "title");

    script.start("review", "m2", Purpose::Review {});
    let unknown = "a review names a proposal that was not accepted";
    assert_eq!(
        script.refuse_submission("review", review(&["missing"])),
        unknown
    );
    assert_eq!(
        script.refuse_submission("review", review(&["failed"])),
        unknown
    );
    assert_eq!(
        script.refuse_submission("review", review(&["proposal-1", "review"])),
        unknown
    );
    script.submit("review", review(&["proposal-1"]));
    assert_eq!(script.projection.reviews().count(), 1);

    script.start("summary", "m1", Purpose::Summary {});
    let summary = |from, through| {
        AcceptedSubmission::SummaryCreated(AcceptedSummary {
            covers_from_sequence: from,
            covers_through_sequence: through,
            markdown: SECRET.into(),
        })
    };
    assert_eq!(
        script.refuse_submission("summary", summary(1, script.next())),
        "a summary can only cover earlier events"
    );
    script.submit("summary", summary(2, script.last()));
    assert_eq!(script.projection.summaries().count(), 1);
}
