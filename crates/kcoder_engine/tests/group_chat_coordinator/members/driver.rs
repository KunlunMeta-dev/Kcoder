use super::*;
use kcoder_types::group_chat::{GroupEvent as Event, GroupPhase as Phase};
use std::time::Duration;

const BALLOT_CANARY: &str = "private voting reason fixture";
const QUESTION_CANARY: &str = "side question canary for the recorder";
const ANSWER_CANARY: &str = "recorder answer canary for the user";
const SUMMARY_CANARY: &str = "bubble summary canary for the user";
const MINUTES_CANARY: &str = "minutes canary for the user";
/// A charter topic with this marker makes m2 rank against m1, so the vote ties.
const SPLIT_VOTE: &str = "SPLIT_VOTE";
/// A charter topic with this marker makes every item summary fail until the room has
/// resumed from a pause.
const RECORDER_DOWN: &str = "RECORDER_DOWN";
const RECORDER_REJECTS_THINKING: &str = "RECORDER_REJECTS_THINKING";
/// In the topic, makes every arbitration end without a submission.
const ARBITER_FAILS: &str = "ARBITER_FAILS";
/// In the topic, makes every deliberating member ask for the floor in every round.
const KEEP_TALKING: &str = "KEEP_TALKING";
const REVISE_PLAN: &str = "revise a reviewed draft";
const FULL_REPAIR: &str = "revise a reviewed draft after two invalid edits";
const PLAN_CONCLUSION: &str = "Adopt A: it is reversible and the vote settled the rest.";
const CONVERGENCE_REASON: &str = "Positions are clear; the vote can settle the rest.";
const SLOW_CHAIR_BALLOT: &str = "hold the chair ballot past the reporting target";
const WAIT_FOR_BALLOT: &str = "late ballot fixture: wait for the second response";
const ARBITER_RATIONALE: &str = "The tie is broken toward the reversible option.";

#[cfg(any(unix, windows))]
#[path = "driver/host.rs"]
mod host;

struct RoomProvider {
    session: std::path::PathBuf,
    room: GroupRoomId,
    member: GroupMemberId,
    saw_retry: Arc<Mutex<bool>>,
    hold: bool,
    permit_floor_bids: bool,
    retry_discussion: bool,
    observed_dispatch: Option<Arc<Mutex<Vec<GroupCallId>>>>,
}

impl Provider for RoomProvider {
    fn name(&self) -> &'static str {
        "room-script"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn supports_client_runtime_reconfiguration(&self) -> bool {
        false
    }

    fn stream_messages(&self, request: MessagesRequest) -> Result<ProviderStream, ApiErrorKind> {
        let mut reader = GroupProjectionReader::open(&self.session, self.room.clone()).unwrap();
        reader.refresh().unwrap();
        let projection = reader.projection();
        let call = projection
            .unresolved_calls()
            .find(|call| call.start.member_id == self.member)
            .unwrap();
        let room = projection.room().unwrap();
        assert_eq!(request.model, call.start.model_selection.model);
        assert!(request.suppress_debug_capture);
        if room.charter.topic.contains(RECORDER_REJECTS_THINKING) && self.member == member("m3") {
            assert_eq!(request.reasoning_effort, None);
            if request.prefer_direct_text {
                assert!(matches!(call.start.purpose, Purpose::MessageSummary { .. }));
                assert!(request.tools.is_empty());
                return Err(ApiErrorKind::Api {
                    error_type: "unsupported_parameter".into(),
                    message: "optional thinking switch is unavailable".into(),
                });
            }
        } else {
            assert!(!request.prefer_direct_text);
            assert_eq!(
                request.reasoning_effort,
                Some(kcoder_types::ReasoningEffort::Low)
            );
        }
        if let Some(observed) = &self.observed_dispatch {
            observed.lock().unwrap().push(call.start.call_id.clone());
        }
        let redirected = self.hold
            && request.messages.iter().any(|message| {
                serde_json::to_string(message)
                    .unwrap()
                    .contains("use-the-second-source")
            });
        if redirected {
            assert_eq!(
                self.member,
                member("m2"),
                "a peer received someone else's direction"
            );
            let has_plan = request.messages.iter().any(|message|
                matches!(message, kcoder_types::Message::User { content, .. } if content.iter().any(|block|
                    matches!(block, ContentBlock::ToolResult { tool_use_id, is_error: Some(false), .. } if tool_use_id == "work-plan"))));
            if !has_plan {
                assert!(
                    request
                        .tools
                        .iter()
                        .any(|tool| tool.name == "ReportWorkPlan")
                );
                let events = response(
                    "work-plan",
                    "ReportWorkPlan",
                    json!({"reply":"I will verify the source.", "answer":"The second source confirms it.", "steps":["Locate source","Verify the second source"], "current":2}),
                    true,
                );
                return Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))));
            }
            let mut proposal = proposal_input();
            proposal["title"] = json!("Second source checked");
            let events = response("redirected", "SubmitProposal", proposal, true);
            return Ok(Box::pin(futures::stream::iter(events.into_iter().map(Ok))));
        }
        if self.hold
            && !(self.permit_floor_bids && matches!(call.start.purpose, Purpose::FloorBid { .. }))
        {
            return Ok(Box::pin(futures::stream::pending()));
        }
        let rendered = serde_json::to_string(&request.messages).unwrap();
        if matches!(
            call.start.purpose,
            Purpose::Draft { .. } | Purpose::Audit { .. }
        ) && request.tools.iter().all(|tool| {
            matches!(
                tool.name.as_str(),
                "SubmitPlan" | "SubmitAudit" | "ReportWorkPlan"
            )
        }) && !rendered.contains("A user addressed you during this call")
        {
            assert_eq!(
                request.tools.len(),
                1,
                "a record-only review needs one submission"
            );
            assert!(matches!(
                request.tools[0].name.as_str(),
                "SubmitPlan" | "SubmitAudit"
            ));
        }
        if matches!(call.start.purpose, Purpose::Minutes {}) {
            let rows = request
                .messages
                .iter()
                .filter_map(|message| {
                    let kcoder_types::Message::User { content, .. } = message else {
                        return None;
                    };
                    content.iter().find_map(|block| {
                        let ContentBlock::Text { text } = block else {
                            return None;
                        };
                        serde_json::from_str::<Value>(text).ok()
                    })
                })
                .collect::<Vec<_>>();
            let previous = rows.iter().find(|row| row["kind"] == "previous_minutes");
            let covered = previous.map_or(0, |row| {
                assert_eq!(row["markdown"], MINUTES_CANARY);
                assert_eq!(row["consensus"], json!(["Clear scope"]));
                assert_eq!(row["openQuestions"], json!([]));
                row["coversThroughSequence"].as_u64().unwrap()
            });
            let fresh = rows
                .iter()
                .filter(|row| row["kind"] == "item_summary")
                .map(|row| row["sequence"].as_u64().unwrap())
                .collect::<Vec<_>>();
            assert!(!fresh.is_empty());
            assert!(fresh.iter().all(|sequence| *sequence > covered));
            assert!(fresh.windows(2).all(|pair| pair[0] < pair[1]));
        }
        if matches!(call.start.purpose, Purpose::ListDecisions {}) {
            assert!(rendered.contains("implementation changes require a request from the user"));
            assert!(rendered.contains("would change the requested deliverable"));
        }
        if !matches!(call.start.purpose, Purpose::ConsultAnswer { .. }) {
            assert!(
                !rendered.contains(QUESTION_CANARY),
                "a meeting call saw the consultation"
            );
            assert!(
                !rendered.contains(ANSWER_CANARY),
                "a meeting call saw a consultation answer"
            );
        }
        if !matches!(call.start.purpose, Purpose::Minutes {}) {
            assert!(
                !rendered.contains(SUMMARY_CANARY),
                "a member saw a bubble summary"
            );
        }
        if !matches!(call.start.purpose, Purpose::Minutes {}) {
            assert!(!rendered.contains(MINUTES_CANARY), "a call saw the minutes");
        }
        let text = match &call.start.purpose {
            Purpose::ConsultAnswer { question_sequence } => {
                assert!(rendered.contains(QUESTION_CANARY));
                let (_, asked) = projection
                    .consult_questions()
                    .find(|(seq, _)| seq == question_sequence)
                    .unwrap();
                if asked.question.ends_with(" for members") {
                    assert!(
                        asked.source_sequence.is_some(),
                        "missing source on durable question"
                    );
                    let reference = request
                        .messages
                        .iter()
                        .find_map(|message| {
                            let kcoder_types::Message::User { content, .. } = message else {
                                return None;
                            };
                            content.iter().find_map(|block| {
                                let ContentBlock::Text { text } = block else {
                                    return None;
                                };
                                let data: Value = serde_json::from_str(text).ok()?;
                                (data["kind"] == "referenced_meeting_item").then_some(data)
                            })
                        })
                        .expect("the targeted question must include the recorded submission");
                    assert_eq!(reference["sourceSequence"], asked.source_sequence.unwrap());
                    assert_eq!(reference["authoredByYou"], self.member == member("m2"));
                    assert!(
                        reference["submissionExcerpt"]
                            .as_str()
                            .unwrap()
                            .contains("Sample plan")
                    );
                }
                if self.member == member("m2")
                    && !rendered.contains("previous response had no visible answer")
                {
                    Some(String::new())
                } else {
                    Some(ANSWER_CANARY.to_owned())
                }
            }
            Purpose::MessageSummary { .. }
                if room.charter.topic.contains(RECORDER_DOWN)
                    && projection.last_resumed().is_none() =>
            {
                Some(" ".into())
            }
            Purpose::MessageSummary { .. } => Some(format!("{SUMMARY_CANARY}.")),
            Purpose::Minutes {} => Some(
                json!({
                    "direction": "Adopt the scoped plan",
                    "consensus": ["Clear scope"],
                    "openQuestions": [],
                    "markdown": MINUTES_CANARY,
                })
                .to_string(),
            ),
            _ => None,
        };
        if let Some(text) = text {
            assert!(request.tools.is_empty());
            let start = response("unused", "SubmitProposal", proposal_input(), true).remove(0);
            return Ok(Box::pin(futures::stream::iter([
                Ok(start),
                Ok(StreamEvent::ContentBlockStart {
                    index: 0,
                    content_block: ContentBlock::Text { text },
                }),
                Ok(StreamEvent::ContentBlockStop { index: 0 }),
                Ok(StreamEvent::MessageStop),
            ])));
        }
        let (tool, input) = match call.start.purpose {
            Purpose::Proposal {}
                if self.member == member("m3") && call.start.retry_of.is_none() =>
            {
                return Err(ApiErrorKind::Api {
                    error_type: "rate_limit_error".into(),
                    message: "try later".into(),
                });
            }
            Purpose::Proposal {}
                if self.member == member("m2") && call.start.retry_of.is_none() =>
            {
                let start = response("unused", "SubmitProposal", proposal_input(), true).remove(0);
                return Ok(Box::pin(futures::stream::iter([
                    Ok(start),
                    Ok(StreamEvent::MessageStop),
                ])));
            }
            Purpose::Proposal {} => {
                if self.member == member("m2") {
                    *self.saw_retry.lock().unwrap() = call.start.retry_of.is_some();
                }
                ("SubmitProposal", proposal_input())
            }
            Purpose::Review {} => {
                let mut proposals: Vec<_> = projection.proposals().collect();
                proposals.sort_by_key(|proposal| proposal.sequence);
                let reviews: Vec<_> = proposals.into_iter().enumerate()
                    .filter(|(_, proposal)| proposal.member_id != &self.member)
                    .map(|(i, _)| json!({"proposal": format!("Proposal {}", i + 1), "strengths": ["Clear scope"]}))
                    .collect();
                ("SubmitReview", json!({"reviews": reviews}))
            }
            Purpose::FloorBid { .. }
                if self.retry_discussion
                    && self.member == member("m1")
                    && call.start.retry_of.is_none() =>
            {
                return Err(ApiErrorKind::Api {
                    error_type: "rate_limit_error".into(),
                    message: "retry inside the original bid window".into(),
                });
            }
            Purpose::Speak { .. } if self.retry_discussion && call.start.retry_of.is_none() => {
                let start = response("unused", "PostMessage", json!({}), true).remove(0);
                return Ok(Box::pin(futures::stream::iter([
                    Ok(start),
                    Ok(StreamEvent::MessageStop),
                ])));
            }
            Purpose::FloorBid { .. }
                if projection
                    .charter(room.charter_revision)
                    .is_some_and(|charter| charter.charter.topic.contains(KEEP_TALKING)) =>
            {
                (
                    "RequestFloor",
                    json!({"tag":"add", "importance":3, "reason":"I have another point"}),
                )
            }
            Purpose::FloorBid { .. }
                if self.member == member("m1") && room.usage.discussion_messages == 0 =>
            {
                (
                    "RequestFloor",
                    json!({"tag":"add", "importance":3, "reason":"I can clarify the choice"}),
                )
            }
            Purpose::FloorBid { .. } => ("PassTurn", json!({})),
            Purpose::Speak { .. } => (
                "PostMessage",
                json!({"content":"Consider the smaller option."}),
            ),
            Purpose::ListDecisions {} => (
                "ProposeDecisions",
                json!({"decisions":[
                    {"question":"Which option?", "options":[{"label":"A"},{"label":"B"}]}
                ]}),
            ),
            Purpose::Ballot { .. } => {
                assert!(
                    !serde_json::to_string(&request.messages)
                        .unwrap()
                        .contains(BALLOT_CANARY)
                );
                let draft = &room.decisions[0].draft;
                let mut ranking: Vec<_> = draft
                    .options
                    .iter()
                    .map(|option| option.option_id.clone())
                    .collect();
                let split = projection
                    .charter(room.charter_revision)
                    .is_some_and(|charter| charter.charter.topic.contains(SPLIT_VOTE));
                if split && self.member == member("m2") {
                    ranking.reverse();
                }
                (
                    "SubmitBallot",
                    json!({"votes":[{
                        "decision":draft.decision_id, "ranking":ranking, "abstain":false, "reason":BALLOT_CANARY
                    }]}),
                )
            }
            Purpose::Audit { plan_version: 1 } if room.charter.topic.starts_with(REVISE_PLAN) => (
                "SubmitAudit",
                json!({"faithful":false,"issues":[{"problem":"Note the verification in the final paragraph."}]}),
            ),
            Purpose::Draft { plan_version: 2 } if room.charter.topic.starts_with(REVISE_PLAN) => {
                let revision = request
                    .messages
                    .iter()
                    .filter_map(|message| {
                        let Message::User { content, .. } = message else {
                            return None;
                        };
                        content.iter().find_map(|b| {
                            let ContentBlock::Text { text } = b else {
                                return None;
                            };
                            serde_json::from_str::<Value>(text).ok()
                        })
                    })
                    .find(|row| row["kind"] == "plan_revision")
                    .unwrap();
                let coverage = json!([{"decision":room.decisions[0].draft.decision_id,"section":"Accepted plan"}]);
                assert_eq!(revision["decisionCoverage"], coverage);
                let full = |note: &str| {
                    json!({
                        "markdown":format!("# Accepted plan\nImplement A. {note}"),
                        "decisionCoverage":coverage,
                        "conclusion":PLAN_CONCLUSION,
                        "actions":[{"step":"Implement A","verification":"The regression suite passes"}],
                    })
                };
                let tool = request
                    .tools
                    .iter()
                    .find(|t| t.name == "SubmitPlan")
                    .unwrap();
                let errors = request.messages.iter().filter(|m| matches!(m, Message::User{content,..} if
                    content.iter().any(|b| matches!(b,ContentBlock::ToolResult{is_error:Some(true),..})))).count();
                let input = if tool.input_schema["properties"].get("baseVersion").is_some() {
                    assert!(tool.description.contains("baseVersion=1"));
                    assert!(tool.input_schema["properties"].get("markdown").is_none());
                    if room.charter.topic != FULL_REPAIR {
                        json!({"baseVersion":1,"edits":[{"field":"markdown","old":"Implement A.","new":"Implement A. Verify A."}]})
                    } else if errors == 0 {
                        // A valid complete plan must still be rejected under the edit-only schema.
                        full("Unexpected bypass.")
                    } else {
                        assert_eq!(errors, 1);
                        // Matches exactly but fails validation of the reconstructed plan.
                        json!({"baseVersion":1,"edits":[{"field":"conclusion","old":PLAN_CONCLUSION,"new":""}]})
                    }
                } else {
                    assert_eq!(room.charter.topic, FULL_REPAIR);
                    assert_eq!(errors, 2);
                    assert!(rendered.contains("restored full schema"));
                    assert!(tool.input_schema["properties"].get("markdown").is_some());
                    assert!(!tool.description.contains("baseVersion="));
                    full("Verify A.")
                };
                ("SubmitPlan", input)
            }
            Purpose::Draft { .. } => {
                // Every draft is told to state assumptions, disagreements, checks and rollback.
                assert!(rendered.contains("plan_requirements"));
                assert!(rendered.contains("roll back"));
                (
                    "SubmitPlan",
                    json!({
                        "conclusion": PLAN_CONCLUSION,
                        "actions":[{"step":"Implement A", "verification":"The regression suite passes"}],
                        "markdown":"# Accepted plan\nImplement A.", "decisionCoverage":[
                            {"decision":room.decisions[0].draft.decision_id, "section":"Accepted plan"}
                        ]
                    }),
                )
            }
            Purpose::Audit { .. } => ("SubmitAudit", json!({"faithful":true,"issues":[]})),
            Purpose::Arbitrate {}
                if projection
                    .charter(room.charter_revision)
                    .is_some_and(|charter| charter.charter.topic.contains(ARBITER_FAILS)) =>
            {
                let start = response("unused", "SubmitArbitration", json!({}), true).remove(0);
                return Ok(Box::pin(futures::stream::iter([
                    Ok(start),
                    Ok(StreamEvent::MessageStop),
                ])));
            }
            Purpose::Arbitrate {} => {
                assert_eq!(self.member, room.author, "only the author arbitrates");
                assert!(
                    rendered.contains("ballots_revealed"),
                    "the arbiter sees the vote"
                );
                let resolutions: Vec<_> = room
                    .decisions
                    .iter()
                    .filter(|decision| {
                        decision
                            .tally
                            .as_ref()
                            .is_some_and(|tally| tally.suggested.is_none())
                    })
                    .map(|decision| {
                        json!({
                            "decision": decision.draft.decision_id,
                            "chosen": decision.draft.options[1].option_id,
                            "rationale": ARBITER_RATIONALE,
                        })
                    })
                    .collect();
                ("SubmitArbitration", json!({"resolutions": resolutions}))
            }
            Purpose::Converge { after_messages } => {
                assert_eq!(self.member, room.author, "only the host judges convergence");
                assert!(
                    rendered.contains("convergence_check"),
                    "the host is told what to judge"
                );
                if room.phase.permits_partial_check() {
                    assert!(after_messages > 0);
                    assert!(rendered.contains("parallel_convergence_check"));
                    if room.phase == Phase::Voting {
                        assert!(!rendered.contains(BALLOT_CANARY));
                    }
                } else {
                    assert!(after_messages >= 6);
                }
                (
                    "SubmitConvergence",
                    if room.phase == Phase::Voting && room.charter.topic == WAIT_FOR_BALLOT {
                        json!({"close": false, "reason": "Only one ballot has arrived. Wait for the second voter."})
                    } else {
                        json!({"close": true, "reason": CONVERGENCE_REASON})
                    },
                )
            }
            Purpose::ConsultAnswer { .. }
            | Purpose::MessageSummary { .. }
            | Purpose::Minutes {} => {
                unreachable!("record work answered above")
            }
            Purpose::RecorderAnswer { .. } => unreachable!("legacy calls must never be replayed"),
            Purpose::Summary {} => {
                assert_eq!(self.member, member("m3"));
                assert!(request.tools.is_empty());
                let rendered = serde_json::to_string(&request.messages).unwrap();
                assert!(rendered.contains("summary-dispatch-00"));
                assert!(rendered.contains("summary-dispatch-01"));
                assert!(!rendered.contains("summary-dispatch-02"));
                assert!(!rendered.contains("summary-dispatch-11"));
                assert!(!rendered.contains("Name m3"));
                let start = response("unused", "SubmitProposal", proposal_input(), true).remove(0);
                return Ok(Box::pin(futures::stream::iter([
                    Ok(start),
                    Ok(StreamEvent::ContentBlockStart {
                        index: 0,
                        content_block: ContentBlock::Text {
                            text: "Shared owned summary".into(),
                        },
                    }),
                    Ok(StreamEvent::ContentBlockStop { index: 0 }),
                    Ok(StreamEvent::MessageStop),
                ])));
            }
        };
        assert!(request.tools.iter().any(|item| item.name == tool));
        if tool == "SubmitBallot"
            && self.member == room.author
            && room.charter.topic == SLOW_CHAIR_BALLOT
        {
            let mut events = response("turn", tool, input, true).into_iter();
            return Ok(Box::pin(async_stream::stream! {
                yield Ok(events.next().unwrap());
                tokio::time::sleep(Duration::from_millis(1250)).await;
                for event in events { yield Ok(event); }
            }));
        }
        if tool == "SubmitBallot"
            && self.member == member("m2")
            && room.charter.topic.starts_with("late ballot fixture")
        {
            let session = self.session.clone();
            let id = self.room.clone();
            let wait_for_judgment = room.charter.topic == WAIT_FOR_BALLOT;
            let mut events = response("turn", tool, input, true).into_iter();
            return Ok(Box::pin(async_stream::stream! {
                yield Ok(events.next().unwrap());
                loop {
                    let advanced = {
                        let mut reader = GroupProjectionReader::open(&session, id.clone()).unwrap();
                        reader.refresh().unwrap();
                        reader.projection().room().unwrap().phase != Phase::Voting ||
                            (wait_for_judgment && reader.projection().calls().any(|call|
                                call.start.snapshot.phase == Phase::Voting && call.settlement.as_ref().is_some_and(|end|
                                    matches!(&end.settled.submission, Some(AcceptedSubmission::ConvergenceJudged(j)) if !j.close))))
                    };
                    if advanced { break; }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                for event in events { yield Ok(event); }
            }));
        }
        Ok(Box::pin(futures::stream::iter(
            response(
                &format!("turn-{}", request.messages.len()),
                tool,
                input,
                true,
            )
            .into_iter()
            .map(Ok),
        )))
    }
}

fn room_driver(path: &Path, tokens: u64) -> GroupRoomDriver {
    let mut configuration = configuration(room_id().as_str());
    configuration.budget.total_tokens = Some(tokens);
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    let mut log = GroupEventLog::create(path).unwrap();
    committed(
        log.append(
            &GroupAppendRequest::for_event(0, 1, Event::RoomCreated(configuration)).unwrap(),
        )
        .unwrap(),
    );
    let ballots = GroupBallotCoordinator::create(path, room_id()).unwrap();
    GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap()
}

fn room_engines(
    path: &Path,
    hold: bool,
) -> (
    std::collections::BTreeMap<GroupMemberId, QueryEngine>,
    Arc<Mutex<bool>>,
) {
    room_engines_for_workspace(path, path, room_id(), hold)
}

fn room_engines_for_workspace(
    path: &Path,
    workspace: &Path,
    room: GroupRoomId,
    hold: bool,
) -> (
    std::collections::BTreeMap<GroupMemberId, QueryEngine>,
    Arc<Mutex<bool>>,
) {
    room_engines_with_dispatch_witness(path, workspace, room, hold, false, false, None)
}

fn room_engines_with_dispatch_witness(
    path: &Path,
    workspace: &Path,
    room: GroupRoomId,
    hold: bool,
    permit_floor_bids: bool,
    retry_discussion: bool,
    observed_dispatch: Option<Arc<Mutex<Vec<GroupCallId>>>>,
) -> (
    std::collections::BTreeMap<GroupMemberId, QueryEngine>,
    Arc<Mutex<bool>>,
) {
    let saw_retry = Arc::new(Mutex::new(false));
    let engines = ["m1", "m2", "m3"]
        .into_iter()
        .map(|id| {
            let provider = Arc::new(RoomProvider {
                session: path.to_owned(),
                room: room.clone(),
                member: member(id),
                saw_retry: Arc::clone(&saw_retry),
                hold,
                permit_floor_bids,
                retry_discussion,
                observed_dispatch: observed_dispatch.clone(),
            });
            let settings = Settings {
                active_provider: Some("provider-a".into()),
                model: format!("model-{id}"),
                model_reasoning_effort: Some(kcoder_types::ReasoningEffort::Low),
                ..Settings::default()
            };
            let engine = QueryEngine::new(
                provider,
                AppState::new(workspace),
                ToolRegistry::new(),
                PermissionEngine::from_settings(&settings),
                settings,
                MemoryManager::global_only(MemoryStore::empty()),
                SkillRegistry::load_project_only(workspace).unwrap(),
                Arc::new(DenyAllUserQuestioner),
                workspace.to_owned(),
            );
            (member(id), engine)
        })
        .collect();
    (engines, saw_retry)
}

#[tokio::test]
async fn driver_runs_real_room_from_start_to_finalization() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 2_000_000);
    let (engines, saw_retry) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    let mut sealed_before_reveal = false;
    let mut confirmed_decisions = false;
    let mut edited_decision = false;
    let mut resolved = false;
    let mut visited = std::collections::BTreeSet::new();
    for _ in 0..150 {
        let projection = driver.projection();
        let room = projection.room().unwrap();
        let phase = room.phase;
        visited.insert(format!("{phase:?}"));
        let sequence = projection.applied_through();
        if room.paused.is_some() {
            panic!("unexpected pause in {phase:?}: {:?}", room.paused);
        }
        if phase == Phase::Voting
            && let Some(round) = projection.open_voting()
            && !round.receipts.is_empty()
        {
            let mut log = GroupEventLogReader::open(temp.path()).unwrap();
            let page = log.read_after(0, MAX_GROUP_LOG_PAGE_ROWS).unwrap();
            assert!(page.rows.iter().all(|row| {
                !serde_json::to_string(row.envelope())
                    .unwrap()
                    .contains(BALLOT_CANARY)
            }));
            sealed_before_reveal = true;
        }
        if phase == Phase::ListingDecisions && !room.decisions.is_empty() && !confirmed_decisions {
            assert!(matches!(
                read_phase_progress(projection).unwrap().work,
                GroupPhaseWork::DecisionConfirmation(_)
            ));
            if !edited_decision {
                let original = &room.decisions[0].draft;
                let decision = DecisionRevisionRef {
                    decision_id: original.decision_id.clone(),
                    option_revision: original.option_revision,
                };
                let mut options: Vec<_> = original
                    .options
                    .iter()
                    .map(|option| kcoder_types::group_chat::DecisionOptionEdit {
                        option_id: Some(option.option_id.clone()),
                        label: option.label.clone(),
                        detail: option.detail.clone(),
                    })
                    .collect();
                options.push(kcoder_types::group_chat::DecisionOptionEdit {
                    option_id: None,
                    label: "C".into(),
                    detail: String::new(),
                });
                committed(
                    driver
                        .command(
                            sequence,
                            sequence + 100,
                            GroupRoomCommand::EditDecision {
                                decision: decision.clone(),
                                question: "Which recovery approach?".into(),
                                options,
                            },
                        )
                        .unwrap(),
                );
                assert!(
                    driver
                        .command(
                            sequence + 1,
                            sequence + 101,
                            GroupRoomCommand::ConfirmDecisions(vec![decision])
                        )
                        .is_err()
                );
                edited_decision = true;
                continue;
            }
            let decisions = room
                .decisions
                .iter()
                .map(|decision| DecisionRevisionRef {
                    decision_id: decision.draft.decision_id.clone(),
                    option_revision: decision.draft.option_revision,
                })
                .collect();
            committed(
                driver
                    .command(
                        sequence,
                        sequence + 100,
                        GroupRoomCommand::ConfirmDecisions(decisions),
                    )
                    .unwrap(),
            );
            confirmed_decisions = true;
            continue;
        }
        if phase == Phase::UserResolving && !resolved {
            let decision = &room.decisions[0];
            assert!(decision.tally.is_some());
            let command = GroupRoomCommand::ResolveDecision {
                decision_id: decision.draft.decision_id.clone(),
                option_revision: decision.draft.option_revision,
                chosen: decision.draft.options[0].option_id.clone(),
                rationale: Some("Choose A.".into()),
            };
            committed(driver.command(sequence, sequence + 100, command).unwrap());
            resolved = true;
            continue;
        }
        if phase == Phase::AwaitingFinal {
            let plan_version = room.plan.as_ref().unwrap().version;
            committed(
                driver
                    .command(
                        sequence,
                        sequence + 100,
                        GroupRoomCommand::EditPlan {
                            plan_version,
                            markdown: "# Final recovery plan\nAdd a verification step.".into(),
                        },
                    )
                    .unwrap(),
            );
            let edited = driver.projection().room().unwrap().plan.as_ref().unwrap();
            assert_eq!(edited.version, plan_version + 1);
            assert!(edited.edited_by_user_after_audit);
            assert!(edited.audits.is_empty());
            committed(
                driver
                    .command(
                        sequence + 1,
                        sequence + 101,
                        GroupRoomCommand::Finalize {
                            plan_version: plan_version + 1,
                            baseline_changed: true,
                        },
                    )
                    .unwrap(),
            );
            break;
        }
        match driver.step(sequence + 100, |id| engines.get(id)).unwrap() {
            GroupDriverStep::Progress => {}
            GroupDriverStep::Idle { wake_at } => {
                tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                    .await
                    .unwrap_or_else(|_| panic!("room stalled at {phase:?}"));
            }
        }
    }
    assert_eq!(driver.projection().room().unwrap().phase, Phase::Finalized);
    assert!(
        sealed_before_reveal
            && edited_decision
            && confirmed_decisions
            && resolved
            && *saw_retry.lock().unwrap()
    );
    assert_eq!(visited.len(), 10);
    assert_eq!(driver.projection().unresolved_calls().count(), 0);
    assert!(driver.projection().calls().any(|call| {
        call.start.retry_of.as_ref().is_some_and(|previous| {
            driver
                .projection()
                .call(previous)
                .unwrap()
                .settlement
                .as_ref()
                .is_some_and(|end| {
                    end.settled.outcome == GroupCallOutcome::RateLimited
                        && end.settled.response_effect == Some(GroupResponseEffect::NotCounted)
                })
        })
    }));
    assert_eq!(
        driver
            .projection()
            .room()
            .unwrap()
            .usage
            .discussion_messages,
        1
    );
    assert!(
        driver
            .projection()
            .calls()
            .any(|call| call.settlement.as_ref().is_some_and(|end| {
                end.settled.outcome == GroupCallOutcome::NoSubmission
                    && end.settled.response_effect == Some(GroupResponseEffect::NotCounted)
            }))
    );
    drop(driver);
    let mut reopened = reopen(temp.path());
    reopened.refresh().unwrap();
    assert_eq!(
        reopened.projection().room().unwrap().phase,
        Phase::Finalized
    );
    assert_eq!(reopened.projection().unresolved_calls().count(), 0);
}

#[tokio::test]
async fn budget_pauses_before_a_provider_call_and_can_resume_after_extension() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 100);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    assert_eq!(
        driver.step(2, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(
        driver.step(3, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(
        driver.projection().room().unwrap().paused,
        Some(PauseReason::BudgetReached)
    );
    assert_eq!(driver.projection().calls().count(), 0);
    let sequence = driver.projection().applied_through();
    let seq = committed(
        driver
            .command(
                sequence,
                4,
                GroupRoomCommand::ExtendBudget {
                    discussion_messages: 0,
                    total_tokens: 100_000,
                },
            )
            .unwrap(),
    )
    .identity
    .sequence();
    committed(driver.command(seq, 5, GroupRoomCommand::Resume).unwrap());
    assert_eq!(
        driver.step(6, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(driver.projection().unresolved_calls().count(), 1);
    driver
        .drain_workers(GroupCallCancelReason::RoomPaused)
        .await;
    assert_eq!(
        driver.step(7, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    assert_eq!(driver.projection().unresolved_calls().count(), 0);
}

#[tokio::test]
async fn the_configured_output_budget_is_reserved_before_recording_a_call() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 20_000);
    let (engine, requests) = engine_with(
        temp.path(),
        temp.path(),
        "unstarted",
        std::iter::empty::<Vec<StreamEvent>>(),
        ToolRegistry::new(),
        Settings {
            max_tokens: Some(32_768),
            ..Settings::default()
        },
    );
    let engines = std::collections::BTreeMap::from([(member("m1"), engine)]);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    let _ = driver.step(2, |id| engines.get(id)).unwrap();
    let _ = driver.step(3, |id| engines.get(id)).unwrap();
    assert_eq!(
        driver.projection().room().unwrap().paused,
        Some(PauseReason::BudgetReached)
    );
    assert_eq!(
        driver.projection().calls().count(),
        0,
        "no durable call may claim a smaller phase reservation"
    );
    assert!(requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_recorder_without_enough_output_budget_pauses_instead_of_waiting_forever() {
    let temp = tempfile::tempdir().unwrap();
    let mut configuration = configuration(room_id().as_str());
    configuration.budget.total_tokens = Some(500);
    configuration.members[2].role = Some(GroupRole::Recorder);
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    script.ok(Event::RoomCreated(configuration));
    script.phase(Phase::Drafting);
    script.start(
        "plan-before-record",
        "m1",
        Purpose::Draft { plan_version: 1 },
    );
    script.submit("plan-before-record", plan_submission(1, 'a'));
    script.phase(Phase::AwaitingFinal);
    let calls_before = script.projection.calls().count();
    let coordinator = seed(temp.path(), &script);
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(coordinator, ballots).unwrap();
    let (engines, _) = room_engines(temp.path(), false);
    let _ = driver
        .step(script.last() + 10, |id| engines.get(id))
        .unwrap();
    assert_eq!(
        driver.projection().room().unwrap().paused,
        Some(PauseReason::BudgetReached)
    );
    assert_eq!(driver.projection().calls().count(), calls_before);
}

#[tokio::test]
async fn provider_concurrency_and_pause_are_scoped_to_the_rooms_live_workers() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 2_000_000);
    let (engines, _) = room_engines(temp.path(), true);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    for timestamp in 2..5 {
        assert_eq!(
            driver.step(timestamp, |id| engines.get(id)).unwrap(),
            GroupDriverStep::Progress
        );
    }
    assert!(matches!(
        driver.step(5, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Idle { .. }
    ));
    assert_eq!(driver.projection().unresolved_calls().count(), 2);

    let sequence = driver.projection().applied_through();
    committed(
        driver
            .command(sequence, 6, GroupRoomCommand::Pause)
            .unwrap(),
    );
    for timestamp in 7..12 {
        if driver.projection().unresolved_calls().next().is_none() {
            break;
        }
        if let GroupDriverStep::Idle { .. } = driver.step(timestamp, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(Duration::from_secs(2), driver.wait(None))
                .await
                .expect("the paused room must drain its owned workers");
        }
    }
    assert_eq!(driver.projection().calls().count(), 2);
    assert_eq!(driver.projection().unresolved_calls().count(), 0);
    for call in driver.projection().calls() {
        let end = &call.settlement.as_ref().unwrap().settled;
        assert_eq!(end.outcome, GroupCallOutcome::Cancelled);
        assert_eq!(end.cancel_reason, Some(GroupCallCancelReason::RoomPaused));
        assert_eq!(end.response_effect, Some(GroupResponseEffect::NotCounted));
    }
}

#[tokio::test]
async fn live_direction_replaces_only_the_mentioned_members_pending_response() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 2_000_000);
    let dispatches = Arc::new(Mutex::new(Vec::new()));
    let (engines, _) = room_engines_with_dispatch_witness(
        temp.path(),
        temp.path(),
        room_id(),
        true,
        false,
        false,
        Some(dispatches.clone()),
    );
    driver.request_progression(1, Trigger::UserStart).unwrap();
    for timestamp in 2..5 {
        let _ = driver.step(timestamp, |id| engines.get(id)).unwrap();
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while dispatches.lock().unwrap().len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("two provider streams opened");
    let mut instruction = user_message("redirect-2", "use-the-second-source");
    instruction.mentions = vec![member("m2")];
    instruction.interrupt = false;
    let tail = driver.projection().applied_through();
    let _ = driver.send(tail, 8, instruction.clone()).unwrap();
    let _ = driver.send(tail, 9, instruction).unwrap();
    for timestamp in 10..32 {
        if driver
            .projection()
            .calls()
            .any(|c| c.start.member_id == member("m2") && c.is_settled())
        {
            break;
        }
        if let GroupDriverStep::Idle { .. } = driver.step(timestamp, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(Duration::from_secs(4), driver.wait(None))
                .await
                .expect("independent response");
        }
    }
    let calls = driver.projection();
    let target = calls
        .calls()
        .find(|c| c.start.member_id == member("m2"))
        .unwrap();
    let settled = &target.settlement.as_ref().unwrap().settled;
    assert!(
        serde_json::to_string(&settled.submission)
            .unwrap()
            .contains("Second source checked")
    );
    assert!(
        calls
            .calls()
            .any(|c| c.start.member_id == member("m1") && !c.is_settled())
    );
    let seen = dispatches.lock().unwrap();
    assert_eq!(
        seen.iter()
            .filter(|id| **id == target.start.call_id)
            .count(),
        3
    );
    let page = GroupEventLogReader::open(temp.path())
        .unwrap()
        .read_after(0, MAX_GROUP_LOG_PAGE_ROWS)
        .unwrap();
    assert!(page.rows.iter().any(
        |row| matches!(row.envelope().known_event(), Some(Event::CallActivity(work))
        if work.call_id == target.start.call_id && work.instruction_sequence.is_some()
        && work.plan.get(work.step).map(String::as_str) == Some("Verify the second source")
        && work.caption.as_deref() == Some("I will verify the source.")
        && work.direct_answer.as_deref() == Some("The second source confirms it."))
    ));
    assert_eq!(
        calls
            .messages_after(tail)
            .filter(|m| matches!(m, kcoder_state::group_chat::GroupMessage::User(_)))
            .count(),
        1
    );
}

#[tokio::test]
async fn removing_one_member_does_not_cancel_another_live_call() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 2_000_000);
    let (engines, _) = room_engines(temp.path(), true);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    for timestamp in 2..5 {
        assert_eq!(
            driver.step(timestamp, |id| engines.get(id)).unwrap(),
            GroupDriverStep::Progress
        );
    }
    let calls = driver
        .projection()
        .unresolved_calls()
        .map(|call| (call.start.call_id.clone(), call.start.member_id.clone()))
        .collect::<Vec<_>>();
    assert_eq!(calls.len(), 2);
    let (removed_call, removed) = &calls[0];
    let (peer_call, _) = &calls[1];
    committed(
        driver
            .command(
                driver.projection().applied_through(),
                5,
                GroupRoomCommand::RemoveMember(removed.clone()),
            )
            .unwrap(),
    );
    for timestamp in 6..16 {
        if driver
            .projection()
            .call(removed_call)
            .unwrap()
            .settlement
            .is_some()
        {
            break;
        }
        if let GroupDriverStep::Idle { .. } = driver.step(timestamp, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(Duration::from_secs(2), driver.wait(None))
                .await
                .expect("the removed member must drain independently of its peer");
        }
    }
    let projection = driver.projection();
    assert_eq!(
        projection
            .call(removed_call)
            .unwrap()
            .settlement
            .as_ref()
            .unwrap()
            .settled
            .cancel_reason,
        Some(GroupCallCancelReason::MemberRemoved)
    );
    assert!(projection.call(peer_call).unwrap().settlement.is_none());
    assert!(projection.room().unwrap().paused.is_none());
    committed(
        driver
            .command(projection.applied_through(), 16, GroupRoomCommand::Pause)
            .unwrap(),
    );
    for timestamp in 17..28 {
        if driver.projection().unresolved_calls().next().is_none() {
            break;
        }
        if let GroupDriverStep::Idle { .. } = driver.step(timestamp, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(Duration::from_secs(2), driver.wait(None))
                .await
                .expect("the remaining paused member must drain");
        }
    }
    assert_eq!(driver.projection().unresolved_calls().count(), 0);
}

#[tokio::test]
async fn driver_can_advance_the_queue_without_dispatching_to_a_previous_passer() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(Phase::Proposing);
    script.phase(Phase::Reviewing);
    script.phase(Phase::Discussing);
    script.ok(Event::BidsCleared(BidsCleared {
        bid_generation: 2,
        reason: BidsClearReason::PhaseChanged,
    }));
    let bid = script.bid();
    script.call("first-bid", "m1", bid.clone(), bid_request());
    script.call("explicit-pass", "m2", bid.clone(), pass());
    script.call("waiting-bid", "m3", bid, bid_request());
    script.speak("first-message", "first-token", "m1");
    let second_round = script.bid();
    let coordinator = seed(temp.path(), &script);
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(coordinator, ballots).unwrap();
    let (engines, _) = room_engines(temp.path(), false);

    for at_ms in 100..135 {
        let step = driver.step(at_ms, |id| engines.get(id)).unwrap();
        if driver
            .projection()
            .room()
            .unwrap()
            .usage
            .discussion_messages
            == 2
        {
            break;
        }
        if let GroupDriverStep::Idle { wake_at } = step {
            tokio::time::timeout(Duration::from_secs(3), driver.wait(wake_at))
                .await
                .unwrap();
        }
    }

    let projection = driver.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.usage.discussion_messages, 2);
    assert_eq!(room.members[2].speak_count, 1);
    let asked: Vec<_> = projection
        .calls()
        .filter(|call| call.start.purpose == second_round)
        .map(|call| &call.start.member_id)
        .collect();
    assert_eq!(asked, vec![&member("m1")]);
}

#[test]
fn restoration_does_not_reapply_a_historical_authentication_failure() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(GroupPhase::Proposing);
    script.phase(GroupPhase::Reviewing);
    script.phase(GroupPhase::Discussing);
    let floor = &script.projection.room().unwrap().floor;
    let round_sequence = floor.round_sequence;
    let bid_generation = floor.bid_generation;
    script.start(
        "auth-failed",
        "m1",
        Purpose::FloorBid {
            round_sequence,
            bid_generation,
        },
    );
    let mut failure = script.ended("auth-failed", GroupCallOutcome::ProviderError);
    failure.provider_failure = Some(kcoder_types::ProviderFailureCategory::AuthenticationError);
    failure.response_effect = Some(GroupResponseEffect::NotCounted);
    script.ok(Event::CallSettled(failure));
    script.ok(offline("m1"));
    let coordinator = seed(temp.path(), &script);
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(coordinator, ballots).unwrap();
    let restored = committed(
        driver
            .command(
                script.last(),
                40,
                GroupRoomCommand::RestoreMember(member("m1")),
            )
            .unwrap(),
    );
    let sequence = restored.identity.sequence();
    assert_eq!(
        driver.projection().member_restored_at(&member("m1")),
        Some(sequence)
    );
    assert_eq!(
        driver.step(41, |_| None).unwrap(),
        GroupDriverStep::Progress
    );
    let room = driver.projection().room().unwrap();
    assert_eq!(room.members[0].status, MemberStatus::Online {});
    assert_eq!(room.members[0].missed_responses, 0);
}

#[test]
fn manual_discussion_closes_at_its_bound_without_dispatching_an_automatic_judgment() {
    use kcoder_engine::group_chat::convergence::convergence_view;
    let mut script = Script {
        projection: GroupProjection::new(room_id()),
        rows: Vec::new(),
    };
    let mut config = configuration(ROOM);
    config.budget.discussion_messages = None;
    config.policy.auto_adopt_decisions = false;
    script.ok(Event::RoomCreated(config));
    script.phase(Phase::Discussing);
    let limit = 3 * convergence_view(&script.projection).unwrap().interval;
    for turn in 1..=limit {
        script.speak(&format!("call-{turn}"), &format!("token-{turn}"), "m1");
        let view = convergence_view(&script.projection).unwrap();
        assert!(!view.due);
        assert_eq!(view.close, turn == limit);
    }
}

#[test]
fn question_is_scoped_to_its_discussion_and_plain_reply_clears_it() {
    let mut script = discussing();
    for idx in 1..=2 {
        let floor = format!("question-{idx}");
        script.grant(&floor, "m1");
        script.call(
            &format!("call-{idx}"),
            "m1",
            Purpose::Speak {
                floor_token: token(&floor),
            },
            AcceptedSubmission::MemberMessage(speech(true, &[])),
        );
        assert!(script.projection.pending_user_question().is_some());
        if idx == 1 {
            script.ok(Event::UserMessage(user_message(
                "reply",
                "Use the public sources.",
            )));
            assert!(script.projection.pending_user_question().is_none());
        }
    }
    script.phase(Phase::ListingDecisions);
    script.phase(Phase::Discussing);
    assert!(script.projection.pending_user_question().is_none());
}

#[tokio::test]
async fn reopened_discussion_with_exhausted_bids_advances_without_reissuing_calls() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(Phase::Proposing);
    script.phase(Phase::Reviewing);
    script.phase(Phase::Discussing);
    script.ok(Event::BidsCleared(BidsCleared {
        bid_generation: 2,
        reason: BidsClearReason::PhaseChanged,
    }));
    let purpose = script.bid();
    for id in ["m1", "m2", "m3"] {
        script.start(id, id, purpose.clone());
        script.ok(Event::CallSettled(
            script.ended(id, GroupCallOutcome::Timeout),
        ));
    }
    script.ok(Event::Paused(Paused {
        reason: PauseReason::InsufficientResults,
    }));
    let coordinator = seed(temp.path(), &script);
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(coordinator, ballots).unwrap();
    committed(
        driver
            .command(script.last(), 100, GroupRoomCommand::Resume)
            .unwrap(),
    );
    for timestamp in 101..110 {
        let _ = driver.step(timestamp, |_| None).unwrap();
        if driver.projection().room().unwrap().phase == Phase::ListingDecisions {
            break;
        }
    }
    let projection = driver.projection();
    assert_eq!(projection.room().unwrap().phase, Phase::ListingDecisions);
    assert!(projection.room().unwrap().paused.is_none());
    assert_eq!(
        projection
            .calls()
            .filter(|call| call.start.purpose == purpose)
            .count(),
        3
    );
}

#[tokio::test]
async fn a_reopened_discussion_retries_cancelled_bids_after_an_explicit_resume() {
    for reason in [
        GroupCallCancelReason::RoomPaused,
        GroupCallCancelReason::HostRestarted,
    ] {
        let temp = tempfile::tempdir().unwrap();
        let mut script = Script::new();
        script.phase(Phase::Proposing);
        script.phase(Phase::Reviewing);
        script.phase(Phase::Discussing);
        script.ok(Event::BidsCleared(BidsCleared {
            bid_generation: 2,
            reason: BidsClearReason::PhaseChanged,
        }));
        let floor = &script.projection.room().unwrap().floor;
        let purpose = Purpose::FloorBid {
            round_sequence: floor.round_sequence,
            bid_generation: floor.bid_generation,
        };
        for id in ["m1", "m2"] {
            script.start(id, id, purpose.clone());
        }
        script.ok(Event::Paused(Paused {
            reason: PauseReason::User,
        }));
        for id in ["m1", "m2"] {
            let mut settled = script.ended(id, GroupCallOutcome::Cancelled);
            settled.cancel_reason = Some(reason);
            settled.response_effect = Some(GroupResponseEffect::NotCounted);
            script.ok(Event::CallSettled(settled));
        }
        let coordinator = seed(temp.path(), &script);
        let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
        // No prior in-memory retry deadlines survive opening a new driver.
        let mut driver = GroupRoomDriver::new(coordinator, ballots).unwrap();
        let (engines, _) = room_engines(temp.path(), true);
        committed(
            driver
                .command(script.last(), 100, GroupRoomCommand::Resume)
                .unwrap(),
        );
        for at_ms in 101..113 {
            let _ = driver.step(at_ms, |id| engines.get(id)).unwrap();
            if driver.projection().unresolved_calls().count() == 2 {
                break;
            }
        }
        let projection = driver.projection();
        assert_eq!(projection.unresolved_calls().count(), 2);
        for call in projection.unresolved_calls() {
            assert_eq!(call.start.purpose, purpose);
            assert_eq!(
                call.start.retry_of,
                Some(GroupCallId::new(call.start.member_id.as_str()))
            );
        }
        assert!(projection.room().unwrap().paused.is_none());
        committed(
            driver
                .command(projection.applied_through(), 114, GroupRoomCommand::Pause)
                .unwrap(),
        );
        for at_ms in 115..131 {
            let _ = driver.step(at_ms, |id| engines.get(id)).unwrap();
            tokio::task::yield_now().await;
            if driver.projection().unresolved_calls().next().is_none() {
                break;
            }
        }
        assert_eq!(driver.projection().unresolved_calls().count(), 0);
    }
}

#[tokio::test]
async fn author_handoff_cancels_the_previous_call_before_starting_the_replacement() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path();
    let mut script = Script::new();
    script.phase(Phase::Proposing);
    script.phase(Phase::Reviewing);
    script.phase(Phase::Discussing);
    script.phase(Phase::ListingDecisions);
    let coordinator = seed(path, &script);
    let mut driver = GroupRoomDriver::new(
        coordinator,
        GroupBallotCoordinator::create(path, room_id()).unwrap(),
    )
    .unwrap();
    let (mut engines, _) = room_engines(path, true);
    let (mut ready, _) = room_engines(path, false);
    engines.insert(member("m2"), ready.remove(&member("m2")).unwrap());

    assert_eq!(
        driver.step(50, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Progress
    );
    let old = driver.projection().unresolved_calls().next().unwrap();
    assert_eq!(old.start.member_id, member("m1"));
    let old = old.start.call_id.clone();
    let before = driver.projection().applied_through();
    let handoff = committed(
        driver
            .command(before, 51, GroupRoomCommand::SetAuthor(member("m2")))
            .unwrap(),
    )
    .identity
    .sequence();
    assert!(
        driver
            .command(before, 52, GroupRoomCommand::SetAuthor(member("m3")))
            .is_err()
    );

    for at in 53..64 {
        if driver.projection().room().unwrap().decisions.len() == 1 {
            break;
        }
        if let GroupDriverStep::Idle { wake_at } = driver.step(at, |id| engines.get(id)).unwrap() {
            tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                .await
                .unwrap();
        }
    }
    let projection = driver.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.author, member("m2"));
    assert_eq!(room.decisions.len(), 1);
    let old = projection.call(&old).unwrap().settlement.as_ref().unwrap();
    assert_eq!(old.sequence, handoff + 1);
    assert_eq!(
        old.settled.cancel_reason,
        Some(GroupCallCancelReason::AuthorChanged)
    );
    assert_eq!(
        old.settled.response_effect,
        Some(GroupResponseEffect::NotCounted)
    );
    let replacement = projection
        .calls()
        .find(|item| item.start.member_id == member("m2"))
        .unwrap();
    assert!(replacement.started_sequence > old.sequence);
    assert_eq!(
        replacement.settlement.as_ref().unwrap().settled.outcome,
        GroupCallOutcome::Submitted
    );
    let decisions = room.decisions.clone();
    committed(
        driver
            .command(
                projection.applied_through(),
                64,
                GroupRoomCommand::SetAuthor(member("m3")),
            )
            .unwrap(),
    );
    assert_eq!(driver.projection().room().unwrap().decisions, decisions);
    assert_eq!(driver.projection().unresolved_calls().count(), 0);
}

#[tokio::test]
async fn driver_summarizes_the_old_prefix_once_using_the_largest_online_window() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(Phase::Proposing);
    let mut change = script.next_phase(Phase::Discussing);
    change.reason = kcoder_types::group_chat::PhaseChangeReason::Skipped;
    script.ok(Event::PhaseChanged(change));
    let sequences: Vec<_> = (0..12)
        .map(|index| {
            script.ok(Event::UserMessage(user_message(
                &format!("summary-message-{index}"),
                &format!(
                    "summary-dispatch-{index:02} {}",
                    "Earlier discussion evidence. ".repeat(48)
                ),
            )))
        })
        .collect();
    let mut log = GroupEventLog::create(temp.path()).unwrap();
    for row in &script.rows {
        committed(
            log.append(&GroupAppendRequest::new(row.sequence() - 1, row).unwrap())
                .unwrap(),
        );
    }
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap();
    let (engines, _) = room_engines(temp.path(), false);
    for (id, window) in [("m1", 4096), ("m2", 8192), ("m3", 16384)] {
        engines[&member(id)]
            .settings
            .write()
            .unwrap()
            .context_window_tokens = Some(window);
    }

    for tick in 0..8 {
        let step = driver.step(1000 + tick, |id| engines.get(id)).unwrap();
        if let GroupDriverStep::Idle { wake_at } = step {
            tokio::time::timeout(std::time::Duration::from_secs(1), driver.wait(wake_at))
                .await
                .unwrap();
        }
        if driver.projection().summaries().count() == 1 {
            break;
        }
    }
    let projection = driver.projection();
    let summaries: Vec<_> = projection.summaries().collect();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0].member_id, &member("m3"));
    assert_eq!(summaries[0].content.covers_from_sequence, sequences[0]);
    assert_eq!(summaries[0].content.covers_through_sequence, sequences[1]);
    assert_eq!(summaries[0].content.markdown, "Shared owned summary");
    assert_eq!(projection.messages().count(), 12);
    let _ = driver.step(1100, |id| engines.get(id)).unwrap();
    assert_eq!(
        driver
            .projection()
            .calls()
            .filter(|call| matches!(call.start.purpose, Purpose::Summary {}))
            .count(),
        1
    );
}

#[tokio::test]
async fn discussion_retries_a_rate_limited_bid_and_one_missing_speech_in_their_original_slots() {
    let temp = tempfile::tempdir().unwrap();
    let mut script = Script::new();
    script.phase(Phase::Proposing);
    let mut change = script.next_phase(Phase::Discussing);
    change.reason = kcoder_types::group_chat::PhaseChangeReason::Skipped;
    script.ok(Event::PhaseChanged(change));
    let mut log = GroupEventLog::create(temp.path()).unwrap();
    for row in &script.rows {
        committed(
            log.append(&GroupAppendRequest::new(row.sequence() - 1, row).unwrap())
                .unwrap(),
        );
    }
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap();
    let (engines, _) = room_engines_with_dispatch_witness(
        temp.path(),
        temp.path(),
        room_id(),
        false,
        false,
        true,
        None,
    );
    for tick in 0..30 {
        let step = driver.step(1000 + tick, |id| engines.get(id)).unwrap();
        if driver
            .projection()
            .messages()
            .any(|item| matches!(item, GroupMessage::Member(_)))
        {
            break;
        }
        if let GroupDriverStep::Idle { wake_at } = step {
            tokio::time::timeout(std::time::Duration::from_secs(3), driver.wait(wake_at))
                .await
                .unwrap();
        }
    }

    let projection = driver.projection();
    for (is_speech, outcome) in [
        (false, GroupCallOutcome::RateLimited),
        (true, GroupCallOutcome::NoSubmission),
    ] {
        let mut attempts: Vec<_> = projection
            .calls()
            .filter(|call| {
                call.start.member_id == member("m1")
                    && if is_speech {
                        matches!(call.start.purpose, Purpose::Speak { .. })
                    } else {
                        matches!(call.start.purpose, Purpose::FloorBid { .. })
                    }
            })
            .collect();
        attempts.sort_by_key(|call| call.started_sequence);
        assert_eq!(attempts.len(), 2);
        let [first, retry] = attempts.as_slice() else {
            unreachable!()
        };
        assert_eq!(retry.start.retry_of.as_ref(), Some(&first.start.call_id));
        assert_eq!(retry.start.purpose, first.start.purpose);
        assert_eq!(
            retry.start.snapshot.phase_generation,
            first.start.snapshot.phase_generation
        );
        let settled = &first.settlement.as_ref().unwrap().settled;
        assert_eq!(settled.outcome, outcome);
        assert_eq!(
            settled.response_effect,
            Some(GroupResponseEffect::NotCounted)
        );
        assert_eq!(
            retry.settlement.as_ref().unwrap().settled.outcome,
            GroupCallOutcome::Submitted
        );
    }
    assert_eq!(projection.room().unwrap().usage.discussion_messages, 1);
}

#[tokio::test]
async fn returned_plan_uses_exact_edits_or_restores_both_schema_and_description_before_reaudit() {
    for topic in [REVISE_PLAN, FULL_REPAIR] {
        let temp = tempfile::tempdir().unwrap();
        let mut config = configuration(room_id().as_str());
        config.policy.quiet_countdown_ms = 5;
        config.policy.bid_window_ms = 500;
        config.policy.auto_adopt_decisions = true;
        config.policy.automatic_workflow = true;
        config.members[2].role = Some(GroupRole::Recorder);
        config.author = member("m1");
        config.charter.topic = topic.into();
        let mut driver = configured_driver(temp.path(), config);
        let (engines, _) = room_engines(temp.path(), false);
        driver.request_progression(1, Trigger::UserStart).unwrap();
        drive_until(&mut driver, &engines, |p| {
            p.room().unwrap().phase == Phase::AwaitingFinal && p.unresolved_calls().next().is_none()
        })
        .await;
        let p = driver.projection();
        let v1 = p.plan_version(1).unwrap();
        let v2 = p.plan_version(2).unwrap();
        assert_eq!(v1.markdown.as_ref(), "# Accepted plan\nImplement A.");
        assert_eq!(
            v2.markdown.as_ref(),
            "# Accepted plan\nImplement A. Verify A."
        );
        assert_eq!(v1.decision_coverage, v2.decision_coverage);
        assert_eq!(v2.decision_coverage.len(), 1);
        assert!(v1.audits.iter().any(|a| !a.audit.report.faithful));
        assert!(!v2.audits.is_empty());
        assert!(
            v2.audits
                .iter()
                .all(|a| a.audit.report.faithful && a.audit.report.plan_sha256 == v2.sha256)
        );
        assert_eq!(
            p.calls()
                .filter(|c| matches!(c.start.purpose, Purpose::Draft { .. }))
                .count(),
            2
        );
    }
}

#[tokio::test]
async fn a_recorder_parameter_rejection_retries_only_the_missing_record_without_the_hint() {
    let temp = tempfile::tempdir().unwrap();
    let mut config = configuration(room_id().as_str());
    config.policy.quiet_countdown_ms = 5;
    config.policy.bid_window_ms = 500;
    config.policy.auto_adopt_decisions = true;
    config.policy.automatic_workflow = true;
    config.members[2].role = Some(GroupRole::Recorder);
    config.author = member("m1");
    config.charter.topic = RECORDER_REJECTS_THINKING.into();
    let mut driver = configured_driver(temp.path(), config);
    let (engines, _) = room_engines(temp.path(), false);
    {
        let mut settings = engines[&member("m3")].settings.write().unwrap();
        settings.model_reasoning_effort = None;
        settings.model_capabilities.reasoning = true;
        settings.api_format = Some(kcoder_config::ApiFormat::AnthropicMessages);
    }
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |p| {
        p.room().unwrap().phase == Phase::AwaitingFinal
            && p.unresolved_calls().next().is_none()
            && p.latest_minutes().is_some_and(|m| {
                Some(m.content.covers_through_sequence)
                    == p.meeting_items().last().map(|(seq, _)| seq)
            })
    })
    .await;
    let result = driver.projection();
    let invalid = result
        .calls()
        .filter(|c| {
            c.settlement.as_ref().is_some_and(|end| {
                end.settled.provider_failure
                    == Some(kcoder_types::ProviderFailureCategory::InvalidParameter)
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(invalid.len(), 1);
    let first = result.meeting_items().next().unwrap().0;
    assert!(matches!(invalid[0].start.purpose,
        Purpose::MessageSummary { source_sequence } if source_sequence == first));
    assert_eq!(
        result
            .message_summaries()
            .map(|row| row.content.source_sequence)
            .collect::<Vec<_>>(),
        result
            .meeting_items()
            .map(|(seq, _)| seq)
            .collect::<Vec<_>>()
    );
}

/// Exercise the recorder with real host transitions, including the partial final batch.
#[tokio::test]
async fn automatic_minutes_cover_every_item_before_finalization_in_bounded_batches() {
    let temp = tempfile::tempdir().unwrap();
    let mut configuration = configuration(room_id().as_str());
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    configuration.policy.auto_adopt_decisions = true;
    configuration.policy.automatic_workflow = true;
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member("m1");
    let mut driver = configured_driver(temp.path(), configuration);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::AwaitingFinal
            && projection.unresolved_calls().next().is_none()
            && projection.latest_minutes().is_some_and(|minutes| {
                Some(minutes.content.covers_through_sequence)
                    == projection
                        .meeting_items()
                        .last()
                        .map(|(sequence, _)| sequence)
            })
    })
    .await;
    let projection = driver.projection();
    let items = projection.meeting_items().count();
    let minutes = projection
        .calls()
        .filter(|call| matches!(call.start.purpose, Purpose::Minutes {}))
        .count();
    assert!(items > 4);
    assert_eq!(projection.message_summaries().count(), items);
    assert!((1..=items.div_ceil(4) + 1).contains(&minutes));
}

/// A room created to run on its own: the recorder only answers the user, the author lists
/// decisions and drafts, a clear winner is adopted without a command, and the final plan
/// still waits for the user.
#[tokio::test]
async fn an_autonomous_room_with_a_recorder_stops_only_for_the_final_plan() {
    let temp = tempfile::tempdir().unwrap();
    let mut configuration = configuration(room_id().as_str());
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    configuration.policy.auto_adopt_decisions = true;
    // The recorder keeps the record; m1 stays the author who lists, arbitrates and drafts.
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member("m1");
    configuration.validate_shape().unwrap();
    let mut log = GroupEventLog::create(temp.path()).unwrap();
    committed(
        log.append(
            &GroupAppendRequest::for_event(0, 1, Event::RoomCreated(configuration)).unwrap(),
        )
        .unwrap(),
    );
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap();
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    let mut asked = None;
    for _ in 0..200 {
        let projection = driver.projection();
        let room = projection.room().unwrap();
        let phase = room.phase;
        assert!(room.paused.is_none(), "unexpected pause in {phase:?}");
        let answered = projection.consult_answers().count() == 3;
        let summarized = projection.meeting_items().all(|(sequence, _)| {
            projection
                .message_summaries()
                .any(|summary| summary.content.source_sequence == sequence)
        });
        let last_item = projection
            .meeting_items()
            .last()
            .map(|(sequence, _)| sequence);
        let minuted = projection
            .latest_minutes()
            .is_some_and(|minutes| Some(minutes.content.covers_through_sequence) == last_item);
        if phase == Phase::AwaitingFinal && answered && summarized && minuted {
            break;
        }
        let sequence = projection.applied_through();
        if asked.is_none() && phase == Phase::Reviewing {
            let question = ConsultAsked {
                source_sequence: None,
                meeting_follow_up: false,
                attachments: vec![],
                client_request_id: ClientMessageId::new("ask-1"),
                question: QUESTION_CANARY.into(),
                targets: Vec::new(),
            };
            // An older sequence is fine: the room keeps moving while the user types.
            let GroupSendOutcome::Append(append) = driver
                .ask(
                    sequence.saturating_sub(3).max(1),
                    sequence + 100,
                    question.clone(),
                )
                .unwrap()
            else {
                panic!("a new question appends");
            };
            committed(append);
            // A retried request resolves to its original row instead of asking twice.
            assert!(matches!(
                driver.ask(sequence + 1, sequence + 101, question).unwrap(),
                GroupSendOutcome::Original(_)
            ));
            asked = Some(sequence + 1);
            // A sequence the room has not reached is refused.
            let ahead = ConsultAsked {
                source_sequence: None,
                meeting_follow_up: false,
                attachments: vec![],
                client_request_id: ClientMessageId::new("ask-ahead"),
                question: "Ahead of the log".into(),
                targets: Vec::new(),
            };
            assert!(driver.ask(sequence + 50, sequence + 102, ahead).is_err());
            // Named members answer the same question in parallel, each for itself.
            let quoted = driver
                .projection()
                .proposals()
                .find(|proposal| proposal.member_id == &member("m2"))
                .unwrap()
                .sequence;
            let mentioned = ConsultAsked {
                source_sequence: Some(quoted),
                meeting_follow_up: false,
                attachments: vec![],
                client_request_id: ClientMessageId::new("ask-members"),
                question: format!("{QUESTION_CANARY} for members"),
                targets: vec![member("m1"), member("m2")],
            };
            let GroupSendOutcome::Append(append) =
                driver.ask(sequence + 1, sequence + 103, mentioned).unwrap()
            else {
                panic!("a consultation of members appends");
            };
            committed(append);
            // Only a member of the room can be consulted.
            let unknown = ConsultAsked {
                source_sequence: None,
                meeting_follow_up: false,
                attachments: vec![],
                client_request_id: ClientMessageId::new("ask-unknown"),
                question: "Who?".into(),
                targets: vec![member("m9")],
            };
            assert!(driver.ask(sequence + 2, sequence + 104, unknown).is_err());
            continue;
        }
        match driver.step(sequence + 100, |id| engines.get(id)).unwrap() {
            GroupDriverStep::Progress => {}
            GroupDriverStep::Idle { wake_at } => {
                tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                    .await
                    .unwrap_or_else(|_| panic!("room stalled at {phase:?}"));
            }
        }
    }
    let projection = driver.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.phase, Phase::AwaitingFinal);
    let mut answerers = projection
        .consult_answers()
        .map(|answer| {
            assert_eq!(answer.content.markdown, ANSWER_CANARY);
            let Purpose::ConsultAnswer { question_sequence } =
                projection.call(answer.call_id).unwrap().start.purpose
            else {
                panic!("an answer comes from a consultation call");
            };
            (question_sequence, answer.member_id.clone())
        })
        .collect::<Vec<_>>();
    answerers.sort();
    let first = asked.unwrap();
    assert_eq!(
        answerers,
        [
            (first, member("m3")),
            (first + 1, member("m1")),
            (first + 1, member("m2")),
        ]
    );
    // Every bubble has exactly one summary, written by the recorder, in item order.
    let sources = projection
        .message_summaries()
        .map(|summary| {
            assert_eq!(summary.member_id, &member("m3"));
            summary.content.source_sequence
        })
        .collect::<Vec<_>>();
    let items = projection
        .meeting_items()
        .map(|(sequence, _)| sequence)
        .collect::<Vec<_>>();
    assert_eq!(sources, items);
    let minutes = projection.latest_minutes().unwrap();
    assert_eq!(minutes.member_id, &member("m3"));
    assert_eq!(minutes.content.markdown, MINUTES_CANARY);
    let resolution = room.decisions[0].resolution.as_ref().unwrap();
    assert_eq!(resolution.source, ResolutionSource::Tally);
    assert!(!resolution.overrode_tally && resolution.rationale.is_none());
    assert_eq!(
        Some(&resolution.chosen),
        room.decisions[0].tally.as_ref().unwrap().suggested.as_ref()
    );
    // A clear winner needs no arbiter.
    assert!(
        projection
            .calls()
            .all(|call| !matches!(call.start.purpose, Purpose::Arbitrate {}))
    );
    for call in projection.calls() {
        let by_recorder = call.start.member_id == member("m3");
        if by_recorder {
            assert!(
                call.start.purpose.is_record_work(),
                "{:?}",
                call.start.purpose
            );
        } else {
            assert!(
                !matches!(
                    call.start.purpose,
                    Purpose::MessageSummary { .. } | Purpose::Minutes {}
                ),
                "{:?}",
                call.start.purpose
            );
        }
        if matches!(
            call.start.purpose,
            Purpose::ListDecisions {} | Purpose::Draft { .. }
        ) {
            assert_eq!(call.start.member_id, member("m1"));
        }
    }
    // Nothing moves the room past the plan until the user finalizes it.
    let sequence = projection.applied_through();
    assert!(matches!(
        driver.step(sequence + 100, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Idle { .. }
    ));
    assert_eq!(driver.projection().applied_through(), sequence);

    let plan = driver.projection().room().unwrap().plan.clone().unwrap();
    committed(
        driver
            .command(
                sequence,
                sequence + 101,
                GroupRoomCommand::Finalize {
                    plan_version: plan.version,
                    baseline_changed: false,
                },
            )
            .unwrap(),
    );
    let question = ConsultAsked {
        source_sequence: None,
        meeting_follow_up: false,
        attachments: vec![],
        client_request_id: ClientMessageId::new("final-plan-question"),
        question: QUESTION_CANARY.into(),
        targets: vec![member("m2")],
    };
    let GroupSendOutcome::Append(append) =
        driver.ask(sequence + 1, sequence + 102, question).unwrap()
    else {
        panic!("the question must be recorded")
    };
    committed(append);
    for _ in 0..10 {
        let projection = driver.projection();
        if projection.consult_answers().count() == 4 {
            break;
        }
        let at = projection.applied_through() + 103;
        if let GroupDriverStep::Idle { wake_at } = driver.step(at, |id| engines.get(id)).unwrap() {
            tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                .await
                .unwrap();
        }
    }
    assert_eq!(driver.projection().consult_answers().count(), 4);
    let final_room = driver.projection().room().unwrap();
    assert_eq!(final_room.phase, Phase::Finalized);
    assert_eq!(final_room.plan.as_ref().unwrap().sha256, plan.sha256);
}

/// A summary that fails twice pauses the meeting for the user instead of letting it move on
/// unrecorded. Resuming retries the missing record first and backfills every bubble once, in
/// order.
#[tokio::test]
async fn a_failing_recorder_pauses_the_room_and_resuming_backfills_the_record() {
    let temp = tempfile::tempdir().unwrap();
    let mut configuration = configuration(room_id().as_str());
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    configuration.policy.auto_adopt_decisions = true;
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member("m1");
    configuration.charter.topic = format!("{} {RECORDER_DOWN}", configuration.charter.topic);
    configuration.validate_shape().unwrap();
    let mut log = GroupEventLog::create(temp.path()).unwrap();
    committed(
        log.append(
            &GroupAppendRequest::for_event(0, 1, Event::RoomCreated(configuration)).unwrap(),
        )
        .unwrap(),
    );
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap();
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    let mut resumed = false;
    for _ in 0..300 {
        let projection = driver.projection();
        let room = projection.room().unwrap();
        let phase = room.phase;
        let sequence = projection.applied_through();
        if room.paused == Some(PauseReason::RecorderUnavailable) && !resumed {
            // Two failed attempts at the first item, and nothing summarized yet.
            let (first, _) = projection.meeting_items().next().unwrap();
            let attempts = projection
                .calls()
                .filter(|call| {
                    call.start.purpose
                        == Purpose::MessageSummary {
                            source_sequence: first,
                        }
                })
                .count();
            assert_eq!(attempts, 2);
            assert_eq!(projection.message_summaries().count(), 0);
            if !matches!(
                driver.step(sequence + 100, |id| engines.get(id)).unwrap(),
                GroupDriverStep::Idle { .. }
            ) {
                continue;
            }
            let sequence = driver.projection().applied_through();
            committed(
                driver
                    .command(sequence, sequence + 100, GroupRoomCommand::Resume)
                    .unwrap(),
            );
            resumed = true;
            continue;
        }
        assert!(room.paused.is_none(), "unexpected pause in {phase:?}");
        let summarized = projection.meeting_items().all(|(sequence, _)| {
            projection
                .message_summaries()
                .any(|summary| summary.content.source_sequence == sequence)
        });
        if phase == Phase::AwaitingFinal && summarized {
            break;
        }
        match driver.step(sequence + 100, |id| engines.get(id)).unwrap() {
            GroupDriverStep::Progress => {}
            GroupDriverStep::Idle { wake_at } => {
                tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                    .await
                    .unwrap_or_else(|_| panic!("room stalled at {phase:?}"));
            }
        }
    }
    assert!(resumed, "the failing recorder never paused the room");
    let projection = driver.projection();
    assert_eq!(projection.room().unwrap().phase, Phase::AwaitingFinal);
    let sources = projection
        .message_summaries()
        .map(|summary| summary.content.source_sequence)
        .collect::<Vec<_>>();
    let items = projection
        .meeting_items()
        .map(|(sequence, _)| sequence)
        .collect::<Vec<_>>();
    assert_eq!(sources, items, "every bubble is backfilled once, in order");
}

/// Adoption is a host action inside decision resolution and is refused anywhere else.
#[test]
fn adoption_is_refused_outside_decision_resolution() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = room_driver(temp.path(), 2_000_000);
    let reference = DecisionRevisionRef {
        decision_id: DecisionId::new("d1"),
        option_revision: 1,
    };
    // Outside decision resolution the command has nothing to act on.
    assert!(matches!(
        driver.command(1, 2, GroupRoomCommand::AdoptTally(reference)),
        Err(GroupDriverError::Command(GroupCommandError::InvalidState(
            _
        )))
    ));
}

/// A recorder room with model auto arbitration on, its charter marked for a tied vote.
fn recorder_room_driver(path: &Path, auto_arbitration: bool, split: bool) -> GroupRoomDriver {
    recorder_room_driver_with(path, auto_arbitration, split, false)
}

fn recorder_room_driver_with(
    path: &Path,
    auto_arbitration: bool,
    split: bool,
    arbiter_fails: bool,
) -> GroupRoomDriver {
    recorder_room_driver_policy(
        path,
        auto_arbitration,
        split,
        arbiter_fails,
        (2, None),
        false,
    )
}

fn recorder_room_driver_policy(
    path: &Path,
    auto_arbitration: bool,
    split: bool,
    arbiter_fails: bool,
    policy: (u32, Option<bool>),
    recorder_author: bool,
) -> GroupRoomDriver {
    let mut configuration = configuration(room_id().as_str());
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    configuration.policy.auto_adopt_decisions = auto_arbitration;
    configuration.policy.decision_policy_version = policy.0;
    configuration.policy.legacy_display_summaries = policy.1;
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member(if recorder_author { "m3" } else { "m1" });
    if split {
        configuration.charter.topic = format!("{} {SPLIT_VOTE}", configuration.charter.topic);
    }
    if arbiter_fails {
        configuration.charter.topic = format!("{} {ARBITER_FAILS}", configuration.charter.topic);
    }
    configured_driver(path, configuration)
}

fn configured_driver(path: &Path, configuration: GroupRoomConfiguration) -> GroupRoomDriver {
    configuration.validate_shape().unwrap();
    let mut log = GroupEventLog::create(path).unwrap();
    committed(
        log.append(
            &GroupAppendRequest::for_event(0, 1, Event::RoomCreated(configuration)).unwrap(),
        )
        .unwrap(),
    );
    let ballots = GroupBallotCoordinator::create(path, room_id()).unwrap();
    GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap()
}

/// Steps the room until `done` holds, waiting on every idle step.
async fn drive_until(
    driver: &mut GroupRoomDriver,
    engines: &std::collections::BTreeMap<GroupMemberId, QueryEngine>,
    mut done: impl FnMut(&GroupProjection) -> bool,
) {
    for _ in 0..200 {
        let projection = driver.projection();
        if done(projection) {
            return;
        }
        let phase = projection.room().unwrap().phase;
        assert!(
            projection.room().unwrap().paused.is_none(),
            "unexpected pause in {phase:?}"
        );
        let sequence = projection.applied_through();
        let step = driver.step(sequence + 100, |id| engines.get(id)).unwrap();
        // A step may fold a committed result and become idle without appending a row.
        if done(driver.projection()) {
            return;
        }
        match step {
            GroupDriverStep::Progress => {}
            GroupDriverStep::Idle { wake_at } => {
                tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                    .await
                    .unwrap_or_else(|_| panic!("room stalled at {phase:?}"));
            }
        }
    }
    panic!("the room did not reach the expected state");
}

/// The author hands off among deliberating members; the recorder never takes the role.
#[test]
fn the_author_hands_off_among_deliberating_members_and_never_to_the_recorder() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = recorder_room_driver(temp.path(), true, false);
    assert!(matches!(
        driver.command(1, 2, GroupRoomCommand::SetAuthor(member("m3"))),
        Err(GroupDriverError::Command(GroupCommandError::InvalidState(
            _
        )))
    ));
    committed(
        driver
            .command(1, 2, GroupRoomCommand::SetAuthor(member("m2")))
            .unwrap(),
    );
    assert_eq!(driver.projection().room().unwrap().author, member("m2"));
}

/// A tied vote goes to the author while model auto arbitration is on, and the row says so.
#[tokio::test]
async fn the_arbiter_settles_a_tied_vote_and_only_the_final_plan_waits() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = recorder_room_driver(temp.path(), true, true);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::AwaitingFinal
    })
    .await;
    let projection = driver.projection();
    let room = projection.room().unwrap();
    let decision = &room.decisions[0];
    assert!(
        decision.tally.as_ref().unwrap().suggested.is_none(),
        "the vote tied"
    );
    let resolution = decision.resolution.as_ref().unwrap();
    assert_eq!(resolution.source, ResolutionSource::Arbiter);
    assert_eq!(resolution.chosen, decision.draft.options[1].option_id);
    assert_eq!(resolution.rationale.as_deref(), Some(ARBITER_RATIONALE));
    let arbitrations: Vec<_> = projection
        .calls()
        .filter(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
        .collect();
    assert_eq!(arbitrations.len(), 1);
    assert_eq!(arbitrations[0].start.member_id, member("m1"));
    // The host's plan ends with a conclusion and verifiable steps.
    let plan = projection
        .calls()
        .find_map(|call| {
            match call
                .settlement
                .as_ref()
                .and_then(|end| end.settled.submission.as_ref())
            {
                Some(AcceptedSubmission::PlanSubmitted(plan)) => Some(plan.clone()),
                _ => None,
            }
        })
        .expect("the room has a plan");
    assert_eq!(plan.conclusion, PLAN_CONCLUSION);
    assert_eq!(plan.actions.len(), 1);
    assert_eq!(plan.actions[0].verification, "The regression suite passes");
}

#[tokio::test]
async fn a_legacy_auto_adoption_room_keeps_a_tie_for_the_user() {
    for recorder_author in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut driver =
            recorder_room_driver_policy(temp.path(), true, true, false, (1, None), recorder_author);
        let (engines, _) = room_engines(temp.path(), false);
        driver.request_progression(1, Trigger::UserStart).unwrap();
        drive_until(&mut driver, &engines, |projection| {
            projection.room().unwrap().phase == Phase::UserResolving
                && projection
                    .room()
                    .unwrap()
                    .decisions
                    .iter()
                    .all(|decision| decision.tally.is_some() && decision.resolution.is_none())
        })
        .await;
        for _ in 0..8 {
            let sequence = driver.projection().applied_through();
            let _ = driver.step(sequence + 100, |id| engines.get(id)).unwrap();
        }
        let projection = driver.projection();
        assert_eq!(projection.room().unwrap().phase, Phase::UserResolving);
        assert!(
            projection
                .calls()
                .all(|call| !matches!(call.start.purpose, Purpose::Arbitrate {}))
        );
        assert!(
            projection.room().unwrap().decisions[0]
                .tally
                .as_ref()
                .unwrap()
                .suggested
                .is_none()
        );
        assert!(projection.room().unwrap().decisions[0].resolution.is_none());
    }
}

#[tokio::test]
async fn an_explicit_legacy_summary_meeting_keeps_model_arbitration_without_upgrading_its_policy() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver =
        recorder_room_driver_policy(temp.path(), true, true, false, (1, Some(true)), false);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::AwaitingFinal
    })
    .await;
    let room = driver.projection().room().unwrap();
    assert_eq!(room.policy.decision_policy_version, 1);
    assert!(room.decisions.iter().all(|decision| {
        decision
            .resolution
            .as_ref()
            .is_some_and(|resolution| resolution.effective_source() == ResolutionSource::Arbiter)
    }));
}

/// Switched off during the vote, a tie waits for the user; switched back on, the author
/// settles it. Each switch is one public row.
#[tokio::test]
async fn switching_auto_arbitration_off_leaves_a_tie_to_the_user() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = recorder_room_driver(temp.path(), true, true);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::Voting
    })
    .await;
    let sequence = driver.projection().applied_through();
    committed(
        driver
            .command(
                sequence,
                sequence + 100,
                GroupRoomCommand::SetAutoArbitration(false),
            )
            .unwrap(),
    );
    assert!(
        !driver
            .projection()
            .room()
            .unwrap()
            .policy
            .auto_adopt_decisions
    );
    // Setting the value it already has is refused.
    let sequence = driver.projection().applied_through();
    assert!(
        driver
            .command(
                sequence,
                sequence + 100,
                GroupRoomCommand::SetAutoArbitration(false)
            )
            .is_err()
    );
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::UserResolving
            && projection.unresolved_calls().next().is_none()
    })
    .await;
    // Nothing settles the tie while the switch is off.
    let sequence = driver.projection().applied_through();
    assert!(matches!(
        driver.step(sequence + 100, |id| engines.get(id)).unwrap(),
        GroupDriverStep::Idle { .. }
    ));
    let projection = driver.projection();
    assert!(projection.room().unwrap().decisions[0].resolution.is_none());
    assert!(
        projection
            .calls()
            .all(|call| !matches!(call.start.purpose, Purpose::Arbitrate {}))
    );
    let sequence = projection.applied_through();
    committed(
        driver
            .command(
                sequence,
                sequence + 100,
                GroupRoomCommand::SetAutoArbitration(true),
            )
            .unwrap(),
    );
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::AwaitingFinal
    })
    .await;
    let resolution = driver.projection().room().unwrap().decisions[0]
        .resolution
        .clone()
        .unwrap();
    assert_eq!(resolution.source, ResolutionSource::Arbiter);
}

#[tokio::test]
async fn disabling_arbitration_cancels_its_worker_even_when_reenabled_before_the_next_step() {
    for reenable in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let mut driver = recorder_room_driver(temp.path(), true, true);
        let (mut engines, _) = room_engines(temp.path(), false);
        driver.request_progression(1, Trigger::UserStart).unwrap();
        drive_until(&mut driver, &engines, |projection| {
            projection.room().unwrap().phase == Phase::UserResolving
        })
        .await;
        let dispatched = Arc::new(Mutex::new(Vec::new()));
        let (mut held, _) = room_engines_with_dispatch_witness(
            temp.path(),
            temp.path(),
            room_id(),
            true,
            false,
            false,
            Some(dispatched.clone()),
        );
        let author = member("m1");
        let original = engines
            .insert(author.clone(), held.remove(&author).unwrap())
            .unwrap();
        let mut cancelled = Vec::new();
        for _ in 0..if reenable { 2 } else { 1 } {
            drive_until(&mut driver, &engines, |projection| {
                projection
                    .unresolved_calls()
                    .any(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
            })
            .await;
            let old = driver
                .projection()
                .unresolved_calls()
                .find(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
                .unwrap()
                .start
                .call_id
                .clone();
            // Start the actual pending Provider stream before changing the setting.
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                while !dispatched.lock().unwrap().contains(&old) {
                    let sequence = driver.projection().applied_through();
                    let _ = driver.step(sequence + 100, |id| engines.get(id)).unwrap();
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let sequence = driver.projection().applied_through();
            committed(
                driver
                    .command(
                        sequence,
                        sequence + 100,
                        GroupRoomCommand::SetAutoArbitration(false),
                    )
                    .unwrap(),
            );
            if reenable {
                let sequence = driver.projection().applied_through();
                committed(
                    driver
                        .command(
                            sequence,
                            sequence + 100,
                            GroupRoomCommand::SetAutoArbitration(true),
                        )
                        .unwrap(),
                );
            }
            drive_until(&mut driver, &engines, |projection| {
                projection.call(&old).unwrap().is_settled()
            })
            .await;
            let ended = &driver
                .projection()
                .call(&old)
                .unwrap()
                .settlement
                .as_ref()
                .unwrap()
                .settled;
            assert_eq!(ended.outcome, GroupCallOutcome::Cancelled);
            assert_eq!(
                ended.cancel_reason,
                Some(GroupCallCancelReason::UserInterrupted)
            );
            assert_eq!(ended.response_effect, Some(GroupResponseEffect::NotCounted));
            assert!(ended.submission.is_none());
            cancelled.push(old);
        }
        engines.insert(author, original);
        if reenable {
            drive_until(&mut driver, &engines, |projection| {
                projection.room().unwrap().phase == Phase::AwaitingFinal
            })
            .await;
            let projection = driver.projection();
            let mut calls: Vec<_> = projection
                .calls()
                .filter(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
                .collect();
            calls.sort_by_key(|call| call.started_sequence);
            assert_eq!(calls.len(), cancelled.len() + 1);
            assert_eq!(
                calls.last().unwrap().start.retry_of,
                cancelled.last().cloned()
            );
            assert_eq!(
                projection.room().unwrap().decisions[0]
                    .resolution
                    .as_ref()
                    .unwrap()
                    .source,
                ResolutionSource::Arbiter
            );
        } else {
            drive_until(&mut driver, &engines, |projection| {
                projection.unresolved_calls().next().is_none()
            })
            .await;
            let room = driver.projection().room().unwrap();
            assert_eq!(room.phase, Phase::UserResolving);
            assert!(room.paused.is_none());
            assert!(room.decisions[0].resolution.is_none());
            assert_eq!(
                driver
                    .projection()
                    .calls()
                    .filter(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
                    .count(),
                1
            );
        }
    }
}

/// A host that cannot settle the tie pauses the room as unavailable instead of leaving the
/// decision silently to the user; nothing is resolved without a submission, and a resume
/// tries again.
#[tokio::test]
async fn a_host_that_cannot_arbitrate_pauses_the_room_and_a_resume_retries() {
    let temp = tempfile::tempdir().unwrap();
    let mut driver = recorder_room_driver_with(temp.path(), true, true, true);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::UserResolving
    })
    .await;
    let arbitrations = |projection: &GroupProjection| {
        projection
            .calls()
            .filter(|call| matches!(call.start.purpose, Purpose::Arbitrate {}))
            .count()
    };
    for _ in 0..50 {
        let projection = driver.projection();
        if projection.room().unwrap().paused.is_some() {
            break;
        }
        let sequence = projection.applied_through();
        if let GroupDriverStep::Idle { wake_at } =
            driver.step(sequence + 100, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                .await
                .expect("the failed arbitration settles");
        }
    }
    let projection = driver.projection();
    let room = projection.room().unwrap();
    assert_eq!(room.paused, Some(PauseReason::AuthorUnavailable));
    assert_eq!(room.phase, Phase::UserResolving);
    assert!(room.decisions[0].resolution.is_none(), "nothing was faked");
    assert_eq!(arbitrations(projection), 2, "one attempt and one retry");

    let sequence = projection.applied_through();
    committed(
        driver
            .command(sequence, sequence + 100, GroupRoomCommand::Resume)
            .unwrap(),
    );
    for _ in 0..50 {
        if arbitrations(driver.projection()) > 2 {
            break;
        }
        let sequence = driver.projection().applied_through();
        if let GroupDriverStep::Idle { wake_at } =
            driver.step(sequence + 100, |id| engines.get(id)).unwrap()
        {
            tokio::time::timeout(std::time::Duration::from_secs(2), driver.wait(wake_at))
                .await
                .expect("the resumed room works");
        }
    }
    assert_eq!(
        arbitrations(driver.projection()),
        3,
        "a resume starts a new attempt"
    );
}

/// A discussion with no message limit does not run forever: after an interval of member
/// messages the host judges it, and a closing judgment moves the room to its decisions.
#[tokio::test]
async fn the_host_closes_an_open_ended_discussion_after_an_interval() {
    let temp = tempfile::tempdir().unwrap();
    let mut configuration = configuration(room_id().as_str());
    configuration.policy.quiet_countdown_ms = 5;
    configuration.policy.bid_window_ms = 500;
    configuration.policy.auto_adopt_decisions = true;
    configuration.budget.discussion_messages = None;
    configuration.members[2].role = Some(GroupRole::Recorder);
    configuration.author = member("m1");
    configuration.charter.topic = format!("{} {KEEP_TALKING}", configuration.charter.topic);
    configuration.validate_shape().unwrap();
    let mut log = GroupEventLog::create(temp.path()).unwrap();
    committed(
        log.append(
            &GroupAppendRequest::for_event(0, 1, Event::RoomCreated(configuration)).unwrap(),
        )
        .unwrap(),
    );
    let ballots = GroupBallotCoordinator::create(temp.path(), room_id()).unwrap();
    let mut driver = GroupRoomDriver::new(
        GroupCoordinator::new(GroupProjectionWriter::new(log, room_id())),
        ballots,
    )
    .unwrap();
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |projection| {
        projection.room().unwrap().phase == Phase::ListingDecisions
    })
    .await;
    let projection = driver.projection();
    let checks: Vec<_> = projection
        .calls()
        .filter_map(|call| match call.start.purpose {
            Purpose::Converge { after_messages } => Some((call, after_messages)),
            _ => None,
        })
        .collect();
    assert_eq!(checks.len(), 1, "one closing judgment ends the discussion");
    let (call, after_messages) = &checks[0];
    assert_eq!(call.start.member_id, member("m1"));
    // Two deliberating members give the minimum interval of six messages; the check starts
    // at the first round boundary after it.
    assert!(*after_messages >= 6);
    let judged = call
        .settlement
        .as_ref()
        .and_then(|end| end.settled.submission.as_ref());
    assert!(matches!(
        judged,
        Some(AcceptedSubmission::ConvergenceJudged(judgment))
            if judgment.close && judgment.reason == CONVERGENCE_REASON
    ));
    // Nobody spoke while the host judged, and nobody after it closed.
    assert_eq!(
        projection.room().unwrap().usage.discussion_messages,
        *after_messages
    );
}

#[tokio::test]
async fn chair_reveals_received_ballot_before_the_late_provider_stream_finishes() {
    let temp = tempfile::tempdir().unwrap();
    let mut config = configuration(room_id().as_str());
    config.charter.topic = "late ballot fixture".into();
    config.members[2].role = Some(GroupRole::Recorder);
    config.policy.decision_policy_version = 2;
    config.policy.auto_adopt_decisions = true;
    config.policy.ballot_timeout_ms = 500;
    config.policy.quiet_countdown_ms = 5;
    config.policy.bid_window_ms = 500;
    let mut driver = configured_driver(temp.path(), config);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |p| {
        p.room().unwrap().phase == Phase::UserResolving
    })
    .await;
    let late = driver
        .projection()
        .calls()
        .find(|c| {
            c.start.member_id == member("m2") && matches!(c.start.purpose, Purpose::Ballot { .. })
        })
        .unwrap()
        .start
        .call_id
        .clone();
    assert!(!driver.projection().call(&late).unwrap().is_settled());
    assert!(driver.projection().calls().any(|call| call.start.snapshot.phase == Phase::Voting &&
        call.settlement.as_ref().is_some_and(|end| matches!(&end.settled.submission,
            Some(AcceptedSubmission::ConvergenceJudged(j)) if j.close && j.reason == CONVERGENCE_REASON))));
    drive_until(&mut driver, &engines, |p| {
        p.call(&late).unwrap().is_settled()
    })
    .await;
    let end = &driver
        .projection()
        .call(&late)
        .unwrap()
        .settlement
        .as_ref()
        .unwrap()
        .settled;
    assert_eq!(end.cancel_reason, Some(GroupCallCancelReason::StepAdvanced));
    assert!(end.submission.is_none());
    assert!(!matches!(end.usage, GroupCallUsage::Unknown {}));
    assert_eq!(
        driver
            .projection()
            .calls()
            .filter(|c| matches!(c.start.purpose, Purpose::Ballot { .. })
                && c.settlement
                    .as_ref()
                    .is_some_and(|end| end.settled.outcome == GroupCallOutcome::Submitted))
            .count(),
        1
    );
}

#[tokio::test]
async fn chair_finishes_its_own_late_ballot_before_taking_another_meeting_call() {
    let temp = tempfile::tempdir().unwrap();
    let mut config = configuration(room_id().as_str());
    config.charter.topic = SLOW_CHAIR_BALLOT.into();
    config.members[2].role = Some(GroupRole::Recorder);
    config.policy.decision_policy_version = 2;
    config.policy.auto_adopt_decisions = true;
    config.policy.ballot_timeout_ms = 500;
    config.policy.quiet_countdown_ms = 5;
    config.policy.bid_window_ms = 500;
    let mut driver = configured_driver(temp.path(), config);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |p| {
        p.room().unwrap().phase == Phase::UserResolving
    })
    .await;
    let projection = driver.projection();
    let chair = &projection.room().unwrap().author;
    let chair_ballot = projection
        .calls()
        .find(|call| {
            &call.start.member_id == chair && matches!(call.start.purpose, Purpose::Ballot { .. })
        })
        .unwrap();
    let settled = chair_ballot.settlement.as_ref().unwrap();
    assert_eq!(settled.settled.outcome, GroupCallOutcome::Submitted);
    assert!(
        projection
            .calls()
            .filter(|call| call.start.snapshot.phase == Phase::Voting
                && matches!(call.start.purpose, Purpose::Converge { .. }))
            .all(|call| call.started_sequence > settled.sequence)
    );
}

#[tokio::test]
async fn chair_can_wait_for_a_late_ballot_past_the_reporting_target() {
    let temp = tempfile::tempdir().unwrap();
    let mut config = configuration(room_id().as_str());
    config.charter.topic = WAIT_FOR_BALLOT.into();
    config.members[2].role = Some(GroupRole::Recorder);
    config.policy.decision_policy_version = 2;
    config.policy.auto_adopt_decisions = true;
    config.policy.ballot_timeout_ms = 500;
    config.policy.quiet_countdown_ms = 5;
    config.policy.bid_window_ms = 500;
    let mut driver = configured_driver(temp.path(), config);
    let (engines, _) = room_engines(temp.path(), false);
    driver.request_progression(1, Trigger::UserStart).unwrap();
    drive_until(&mut driver, &engines, |p| {
        p.room().unwrap().phase == Phase::UserResolving
    })
    .await;
    let mut checks = driver.projection().calls().filter(|call| {
        call.start.snapshot.phase == Phase::Voting
            && matches!(call.start.purpose, Purpose::Converge { .. })
    });
    assert!(checks.next().is_some_and(|call| call.settlement.as_ref().is_some_and(|end|
        matches!(&end.settled.submission, Some(AcceptedSubmission::ConvergenceJudged(j)) if !j.close))));
    assert!(checks.next().is_none());
    assert_eq!(
        driver
            .projection()
            .calls()
            .filter(|call| matches!(call.start.purpose, Purpose::Ballot { .. })
                && call
                    .settlement
                    .as_ref()
                    .is_some_and(|end| end.settled.outcome == GroupCallOutcome::Submitted))
            .count(),
        2
    );
}
