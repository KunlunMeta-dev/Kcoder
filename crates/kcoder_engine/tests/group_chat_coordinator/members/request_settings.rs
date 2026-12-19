use super::*;
use kcoder_types::ReasoningEffort;

#[tokio::test]
async fn configured_reasoning_effort_reaches_every_phase_tool_attempt() {
    for effort in [
        None,
        Some(ReasoningEffort::Low),
        Some(ReasoningEffort::High),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let mut script = Script::new();
        script.phase(GroupPhase::Proposing);
        let mut coordinator = seed(temp.path(), &script);
        let start = script.started("configured-effort", "m1", Purpose::Proposal {});
        let (parent, requests) = engine_with(
            temp.path(),
            temp.path(),
            "configured-effort",
            [
                response("repair", "SubmitProposal", json!({}), true),
                response("submit", "SubmitProposal", proposal_input(), true),
            ],
            ToolRegistry::new(),
            Settings {
                model_reasoning_effort: effort.clone(),
                ..Settings::default()
            },
        );
        let GroupMemberAdmission::Ready(worker) = coordinator
            .admit_member(&parent, script.last(), 20, start, 64 * 1024)
            .unwrap()
        else {
            panic!("expected an admitted phase worker");
        };
        let result = worker.run(CancellationToken::new()).await;
        assert_eq!(result.outcome(), GroupCallOutcome::Submitted);
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for request in requests.iter() {
            assert_eq!(request.reasoning_effort, effort);
            assert!(request.suppress_debug_capture);
        }
        assert_eq!(
            parent.settings.read().unwrap().model_reasoning_effort,
            effort
        );
        assert!(parent.state.messages().is_empty());
    }
}
