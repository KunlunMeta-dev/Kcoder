//! A room created with only members and a host has no topic until the user gives one.
use super::*;

/// Accepts member calls and never answers, so the meeting stays where the test left it.
#[derive(Default)]
struct HoldingModel;

impl kcoder_api::Provider for HoldingModel {
    fn name(&self) -> &'static str {
        "group-blank-room-offline"
    }
    fn supports_private_requests(&self) -> bool {
        true
    }
    fn stream_messages(
        &self,
        _: kcoder_types::MessagesRequest,
    ) -> std::result::Result<kcoder_api::ProviderStream, kcoder_api::ApiErrorKind> {
        Ok(Box::pin(futures::stream::pending()))
    }
}

#[tokio::test]
async fn group_blank_room_gets_its_topic_in_the_room_before_it_can_start() -> Result<()> {
    let mut fixture = Fixture::with_provider(true, Arc::new(HoldingModel))?;
    let mut client = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true, "groupChatSetupV1":true, "groupChatRuntimeV1":true,
        "groupChatEventsV1":true, "groupChatListV1":true, "groupChatCharterUpdateV1":true
    }))?;
    let created = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_CREATE,
            json!({
                "clientRequestId":"blank-room-1", "draft":{
                    "charter":{"topic":"","goal":""},
                    "members":[
                        {"displayName":"Architect","workMode":"kcoder","provider":"offline","model":"fixture-model"},
                        {"displayName":"Reviewer","workMode":"kcoder","provider":"offline","model":"fixture-model"}
                    ],
                    "author":0, "language":"en"
                }
            }),
        )
        .await?;
    let room = created["result"]["room"].clone();
    assert_eq!(room["phase"], "configuring", "{created}");
    assert_eq!(room["charter"]["topic"], "");
    assert!(
        room["budget"].get("totalTokens").is_none()
            && room["budget"].get("discussionMessages").is_none(),
        "a draft without limits creates a room without product limits: {room}"
    );
    let room_id = room["roomId"].as_str().context("blank room id")?.to_owned();

    let refused = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_START,
            json!({"roomId":room_id,"expectedSequence":1}),
        )
        .await?;
    assert_eq!(
        refused["error"]["message"], "GROUP_CHAT_TOPIC_REQUIRED",
        "{refused}"
    );

    let updated = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_CHARTER_UPDATE,
            json!({"roomId":room_id,"expectedSequence":1,
                "charter":{"topic":"Discuss storage","goal":""}}),
        )
        .await?;
    let room = &updated["result"]["room"];
    assert_eq!(room["phase"], "configuring", "{updated}");
    assert_eq!(room["charter"]["topic"], "Discuss storage");
    let sequence = room["lastSequence"].as_u64().context("updated sequence")?;

    let listed = fixture
        .call(&mut client, method::GROUP_CHAT_LIST, json!({}))
        .await?;
    assert_eq!(
        listed["result"]["rooms"][0]["topic"], "Discuss storage",
        "the list shows the topic given in the room: {listed}"
    );
    // Without the workspace capability the list does not name Native's workspace.
    assert!(listed["result"].get("workspacePath").is_none(), "{listed}");
    let mut placing = fixture.client_with_capabilities(json!({
        "integrationScopeV1":true,"groupChatSetupV1":true,"groupChatListV1":true,
        "groupChatWorkspaceV1":true
    }))?;
    let named = fixture
        .call(&mut placing, method::GROUP_CHAT_LIST, json!({}))
        .await?;
    let listed_workspace = named["result"]["workspacePath"]
        .as_str()
        .with_context(|| format!("list without workspace: {named}"))?;
    assert_eq!(
        dunce::canonicalize(listed_workspace)?,
        dunce::canonicalize(&fixture.workspace.cwd)?,
        "{named}"
    );
    drop(placing);

    let started = fixture
        .call(
            &mut client,
            method::GROUP_CHAT_START,
            json!({"roomId":room_id,"expectedSequence":sequence}),
        )
        .await?;
    assert_eq!(started["result"]["room"]["phase"], "proposing", "{started}");
    Ok(())
}
