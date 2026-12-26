//! One shared slot per call: correction budget, at-most-once storage, close/take,
//! races between alternative tools and close, and session binding.
use super::support::*;
use kcoder_tools::ToolError;
use kcoder_tools::group_chat::{
    GROUP_SUBMISSION_MAX_CORRECTIONS, GroupProposedContent, GroupSlotClosed, GroupSlotStatus,
    GroupSubmissionToolName,
};
use serde_json::{Value, json};
use std::sync::Arc;

fn bad_floor() -> Value {
    json!({"tag": "add", "importance": 9, "reason": "r"})
}

fn good_floor() -> Value {
    json!({"tag": "add", "importance": 2, "reason": "r"})
}

fn execution_text(result: Result<kcoder_tools::ToolOutput, ToolError>) -> String {
    match result {
        Err(ToolError::Execution(message)) => message,
        Err(other) => panic!("expected an execution refusal, got {other}"),
        Ok(output) => panic!("expected a refusal, got {}", text(&output)),
    }
}

#[tokio::test]
async fn two_corrections_after_an_invalid_attempt_and_a_valid_third_call_succeeds() {
    assert_eq!(GROUP_SUBMISSION_MAX_CORRECTIONS, 2);
    let fork = Fork::new();
    let tools = tools_for(&fork, "floor");
    let first = invalid_text(call(&tools, "RequestFloor", bad_floor(), &fork).await);
    assert!(first.contains("2 correction(s) left"), "{first}");
    // A different alternative tool shares the same budget.
    let second = invalid_text(call(&tools, "PassTurn", json!({"reason": 1}), &fork).await);
    assert!(second.contains("1 correction(s) left"), "{second}");
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Open {
            invalid_attempts: 2
        }
    );
    call(&tools, "RequestFloor", good_floor(), &fork)
        .await
        .unwrap();
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Submitted { taken: false }
    );
}

#[tokio::test]
async fn three_invalid_calls_exhaust_the_shared_slot() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "speak");
    invalid_text(call(&tools, "PostMessage", json!({"content": ""}), &fork).await);
    invalid_text(call(&tools, "PassTurn", json!({"x": 1}), &fork).await);
    let third = invalid_text(call(&tools, "PostMessage", json!({}), &fork).await);
    assert!(third.contains("No correction is left"), "{third}");
    assert_eq!(tools.handle().status().unwrap(), GroupSlotStatus::Exhausted);
    for (name, input) in [
        ("PostMessage", json!({"content": "fine"})),
        ("PassTurn", json!({})),
    ] {
        let refused = execution_text(call(&tools, name, input, &fork).await);
        assert!(refused.contains("used all of its corrections"), "{refused}");
    }
    assert_eq!(
        tools.handle().close_and_take().unwrap(),
        GroupSlotClosed::Exhausted
    );
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Closed { submitted: false }
    );
}

#[tokio::test]
async fn the_first_success_is_final_across_alternative_tools_and_after_take() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "floor");
    call(&tools, "PassTurn", json!({"reason": "first"}), &fork)
        .await
        .unwrap();
    for (name, input) in [
        ("RequestFloor", good_floor()),
        ("PassTurn", json!({"reason": "second"})),
        ("RequestFloor", bad_floor()),
    ] {
        let refused = execution_text(call(&tools, name, input, &fork).await);
        assert!(refused.contains("already has its submission"), "{refused}");
    }
    // Refusals after success do not count as invalid attempts or change the result.
    let taken = tools.handle().take().unwrap().expect("stored result");
    let GroupProposedContent::Pass(pass) = taken.content() else {
        panic!("pass")
    };
    assert_eq!(pass.reason.as_deref(), Some("first"));
    assert!(tools.handle().take().unwrap().is_none());
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Submitted { taken: true }
    );
    // Taking does not reopen: a new valid call is still refused.
    let refused = execution_text(call(&tools, "RequestFloor", good_floor(), &fork).await);
    assert!(refused.contains("already has its submission"));
    assert_eq!(
        tools.handle().close_and_take().unwrap(),
        GroupSlotClosed::AlreadyTaken
    );
    assert_eq!(
        tools.handle().close_and_take().unwrap(),
        GroupSlotClosed::AlreadyClosed { submitted: true }
    );
}

#[tokio::test]
async fn close_refuses_late_tools_and_cloned_handles_do_not_reopen() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "proposal");
    let clone = tools.handle().clone();
    invalid_text(call(&tools, "SubmitProposal", json!({}), &fork).await);
    assert_eq!(
        clone.close_and_take().unwrap(),
        GroupSlotClosed::NoSubmission {
            invalid_attempts: 1
        }
    );
    let (_, input) = valid_case("SubmitProposal");
    let refused = execution_text(call(&tools, "SubmitProposal", input, &fork).await);
    assert!(refused.contains("closed"), "{refused}");
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Closed { submitted: false }
    );
    assert!(tools.handle().take().unwrap().is_none());
    assert_eq!(
        tools.handle().clone().close_and_take().unwrap(),
        GroupSlotClosed::AlreadyClosed { submitted: false }
    );
}

#[tokio::test]
async fn close_returns_a_stored_result_exactly_once() {
    let fork = Fork::new();
    let tools = tools_for(&fork, "audit");
    call(
        &tools,
        "SubmitAudit",
        json!({"faithful": true, "issues": []}),
        &fork,
    )
    .await
    .unwrap();
    let clone = tools.handle().clone();
    let GroupSlotClosed::Submitted(result) = clone.close_and_take().unwrap() else {
        panic!("submitted")
    };
    assert_eq!(result.tool(), GroupSubmissionToolName::SubmitAudit);
    assert!(tools.handle().take().unwrap().is_none());
    assert_eq!(
        tools.handle().close_and_take().unwrap(),
        GroupSlotClosed::AlreadyClosed { submitted: true }
    );
}

#[tokio::test]
async fn foreign_sessions_are_refused_without_consuming_or_counting() {
    let owner = Fork::new();
    let stranger = Fork::new();
    assert_ne!(owner.session_id(), stranger.session_id());
    let tools = tools_for(&owner, "floor");
    for _ in 0..5 {
        for input in [good_floor(), bad_floor()] {
            let refused = execution_text(call(&tools, "RequestFloor", input, &stranger).await);
            assert!(
                refused.contains("bound to another member call"),
                "{refused}"
            );
        }
    }
    assert_eq!(
        tools.handle().status().unwrap(),
        GroupSlotStatus::Open {
            invalid_attempts: 0
        }
    );
    call(&tools, "RequestFloor", good_floor(), &owner)
        .await
        .unwrap();
    assert_eq!(
        submitted(&tools).binding().fork_session_id(),
        owner.session_id()
    );
}

#[tokio::test]
async fn independent_calls_have_independent_slots() {
    let fork = Fork::new();
    let first = tools_for(&fork, "floor");
    let second = tools_for(&fork, "floor");
    call(&first, "PassTurn", json!({}), &fork).await.unwrap();
    for _ in 0..3 {
        invalid_text(call(&second, "RequestFloor", bad_floor(), &fork).await);
    }
    assert_eq!(
        second.handle().status().unwrap(),
        GroupSlotStatus::Exhausted
    );
    assert_eq!(
        first.handle().status().unwrap(),
        GroupSlotStatus::Submitted { taken: false }
    );
    let third = tools_for(&fork, "floor");
    call(&third, "RequestFloor", good_floor(), &fork)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn racing_alternative_tools_and_close_store_at_most_once_and_strand_nothing() {
    for round in 0..64 {
        let fork = Arc::new(Fork::new());
        let tools = Arc::new(tools_for(&fork, "speak"));
        let mut tasks = Vec::new();
        for index in 0..8 {
            let (fork, tools) = (Arc::clone(&fork), Arc::clone(&tools));
            tasks.push(tokio::spawn(async move {
                let (name, input) = if index % 2 == 0 {
                    ("PostMessage", json!({"content": format!("m{index}")}))
                } else {
                    ("PassTurn", json!({"reason": format!("p{index}")}))
                };
                call(&tools, name, input, &fork).await.is_ok()
            }));
        }
        let closer = {
            let handle = tools.handle().clone();
            tokio::spawn(async move {
                tokio::task::yield_now().await;
                handle.close_and_take().unwrap()
            })
        };
        let mut successes = 0;
        for task in tasks {
            successes += usize::from(task.await.unwrap());
        }
        let closed = closer.await.unwrap();
        assert!(successes <= 1, "round {round}: {successes} successes");
        let after = tools.handle().close_and_take().unwrap();
        match (successes, closed) {
            // Close ran first or between failures: nothing stored, nothing lost.
            (
                0,
                GroupSlotClosed::NoSubmission {
                    invalid_attempts: 0,
                },
            ) => {
                assert_eq!(after, GroupSlotClosed::AlreadyClosed { submitted: false });
            }
            // A success before close is returned by that close exactly once.
            (1, GroupSlotClosed::Submitted(_)) => {
                assert_eq!(after, GroupSlotClosed::AlreadyClosed { submitted: true });
            }
            (successes, closed) => {
                panic!("round {round}: {successes} successes but close saw {closed:?}")
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_invalid_attempts_exhaust_exactly_at_three() {
    for _ in 0..32 {
        let fork = Arc::new(Fork::new());
        let tools = Arc::new(tools_for(&fork, "floor"));
        let mut tasks = Vec::new();
        for _ in 0..6 {
            let (fork, tools) = (Arc::clone(&fork), Arc::clone(&tools));
            tasks.push(tokio::spawn(async move {
                match call(&tools, "RequestFloor", bad_floor(), &fork).await {
                    Err(ToolError::InvalidInput(_)) => 1,
                    Err(ToolError::Execution(_)) => 0,
                    other => panic!("unexpected {:?}", other.map(|output| text(&output))),
                }
            }));
        }
        let mut counted = 0;
        for task in tasks {
            counted += task.await.unwrap();
        }
        assert_eq!(counted, 3);
        assert_eq!(tools.handle().status().unwrap(), GroupSlotStatus::Exhausted);
    }
}
