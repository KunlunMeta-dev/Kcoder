use super::*;
use kcoder_state::group_chat::GroupProjectionReader;
use kcoder_tools::group_chat::GroupSubmissionToolName;
use kcoder_types::{
    ContentBlock, ContentDelta, MessageDeltaFields, MessagesRequest, StreamEvent, StreamingMessage,
    Usage,
    group_chat::{GroupCallId, GroupCallPurpose, GroupRoomId},
};
use std::{collections::BTreeSet, path::PathBuf};

const BALLOT_REASON: &str = "sealed-opinion-in-native-fixture";
const VOID_BALLOT_REASON: &str = "obsolete-sealed-opinion-must-not-reveal";

#[derive(Default)]
struct OfflineRoom {
    origin: StdMutex<Option<(PathBuf, GroupRoomId)>>,
    started: StdMutex<BTreeSet<GroupCallId>>,
}

impl kcoder_api::Provider for OfflineRoom {
    fn name(&self) -> &'static str {
        "offline-native-room"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }

    fn stream_messages(
        &self,
        request: MessagesRequest,
    ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        assert!(request.suppress_debug_capture);
        let (directory, room_id) = self.origin.lock().unwrap().clone().unwrap();
        let mut reader = GroupProjectionReader::open(&directory, room_id).unwrap();
        reader.refresh().unwrap();
        let projection = reader.projection();
        let mut started = self.started.lock().unwrap();
        let call = projection
            .unresolved_calls()
            .filter(|call| {
                let offered = |tool: &GroupSubmissionToolName| {
                    request
                        .tools
                        .iter()
                        .any(|definition| definition.name == tool.as_str())
                };
                let tools = GroupSubmissionToolName::for_purpose(&call.start.purpose);
                !started.contains(&call.start.call_id)
                    && if tools.is_empty() {
                        !GroupSubmissionToolName::ALL.iter().any(offered)
                    } else {
                        tools.iter().any(offered)
                    }
            })
            .min_by_key(|call| call.started_sequence)
            .expect("the Provider needs a durable start");
        started.insert(call.start.call_id.clone());
        drop(started);
        let room = projection.room().unwrap();
        let (tool, args) = match &call.start.purpose {
            GroupCallPurpose::ConsultAnswer { .. } => {
                return Ok(group_opening_fixture_reply(request.model));
            }
            GroupCallPurpose::Proposal {} => (
                "SubmitProposal",
                json!({
                    "title":"Recovery plan","summary":"Keep a rollback path",
                    "markdown":"# Recovery\nKeep the original data","assumptions":[],"risks":[]
                }),
            ),
            GroupCallPurpose::Review {} => {
                let mut proposals: Vec<_> = projection.proposals().collect();
                proposals.sort_by_key(|proposal| proposal.sequence);
                let reviews: Vec<_> = proposals.into_iter().enumerate()
                    .filter(|(_, proposal)| proposal.member_id != &call.start.member_id)
                    .map(|(i, _)| json!({"proposal":format!("Proposal {}", i+1),"strengths":["Keeps rollback"]}))
                    .collect();
                ("SubmitReview", json!({"reviews":reviews}))
            }
            GroupCallPurpose::FloorBid { .. } => ("PassTurn", json!({})),
            GroupCallPurpose::ListDecisions {} => (
                "ProposeDecisions",
                json!({
                    "decisions":[{"question":"How should recovery work?","options":[{"label":"Restore"},{"label":"Replay"}]}]
                }),
            ),
            GroupCallPurpose::Ballot { ballot_revision } => {
                assert!(
                    !serde_json::to_string(&request.messages)
                        .unwrap()
                        .contains(BALLOT_REASON)
                );
                let draft = &room.decisions[0].draft;
                if *ballot_revision == 1
                    && call.start.member_id == room.members[1].profile.member_id
                {
                    return Ok(Box::pin(futures::stream::pending()));
                }
                let mut ranking: Vec<_> = draft
                    .options
                    .iter()
                    .map(|option| &option.option_id)
                    .collect();
                if call.start.member_id == room.members[1].profile.member_id {
                    ranking.reverse();
                }
                (
                    "SubmitBallot",
                    json!({"votes":[{
                        "decision":draft.decision_id,"ranking":ranking,"abstain":false,
                        "reason":if *ballot_revision == 1 { VOID_BALLOT_REASON } else { BALLOT_REASON }
                    }]}),
                )
            }
            GroupCallPurpose::Draft { .. } => (
                "SubmitPlan",
                json!({
                    "conclusion":"Restore from the checkpoint.",
                    "actions":[{"step":"Restore the checkpoint","verification":"The service answers its health check"}],
                    "markdown":"# Proposed recovery\nRestore from the checkpoint.",
                    "decisionCoverage":[{"decision":room.decisions[0].draft.decision_id,"section":"Proposed recovery"}]
                }),
            ),
            GroupCallPurpose::Audit { .. } => ("SubmitAudit", json!({"faithful":true,"issues":[]})),
            purpose => panic!("unexpected group fixture purpose {purpose:?}"),
        };
        Ok(group_fixture_stream(
            request.model,
            ContentBlock::ToolUse {
                id: "group-tool".into(),
                name: tool.into(),
                input: json!({}),
            },
            ContentDelta::InputJsonDelta {
                partial_json: args.to_string(),
            },
            "tool_use",
        ))
    }
}

pub(super) fn group_opening_fixture_reply(model: String) -> kcoder_api::ProviderStream {
    group_fixture_stream(
        model,
        ContentBlock::Text {
            text: String::new(),
        },
        ContentDelta::TextDelta {
            text: "We will first identify the safest option.".into(),
        },
        "end_turn",
    )
}

fn group_fixture_stream(
    model: String,
    content_block: ContentBlock,
    delta: ContentDelta,
    stop_reason: &str,
) -> kcoder_api::ProviderStream {
    let usage = Usage {
        input_tokens: 24,
        output_tokens: 8,
        total_tokens: Some(32),
        cache_creation_input_tokens: None,
        cache_read_input_tokens: None,
        iterations: None,
    };
    let events = [
        StreamEvent::MessageStart {
            message: StreamingMessage {
                id: "offline-group".into(),
                role: "assistant".into(),
                content: Vec::new(),
                model,
                stop_reason: None,
                stop_sequence: None,
                usage: None,
            },
        },
        StreamEvent::ContentBlockStart {
            index: 0,
            content_block,
        },
        StreamEvent::ContentBlockDelta { index: 0, delta },
        StreamEvent::ContentBlockStop { index: 0 },
        StreamEvent::MessageDelta {
            delta: MessageDeltaFields {
                stop_reason: Some(stop_reason.into()),
                stop_sequence: None,
                usage: Some(usage),
            },
        },
        StreamEvent::MessageStop,
    ];
    Box::pin(futures::stream::iter(events.into_iter().map(Ok)))
}

async fn wait_room(
    fixture: &mut Fixture,
    client: &mut Client,
    room: &str,
    ready: impl Fn(&Value) -> bool,
) -> Result<Value> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let page = fixture
            .call(client, method::GROUP_CHAT_READ, json!({"roomId":room}))
            .await?;
        if let Some(state) = page["result"].get("room") {
            ensure!(state["paused"].is_null(), "unexpected room pause: {page}");
            if ready(state) {
                return Ok(state.clone());
            }
        }
        ensure!(
            tokio::time::Instant::now() < deadline,
            "room did not reach the expected gate: {page}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn group_decisions_rpc_drives_the_real_native_room_to_edited_finalization() -> Result<()> {
    let provider = Arc::new(OfflineRoom::default());
    let mut fixture = Fixture::with_provider(true, provider.clone())?;
    let mut client = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
        "groupChatPlanTaskV1":true
    }))?;
    let create = fixture.call(&mut client, method::GROUP_CHAT_CREATE, json!({
        "clientRequestId":"native-decision-room", "draft":{
            "charter":{"topic":"Recovery","goal":"Choose a safe recovery plan"},
            "members":[
                {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
                {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
            ],
            "author":0,"language":"en","budget":{"totalTokens":200000}
        }
    })).await?;
    let room = create["result"]["room"]["roomId"]
        .as_str()
        .with_context(|| format!("room creation failed: {create}"))?;
    let history = thread_history_path(&fixture.workspace, room)?;
    let directory = kcoder_state::session_dir_path(history.parent().unwrap(), room);
    *provider.origin.lock().unwrap() = Some((directory, GroupRoomId::new(room)));
    let started = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_START,
            json!({"roomId":room,"expectedSequence":1}),
        )
        .await?;
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    let listing = wait_room(&mut fixture, &mut client, room, |state| {
        state["phase"] == "listing_decisions"
            && state["decisions"]
                .as_array()
                .is_some_and(|items| !items.is_empty())
    })
    .await?;
    let draft = &listing["decisions"][0]["draft"];
    let decision_id = draft["decisionId"].as_str().unwrap();
    let old_revision = json!({"decisionId":decision_id,"optionRevision":draft["optionRevision"]});
    let edited = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_DECISION_UPDATE,
            json!({
                "roomId":room,"expectedSequence":listing["lastSequence"],"decision":old_revision,
                "question":"Which recovery option should we use?",
                "options":[
                    {"optionId":draft["options"][0]["optionId"],"label":"Restore checkpoint"},
                    {"optionId":draft["options"][1]["optionId"],"label":"Replay journal"},
                    {"label":"Use a staged recovery"}
                ]
            }),
        )
        .await?;
    let revised = &edited["result"]["room"];
    assert_eq!(
        revised["decisions"][0]["draft"]["optionRevision"], 2,
        "{edited}"
    );
    assert!(revised["decisions"][0]["draft"]["options"][2]["optionId"].is_string());
    let stale = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_DECISION_CONFIRM,
            json!({
                "roomId":room,"expectedSequence":revised["lastSequence"],"decisions":[old_revision]
            }),
        )
        .await?;
    assert!(stale["error"].is_object(), "{stale}");
    let current_revision = json!({"decisionId":decision_id,"optionRevision":2});
    let confirmed = fixture.call(&mut client, method::GROUP_CHAT_DECISION_CONFIRM, json!({
        "roomId":room,"expectedSequence":revised["lastSequence"],"decisions":[current_revision]
    })).await?;
    assert!(
        confirmed["result"]["room"]["lastSequence"].is_number(),
        "{confirmed}"
    );
    let read_path = kcoder_state::session_dir_path(history.parent().unwrap(), room);
    let voting = wait_room(&mut fixture, &mut client, room, |state| {
        if state["phase"] != "voting" {
            return false;
        }
        let Ok(mut reader) = GroupProjectionReader::open(&read_path, GroupRoomId::new(room)) else {
            return false;
        };
        if reader.refresh().is_err() {
            return false;
        }
        let projection = reader.projection();
        state["lastSequence"].as_u64() == Some(projection.applied_through())
            && projection
                .open_voting()
                .is_some_and(|round| round.receipts.len() == 1)
            && projection.unresolved_calls().any(|call| {
                matches!(
                    call.start.purpose,
                    GroupCallPurpose::Ballot { ballot_revision: 1 }
                )
            })
    })
    .await?;
    let revised_again = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_DECISION_UPDATE,
            json!({
                "roomId":room,"expectedSequence":voting["lastSequence"],"decision":current_revision,
                "question":"Which revised recovery option should we use?",
                "options":voting["decisions"][0]["draft"]["options"],
            }),
        )
        .await?;
    assert_eq!(
        revised_again["result"]["room"]["decisions"][0]["draft"]["optionRevision"], 3,
        "{revised_again}"
    );
    let reopened = wait_room(&mut fixture, &mut client, room, |state| {
        state["phase"] == "listing_decisions"
    })
    .await?;
    let mut void_reader = GroupProjectionReader::open(&read_path, GroupRoomId::new(room))?;
    void_reader.refresh()?;
    let old_round = void_reader
        .projection()
        .voting_round(1)
        .context("missing original voting round")?;
    assert!(matches!(
        old_round.end,
        Some(kcoder_state::group_chat::GroupVotingEnd::Voided { .. })
    ));
    assert_eq!(old_round.receipts.len(), 1);
    assert!(void_reader.projection().calls().any(|call| {
        matches!(
            call.start.purpose,
            GroupCallPurpose::Ballot { ballot_revision: 1 }
        ) && call.settlement.as_ref().is_some_and(|end| {
            end.settled.cancel_reason
                == Some(kcoder_types::group_chat::GroupCallCancelReason::StepAbandoned)
        })
    }));
    let current_revision = json!({"decisionId":decision_id,"optionRevision":3});
    let reconfirmed = fixture.call(&mut client, method::GROUP_CHAT_DECISION_CONFIRM, json!({
        "roomId":room,"expectedSequence":reopened["lastSequence"],"decisions":[current_revision]
    })).await?;
    let confirmation_sequence = reconfirmed["result"]["room"]["lastSequence"]
        .as_u64()
        .with_context(|| format!("decision re-confirmation failed: {reconfirmed}"))?;
    let tally = wait_room(&mut fixture, &mut client, room, |state| {
        state["phase"] == "user_resolving"
    })
    .await?;
    assert_eq!(tally["decisions"][0]["tally"]["validBallots"], 2);
    assert!(tally["decisions"][0]["tally"]["suggested"].is_null());
    assert!(!reveal_contains(&mut fixture, &mut client, room, VOID_BALLOT_REASON).await?);
    let reveal = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_READ,
            json!({
                "roomId":room,"afterSequence":confirmation_sequence
            }),
        )
        .await?;
    assert!(
        reveal["result"]["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "BallotsRevealed"
                && event.to_string().contains(BALLOT_REASON)),
        "{reveal}"
    );
    let chosen = &tally["decisions"][0]["draft"]["options"][0]["optionId"];
    let resolved = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_DECISION_RESOLVE,
            json!({
                "roomId":room,"expectedSequence":tally["lastSequence"],"decision":current_revision,
                "chosen":chosen,"rationale":"The checkpoint has a tested rollback."
            }),
        )
        .await?;
    assert_eq!(
        resolved["result"]["room"]["decisions"][0]["resolution"]["chosen"], *chosen,
        "{resolved}"
    );
    let audited = wait_room(&mut fixture, &mut client, room, |state| {
        state["phase"] == "awaiting_final"
    })
    .await?;
    let version = audited["plan"]["version"].as_u64().unwrap();
    assert!(!audited["plan"]["audits"].as_array().unwrap().is_empty());
    assert!(
        std::process::Command::new("git")
            .args(["init", "--quiet"])
            .current_dir(&fixture.workspace.cwd)
            .status()?
            .success()
    );
    let markdown = "# Final recovery\nRestore the checkpoint and verify the journal.";
    let finalized = fixture.call(&mut client, method::GROUP_CHAT_PLAN_FINALIZE, json!({
        "roomId":room,"expectedSequence":audited["lastSequence"],"planVersion":version,"markdown":markdown
    })).await?;
    let final_room = &finalized["result"]["room"];
    assert_eq!(final_room["phase"], "finalized", "{finalized}");
    assert_eq!(final_room["plan"]["version"], version + 1);
    assert_eq!(final_room["plan"]["markdown"], markdown);
    assert_eq!(final_room["plan"]["editedByUserAfterAudit"], true);
    let durable = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_READ,
            json!({
                "roomId":room,"afterSequence":audited["lastSequence"]
            }),
        )
        .await?;
    // `git init` changed the workspace after the audit: finalization records the baseline
    // it observed before the final plan, so the plan's provenance names that baseline.
    let events = durable["result"]["events"].as_array().unwrap();
    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["kind"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(
        kinds,
        ["PlanEditedByUser", "BaselineChanged", "PlanFinalized"],
        "{durable}"
    );
    assert_ne!(
        events[1]["payload"]["previous"], events[1]["payload"]["current"],
        "{durable}"
    );
    assert_eq!(events[2]["payload"]["baselineChanged"], true);
    assert_eq!(events[2]["payload"]["sha256"], final_room["plan"]["sha256"]);

    // The final plan is handed to one ordinary task thread; the room records the link once.
    let hand_off = |sequence: &Value, request: &str, thread: &str| {
        json!({
            "roomId":room,"expectedSequence":sequence,"clientRequestId":request,
            "planVersion":final_room["plan"]["version"],"planSha256":final_room["plan"]["sha256"],
            "taskThreadId":thread
        })
    };
    let handed = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_PLAN_TO_TASK,
            hand_off(&final_room["lastSequence"], "plantask-1", "thread-7"),
        )
        .await?;
    let handed_room = &handed["result"]["room"];
    assert_eq!(handed_room["phase"], "finalized", "{handed}");
    for (request, thread) in [("plantask-1", "thread-8"), ("plantask-2", "thread-7")] {
        let repeated = fixture
            .call(
                &mut client,
                method::GROUP_CHAT_PLAN_TO_TASK,
                hand_off(&handed_room["lastSequence"], request, thread),
            )
            .await?;
        assert!(repeated["error"].is_object(), "{repeated}");
    }
    let linked = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_READ,
            json!({"roomId":room,"afterSequence":final_room["lastSequence"]}),
        )
        .await?;
    let links: Vec<&Value> = linked["result"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["kind"] == "PlanConverted")
        .collect();
    assert_eq!(links.len(), 1, "{linked}");
    assert_eq!(links[0]["payload"]["taskThreadId"], "thread-7");
    assert_eq!(std::fs::metadata(history)?.len(), 0);
    drop(client);
    fixture.close().await;
    Ok(())
}

async fn reveal_contains(
    fixture: &mut Fixture,
    client: &mut Client,
    room: &str,
    value: &str,
) -> Result<bool> {
    let mut cursor = 0;
    loop {
        let page = fixture
            .call(
                client,
                method::GROUP_CHAT_READ,
                json!({"roomId":room,"afterSequence":cursor}),
            )
            .await?;
        let result = &page["result"];
        if result["events"].to_string().contains(value) {
            return Ok(true);
        }
        cursor = result["nextAfterSequence"]
            .as_u64()
            .context("missing group cursor")?;
        if result["observedThrough"].as_u64() == Some(cursor) {
            return Ok(false);
        }
    }
}

/// The switch is negotiated, durable, idempotent in the sense that repeating the current
/// value is refused, and visible in the room policy for every reader.
#[tokio::test]
async fn group_creation_requires_explicit_policy_opt_in_and_keeps_legacy_retries_stable()
-> Result<()> {
    let mut fixture = Fixture::with_provider(true, Arc::new(OfflineRoom::default()))?;
    let mut legacy = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
        "groupChatArbitrationV1":true
    }))?;
    let params = json!({"clientRequestId":"legacy-policy-room", "draft":{
        "charter":{"topic":"Recovery","goal":"Choose a safe recovery plan"},
        "members":[
            {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
            {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
        ],"author":0,"language":"en","budget":{}
    }});
    let mut versioned = params.clone();
    versioned["decisionPolicyV2"] = json!(true);
    let denied = fixture
        .call(&mut legacy, method::GROUP_CHAT_CREATE, versioned.clone())
        .await?;
    assert_eq!(
        denied["error"]["message"], "GROUP_CHAT_DISABLED",
        "{denied}"
    );
    let original = fixture
        .call(&mut legacy, method::GROUP_CHAT_CREATE, params.clone())
        .await?;
    let room = &original["result"]["room"];
    assert!(room["roomId"].is_string(), "{original}");
    assert!(
        room["policy"].get("decisionPolicyVersion").is_none(),
        "{original}"
    );
    let mut modern = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
        "groupChatArbitrationV1":true,"groupChatDecisionPolicyV2":true
    }))?;
    let replay = fixture
        .call(&mut modern, method::GROUP_CHAT_CREATE, params)
        .await?;
    assert_eq!(&replay["result"]["room"], room, "{replay}");
    let changed = fixture
        .call(&mut modern, method::GROUP_CHAT_CREATE, versioned.clone())
        .await?;
    assert_eq!(
        changed["error"]["message"], "GROUP_CHAT_CREATION_REQUEST_CONFLICT",
        "{changed}"
    );
    versioned["clientRequestId"] = json!("explicit-policy-room");
    let created = fixture
        .call(&mut modern, method::GROUP_CHAT_CREATE, versioned)
        .await?;
    assert_eq!(
        created["result"]["room"]["policy"]["decisionPolicyVersion"], 2,
        "{created}"
    );
    Ok(())
}

#[tokio::test]
async fn group_arbitration_rpc_switches_model_auto_arbitration_once_per_change() -> Result<()> {
    let provider = Arc::new(OfflineRoom::default());
    let mut fixture = Fixture::with_provider(true, provider)?;
    let mut client = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
        "groupChatArbitrationV1":true,"groupChatDecisionPolicyV2":true
    }))?;
    let create = fixture.call(&mut client, method::GROUP_CHAT_CREATE, json!({
        "clientRequestId":"arbitration-room", "decisionPolicyV2":true, "draft":{
            "charter":{"topic":"Recovery","goal":"Choose a safe recovery plan"},
            "members":[
                {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
                {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
            ],
            "author":0,"language":"en","budget":{"totalTokens":200000}
        }
    })).await?;
    let room = create["result"]["room"]["roomId"]
        .as_str()
        .with_context(|| format!("room creation failed: {create}"))?
        .to_owned();
    // The shared fixture keeps the manual gates, so the room starts with the switch off.
    assert_ne!(
        create["result"]["room"]["policy"]["autoAdoptDecisions"],
        json!(true)
    );

    let mut legacy = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true
    }))?;
    let denied = fixture
        .call(
            &mut legacy,
            method::GROUP_CHAT_ARBITRATION_SET,
            json!({"roomId":room,"expectedSequence":1,"enabled":true}),
        )
        .await?;
    assert_eq!(
        denied["error"]["message"], "GROUP_CHAT_DISABLED",
        "{denied}"
    );

    let switched = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_ARBITRATION_SET,
            json!({"roomId":room,"expectedSequence":1,"enabled":true}),
        )
        .await?;
    let state = &switched["result"]["room"];
    assert_eq!(state["policy"]["autoAdoptDecisions"], true, "{switched}");
    assert_eq!(state["lastSequence"], 2, "{switched}");
    let read = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_READ,
            json!({"roomId":room,"afterSequence":1}),
        )
        .await?;
    let events = read["result"]["events"].as_array().unwrap();
    assert_eq!(events.len(), 1, "{read}");
    assert_eq!(events[0]["kind"], "AutoArbitrationChanged");
    assert_eq!(events[0]["payload"]["enabled"], true);

    let repeated = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_ARBITRATION_SET,
            json!({"roomId":room,"expectedSequence":2,"enabled":true}),
        )
        .await?;
    assert!(repeated["error"].is_object(), "{repeated}");
    drop(client);
    drop(legacy);
    fixture.close().await;
    Ok(())
}

/// A room started from a conversation carries a snapshot of that conversation's visible
/// messages to its members and host; the conversation itself is untouched.
#[tokio::test]
async fn a_room_started_from_a_conversation_carries_its_visible_messages() -> Result<()> {
    let provider = Arc::new(OfflineRoom::default());
    let mut fixture = Fixture::with_provider(true, provider)?;
    let mut client = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true,
        "groupChatSourceConversationV1":true
    }))?;
    // The conversation is an ordinary thread started by an ordinary client; an
    // integration-scoped group client cannot start task threads without a native source.
    let mut conversation = fixture.client()?;
    let start = fixture
        .call(&mut conversation, "thread/start", json!({}))
        .await?;
    let thread = start["result"]["thread"]["id"]
        .as_str()
        .with_context(|| format!("thread start failed: {start}"))?
        .to_owned();
    let engine = fixture.manager.engine(&thread).context("missing thread")?;
    engine.state.add_message(kcoder_types::Message::user_text(
        "Which storage should we use?",
    ));
    engine
        .state
        .add_message(kcoder_types::Message::assistant_text(
            "Compare the journal and the snapshot store.",
        ));
    engine.state.save_history()?;
    let history = std::fs::read(engine.state.history_path().context("history")?)?;
    let draft = json!({
        "charter":{"topic":"","goal":""},
        "members":[
            {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
            {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
        ],
        "author":0,"language":"en","budget":{}
    });
    let request = json!({
        "clientRequestId":"from-conversation","sourceThreadId":thread,"draft":draft
    });

    let mut legacy = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatRuntimeV1":true
    }))?;
    let denied = fixture
        .call(&mut legacy, method::GROUP_CHAT_CREATE, request.clone())
        .await?;
    assert_eq!(
        denied["error"]["message"], "GROUP_CHAT_DISABLED",
        "{denied}"
    );

    let created = fixture
        .call(&mut client, method::GROUP_CHAT_CREATE, request.clone())
        .await?;
    let source = &created["result"]["room"]["charter"]["source"];
    assert_eq!(source["threadId"], thread.as_str(), "{created}");
    assert_eq!(source["messages"], 2, "{created}");
    assert_eq!(source["truncated"], false, "{created}");
    assert_eq!(
        source["transcript"],
        "User: Which storage should we use?\n\nAssistant: Compare the journal and the snapshot store.",
        "{created}"
    );
    // The same request is the same room, and the conversation is unchanged.
    let repeated = fixture
        .call(&mut client, method::GROUP_CHAT_CREATE, request)
        .await?;
    assert_eq!(
        repeated["result"]["room"]["roomId"],
        created["result"]["room"]["roomId"]
    );
    assert_eq!(
        std::fs::read(engine.state.history_path().context("history")?)?,
        history
    );
    drop(client);
    drop(legacy);
    drop(conversation);
    fixture.close().await;
    Ok(())
}
