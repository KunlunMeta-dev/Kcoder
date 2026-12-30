//! Owns logical group clients within one authenticated Gateway transport.

use super::*;
use kcoder_app_protocol::group_chat::{
    CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1, GroupChatGatewayCloseParams,
    GroupChatGatewayRequestParams,
};
use std::collections::BTreeMap;

const MAX_PEERS: usize = 64;
const MAX_PEER_ID: u64 = (1 << 53) - 1;

/// The verified OS-local parent holding this process's profile and workspace.
struct Authority(
    Arc<dyn crate::app_server::native_component_parent::NativeComponentParentAuthority>,
);

impl Authority {
    fn verify(&self, native: &NativeIntegrationContext) -> Result<()> {
        native.verify()?;
        self.0.verify_native_component_roots(
            native.profile()?,
            &PrivateDirectory::open_existing(native.workspace_path()?)?,
        )
    }
}

#[derive(Default)]
pub(in crate::app_server) struct GatewayPeers {
    authority: Option<Authority>,
    highest: u64,
    peers: BTreeMap<u64, Peer>,
}

impl std::fmt::Debug for GatewayPeers {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("GroupGatewayPeers")
    }
}

struct Peer {
    client: GroupRuntimeClient,
    observations: GroupObservations,
    events: bool,
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.client.lifetime.cancel();
    }
}

pub(in crate::app_server) fn supports_private_method(name: &str) -> bool {
    matches!(
        name,
        method::GROUP_CHAT_GATEWAY_REQUEST | method::GROUP_CHAT_GATEWAY_CLOSE
    )
}

pub(in crate::app_server) fn configure_gateway(
    state: &mut ConnectionState,
    params: &Value,
    response: &mut Value,
    parent: Option<
        Arc<dyn crate::app_server::native_component_parent::NativeComponentParentAuthority>,
    >,
) {
    if response.get("error").is_some()
        || params["capabilities"]["experimental"][CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1] != true
    {
        return;
    }
    if let Some(authority) = parent.map(Authority) {
        state.group_chat_gateway.authority = state
            .integration_context
            .as_ref()
            .filter(|native| state.group_chat_setup_v1 && authority.verify(native).is_ok())
            .map(|_| authority);
    }
    project_capability(state, response);
}

fn project_capability(state: &ConnectionState, response: &mut Value) {
    let experimental = &mut response["result"]["capabilities"]["experimental"];
    let enabled = state.group_chat_gateway.enabled();
    experimental[CAPABILITY_GROUP_CHAT_GATEWAY_PEERS_V1] = json!(enabled);
    if enabled {
        for (capability, negotiated) in [
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_CALL_PROCESS_V1,
                state.group_chat_call_process_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_FOLLOW_UP_V1,
                state.group_chat_follow_up_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_ABANDON_STEP_V1,
                state.group_chat_abandon_step_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_CONSULT_V1,
                state.group_chat_consult_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_ARBITRATION_V1,
                state.group_chat_arbitration_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_DECISION_POLICY_V2,
                state.group_chat_decision_policy_v2,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_PLAN_TASK_V1,
                state.group_chat_plan_task_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_SOURCE_V1,
                state.group_chat_source_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_WORKSPACE_V1,
                state.group_chat_workspace_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_CHARTER_UPDATE_V1,
                state.group_chat_charter_update_v1,
            ),
            (
                kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_MEMBER_JOIN_V1,
                state.group_chat_member_join_v1,
            ),
        ] {
            if let Some(value) = experimental.get_mut(capability) {
                *value = json!(negotiated);
            }
        }
        if let Some(value) = experimental
            .get_mut(kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_AUTHOR_CONTROL_V1)
        {
            *value = json!(state.group_chat_author_control_v1);
        }
        if let Some(value) =
            experimental.get_mut(kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_CLOSE_V1)
        {
            *value = json!(state.group_chat_close_v1);
        }
        if let Some(value) =
            experimental.get_mut(kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_DELETE_V1)
        {
            *value = json!(state.group_chat_delete_v1);
        }
        for capability in [
            kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_RUNTIME_V1,
            kcoder_app_protocol::group_chat::CAPABILITY_GROUP_CHAT_EVENTS_V1,
        ] {
            if let Some(value) = experimental.get_mut(capability) {
                *value = json!(false);
            }
        }
    }
}

impl GatewayPeers {
    pub(in crate::app_server) fn enabled(&self) -> bool {
        self.authority.is_some()
    }

    pub(in crate::app_server) async fn close(&mut self) {
        let peers = std::mem::take(&mut self.peers);
        for peer in peers.values() {
            peer.client.lifetime.cancel();
        }
        for (_, mut peer) in peers {
            peer.observations.close().await;
        }
    }

    fn lookup(&mut self, id: u64, events: bool, lifetime: &CancellationToken) -> Option<&mut Peer> {
        if !(1..=MAX_PEER_ID).contains(&id) {
            return None;
        }
        if id > self.highest {
            self.highest = id;
            if self.peers.len() == MAX_PEERS {
                return None;
            }
            self.peers.insert(
                id,
                Peer {
                    client: GroupRuntimeClient {
                        owner: Arc::new(()),
                        lifetime: lifetime.child_token(),
                    },
                    observations: GroupObservations::default(),
                    events,
                },
            );
        }
        self.peers.get_mut(&id).filter(|peer| peer.events == events)
    }

    pub(super) async fn dispatch(
        &mut self,
        (name, id, params): (&str, Value, Value),
        native: &NativeIntegrationContext,
        lifetime: &CancellationToken,
        context: RequestContext<'_>,
        features: RoomFeatures,
    ) -> Result<DispatchControl> {
        let out = context.outbound;
        if self
            .authority
            .as_ref()
            .is_none_or(|authority| authority.verify(native).is_err())
        {
            self.close().await;
            send(
                out,
                error_response(id, -32001, "GROUP_CHAT_AUTHORITY_UNAVAILABLE"),
            )
            .await?;
            return Ok(DispatchControl::Continue);
        }
        if name == method::GROUP_CHAT_GATEWAY_CLOSE {
            let reply = match serde_json::from_value::<GroupChatGatewayCloseParams>(params) {
                Ok(close) if (1..=MAX_PEER_ID).contains(&close.peer_id) => {
                    self.highest = self.highest.max(close.peer_id);
                    if let Some(mut peer) = self.peers.remove(&close.peer_id) {
                        peer.client.lifetime.cancel();
                        peer.observations.close().await;
                    }
                    success_response(id, json!(true))
                }
                _ => error_response(id, -32602, "GROUP_CHAT_INVALID_REQUEST"),
            };
            send(out, reply).await?;
            return Ok(DispatchControl::Continue);
        }
        let request = serde_json::from_value::<GroupChatGatewayRequestParams>(params)
            .ok()
            .filter(|request| {
                request.method == method::GROUP_CHAT_READ
                    || features.call_process && request.method == method::GROUP_CHAT_CALL_PROCESS
                    || features.list && request.method == method::GROUP_CHAT_LIST
                    || request.method == method::GROUP_CHAT_DELETE
                    || execution::supports_runtime_method(&request.method)
            });
        let Some(request) = request else {
            send(
                out,
                error_response(id, -32602, "GROUP_CHAT_INVALID_REQUEST"),
            )
            .await?;
            return Ok(DispatchControl::Continue);
        };
        let Some(peer) = self.lookup(request.peer_id, request.events, lifetime) else {
            send(
                out,
                error_response(id, -32000, "GROUP_CHAT_PEER_UNAVAILABLE"),
            )
            .await?;
            return Ok(DispatchControl::Continue);
        };
        let caller = Caller {
            native,
            client: peer.client.clone(),
            runtime: true,
            features,
            audience: peer
                .events
                .then_some(events::Audience::Gateway(request.peer_id)),
        };
        dispatch_public(
            &request.method,
            id,
            request.params,
            context,
            caller,
            &mut peer.observations,
        )
        .await
    }
}
