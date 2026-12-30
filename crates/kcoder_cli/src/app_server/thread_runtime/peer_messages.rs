//! Runtime-owned source endpoints; a refresh replaces facts, never cached authorization.
use super::*;
use crate::{
    app_server::session_messages::service::PeerMessageService,
    peer_sessions::{BoundPeerSource, PeerSourceEndpoint},
};

impl ThreadRuntime {
    fn peer_receiver(
        &self,
        service: &Arc<PeerMessageService>,
        bridge: Option<&Arc<super::super::session_messages::backchannel::PeerRouterBackchannel>>,
        target: Arc<BoundPeerSource>,
    ) -> anyhow::Result<Arc<dyn kcoder_engine::peer_message_runtime::PeerMessageHost>> {
        use super::super::session_messages::{
            backchannel::PeerTargetBackchannel, delivery::DestinationPeerMessageDriver,
            remote_delivery::RoutedPeerDeliveryResolver,
        };

        let lease = self.lease.native_witness()?;
        let Some(bridge) =
            bridge.filter(|bridge| bridge.available() && service.has_private_parent())
        else {
            return crate::peer_sessions::destination_host(
                &self.engine,
                service.clone(),
                lease,
                target,
            );
        };
        let caller = Arc::new(PeerTargetBackchannel::capture(
            bridge.clone(),
            service.clone(),
            &self.engine,
            lease,
        )?);
        target.set_target_verifier(caller.clone())?;
        let resolver = Arc::new(RoutedPeerDeliveryResolver::new(
            service.clone(),
            caller,
            crate::peer_sessions::local_delivery_resolver(target),
        ));
        Ok(Arc::new(DestinationPeerMessageDriver::new(
            self.engine.state.clone(),
            self.engine.state.inspection_lifecycle_identity(),
            self.lease.native_witness()?,
            service.mailbox()?,
            resolver,
        )?))
    }

    pub(super) fn refresh_peer_source(
        &mut self,
        service: &Arc<PeerMessageService>,
        bridge: Option<&Arc<super::super::session_messages::backchannel::PeerRouterBackchannel>>,
    ) {
        let allowed = !self.ephemeral
            && self.engine.is_independent_discovery_session()
            && service.policy().is_ok_and(|policy| policy.enabled);
        if !allowed {
            if let Some(endpoint) = &self.peer_source
                && let Ok(source) = endpoint.source()
            {
                source.revoke();
            }
            return;
        }
        let result = (|| -> anyhow::Result<()> {
            let lease = self.lease.native_witness()?;
            if let Some(endpoint) = &self.peer_source {
                endpoint.refresh(&self.engine, lease)?;
            } else {
                let bound = BoundPeerSource::capture(&self.engine, service.clone(), lease)?;
                self.peer_source = Some(PeerSourceEndpoint::bind(bound)?);
            }
            let target = self
                .peer_source
                .as_ref()
                .context("peer_source_binding_unavailable")?
                .source()?;
            crate::peer_sessions::turn_retirement::bind(
                &mut self.lease,
                &self.engine,
                Some(&target),
            );
            if self.local_peer_hosts {
                crate::peer_sessions::install_local_target_hosts(
                    &mut self.engine,
                    &target,
                    self.lease.native_witness()?,
                )?;
                if let Some(scheduler) = &self.background_followup_scheduler {
                    scheduler.replace_engine(&self.engine, self.lease.target())?;
                }
                return Ok(());
            }
            let receiver = self.peer_receiver(service, bridge, target)?;
            self.engine = self.engine.clone().with_peer_message_host(receiver);
            if let Some(scheduler) = &self.background_followup_scheduler {
                scheduler.replace_engine(&self.engine, self.lease.target())?;
            }
            Ok(())
        })();
        if result.is_err() {
            if let Some(endpoint) = &self.peer_source
                && let Ok(source) = endpoint.source()
            {
                source.revoke();
            }
            tracing::warn!(
                code = "peer_source_binding_unavailable",
                "Peer source requires reconciliation"
            );
        }
    }
}
impl ThreadManager {
    pub(in crate::app_server) fn peer_read_backchannel(
        &self,
    ) -> Option<Arc<super::super::session_messages::backchannel::PeerRouterBackchannel>> {
        self.peer_bridge.clone()
    }
    pub(in crate::app_server) fn configure_peer_services(
        &mut self,
        service: Arc<PeerMessageService>,
        bridge: Option<Arc<super::super::session_messages::backchannel::PeerRouterBackchannel>>,
    ) {
        for runtime in self.runtimes.values_mut() {
            runtime.refresh_peer_source(&service, bridge.as_ref());
        }
        self.peer_service = Some(service);
        self.peer_bridge = bridge;
    }
}

impl ThreadManager {
    /// Called only after the host verified the actual tool and active attempt.
    /// A missing locator is repairable, a changed or revoked owner is not.
    pub(in crate::app_server) fn peer_source_for_send(
        &mut self,
        service: &Arc<PeerMessageService>,
        call: &kcoder_tools::session_messages::SessionMessageCall,
        input: &serde_json::Value,
    ) -> anyhow::Result<(
        kcoder_types::session_address::SessionAddressV1,
        Arc<dyn super::super::session_messages::service::LivePeerSource>,
        bool,
    )> {
        use super::super::session_messages::service::LivePeerSource;
        use anyhow::ensure;
        ensure!(
            self.peer_service
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, service)),
            "peer_source_service_changed"
        );
        let id = call.state().session_id();
        let runtime = self
            .runtimes
            .get_mut(&id)
            .context("peer_source_owner_closed")?;
        ensure!(
            !runtime.ephemeral
                && runtime.engine.state.shares_state_with(call.state())
                && call.is_current(),
            "peer_source_owner_changed"
        );
        if runtime.peer_source.is_none() {
            ensure!(
                runtime.engine.is_independent_discovery_session()
                    && service.workspace_matches(&runtime.engine.state.cwd())
                    && runtime
                        .engine
                        .active_tool_registry()
                        .get(call.tool_name())
                        .is_some_and(|t| call.matches_registered_tool(t.as_ref())),
                "peer_source_call_contribution_changed"
            );
            ensure!(
                !runtime
                    .engine
                    .permissions
                    .try_read()
                    .map_err(|_| anyhow::anyhow!("peer_source_permissions_busy"))?
                    .is_explicitly_denied(call.tool_name(), input),
                "peer_source_permission_denied"
            );
            service.load_existing_sender()?;
        }
        let address = service.address(&id)?;
        let registered = service.local_source(&address)?;
        if let Some(endpoint) = runtime.peer_source.as_ref() {
            ensure!(endpoint.is_live(), "peer_source_endpoint_absent");
            let source = endpoint.source()?;
            ensure!(!source.communication_revoked(), "peer_source_owner_closed");
            ensure!(
                Arc::ptr_eq(source.service(), service)
                    && source.owner().same_lifecycle(call.owner())
                    && source.state().shares_state_with(call.state()),
                "peer_source_owner_changed"
            );
            let owned: Arc<dyn LivePeerSource> = source.clone();
            if let Some(current) = registered {
                ensure!(
                    Arc::ptr_eq(&current, &owned),
                    "peer_source_registry_changed"
                );
                return Ok((address, current, false));
            }
            source.check_message_call(call, input)?;
            ensure!(
                source.address()? == address,
                "peer_message_source_scope_changed"
            );
            service.restore_live_source(owned.clone())?;
            return Ok((address, owned, true));
        }
        ensure!(registered.is_none(), "peer_source_registry_changed");
        let lease = runtime
            .lease
            .native_witness()
            .context("peer_source_lease_unavailable")?;
        let source = BoundPeerSource::capture(&runtime.engine, service.clone(), lease)?;
        source.check_message_call(call, input)?;
        ensure!(
            source.address()? == address,
            "peer_message_source_scope_changed"
        );
        let endpoint =
            PeerSourceEndpoint::bind(source.clone()).context("peer_source_endpoint_bind_failed")?;
        ensure!(endpoint.is_live(), "peer_source_endpoint_absent");
        let receiver = runtime.peer_receiver(service, self.peer_bridge.as_ref(), source.clone())?;
        source.check_message_call(call, input)?;
        // The current turn retains its captured engine. Publish only the inbox
        // for the next idle boundary without changing the scheduler's source.
        if let Some(scheduler) = &runtime.background_followup_scheduler {
            scheduler.attach_peer_receiver(
                &runtime.engine,
                runtime.lease.target(),
                receiver.clone(),
            )?;
        }
        runtime.engine = runtime.engine.clone().with_peer_message_host(receiver);
        crate::peer_sessions::turn_retirement::bind(
            &mut runtime.lease,
            &runtime.engine,
            Some(&source),
        );
        runtime.peer_source = Some(endpoint);
        runtime.background_followups.notify.notify_one();
        Ok((address, source, true))
    }
}
