//! Per-turn exposure of the `local_knowledge_search` tool.
//!
//! The execution host installs a [`KnowledgeServerFactory`] and, at the start of each turn,
//! a snapshot of the session's knowledge base selection together with whether any selected
//! connection is active. A supported host exposes the tool only with a non-empty active
//! selection. Removing a knowledge base narrows the running turn immediately; additions wait
//! for the next turn.
use crate::QueryEngine;
use kcoder_tools::ToolRegistry;
use kcoder_tools::knowledge_server::{
    KNOWLEDGE_SERVER_TOOL_NAME, KnowledgeServerAccess, KnowledgeServerAdmission,
    KnowledgeServerRefusal, KnowledgeServerTool, KnowledgeServerTurnResults, MAX_CALLS_PER_TURN,
};
use kcoder_types::knowledge_hub::KnowledgeHubSessionScope;
use std::sync::{Arc, Mutex};

pub trait KnowledgeServerFactory: Send + Sync {
    /// Bind host read access to the actual Engine producing a ToolContext.
    fn bind(&self, actual: &QueryEngine) -> Arc<dyn KnowledgeServerAccess>;
}

#[derive(Debug, Clone)]
struct TurnSnapshot {
    id: u64,
    scopes: Vec<KnowledgeHubSessionScope>,
    any_active: bool,
    calls: u32,
    project: bool,
    returned: Arc<KnowledgeServerTurnResults>,
}

#[derive(Debug, Default)]
struct SelectionInner {
    /// The session's current selection, updated when the user changes it.
    live: Option<Vec<KnowledgeHubSessionScope>>,
    turn: Option<TurnSnapshot>,
    next_turn: u64,
}

/// Shared by every clone of one session Engine; never inherited by sub-agent engines.
#[derive(Debug, Clone, Default)]
pub struct KnowledgeServerSelection(Arc<Mutex<SelectionInner>>);

/// Clears the turn snapshot when the turn that installed it ends.
#[must_use = "the knowledge server snapshot lasts while this guard is alive"]
pub struct KnowledgeServerTurnGuard {
    selection: KnowledgeServerSelection,
    id: u64,
}

impl Drop for KnowledgeServerTurnGuard {
    fn drop(&mut self) {
        let mut inner = self.selection.lock();
        if inner.turn.as_ref().is_some_and(|turn| turn.id == self.id) {
            inner.turn = None;
        }
    }
}

/// `snapshot` narrowed to knowledge bases still present in `live`.
fn narrow(
    snapshot: &[KnowledgeHubSessionScope],
    live: Option<&Vec<KnowledgeHubSessionScope>>,
) -> Vec<KnowledgeHubSessionScope> {
    let Some(live) = live else {
        return snapshot.to_vec();
    };
    snapshot
        .iter()
        .filter_map(|scope| {
            let current = live.iter().find(|candidate| {
                candidate.connection_id == scope.connection_id
                    && candidate.workspace_id == scope.workspace_id
            })?;
            let kb_ids: Vec<String> = scope
                .kb_ids
                .iter()
                .filter(|kb| current.kb_ids.contains(kb))
                .cloned()
                .collect();
            (!kb_ids.is_empty()).then(|| KnowledgeHubSessionScope {
                kb_ids,
                ..scope.clone()
            })
        })
        .collect()
}

impl KnowledgeServerSelection {
    fn lock(&self) -> std::sync::MutexGuard<'_, SelectionInner> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Record the session's current selection (after the user saved a change).
    pub fn set_live(&self, scopes: Vec<KnowledgeHubSessionScope>) {
        self.lock().live = Some(scopes);
    }

    /// Fix this turn's selection. `any_active` reports whether at least one selected
    /// connection was signed in when the turn started.
    pub fn begin_turn(
        &self,
        scopes: Vec<KnowledgeHubSessionScope>,
        any_active: bool,
    ) -> KnowledgeServerTurnGuard {
        self.begin_selection(scopes, any_active, false)
    }

    /// A project default is ephemeral. An explicit session choice takes priority.
    pub fn begin_project_turn(
        &self,
        scopes: Vec<KnowledgeHubSessionScope>,
        any_active: bool,
    ) -> KnowledgeServerTurnGuard {
        self.begin_selection(scopes, any_active, true)
    }

    fn begin_selection(
        &self,
        scopes: Vec<KnowledgeHubSessionScope>,
        any_active: bool,
        project: bool,
    ) -> KnowledgeServerTurnGuard {
        let mut inner = self.lock();
        inner.next_turn += 1;
        let id = inner.next_turn;
        inner.live = Some(scopes.clone());
        inner.turn = Some(TurnSnapshot {
            id,
            scopes,
            any_active,
            calls: 0,
            project,
            returned: Arc::default(),
        });
        KnowledgeServerTurnGuard {
            selection: self.clone(),
            id,
        }
    }

    /// Whether this turn has an active selection eligible for discovery by the model.
    fn visible(&self) -> bool {
        let inner = self.lock();
        inner.turn.as_ref().is_some_and(|turn| {
            turn.any_active && !narrow(&turn.scopes, inner.live.as_ref()).is_empty()
        })
    }

    /// Admit one call and bind it to the current turn's selection and returned results.
    pub fn admit(&self) -> Result<KnowledgeServerAdmission, KnowledgeServerRefusal> {
        self.admit_with_project(Vec::new)
    }

    pub fn admit_with_project(
        &self,
        read: impl FnOnce() -> Vec<KnowledgeHubSessionScope>,
    ) -> Result<KnowledgeServerAdmission, KnowledgeServerRefusal> {
        let mut inner = self.lock();
        // Only project grants require I/O. Recheck the same turn after yielding
        // the lock so a late read cannot borrow the next turn's session grant.
        if let Some(id) = inner.turn.as_ref().filter(|t| t.project).map(|t| t.id) {
            drop(inner);
            let current = read();
            inner = self.lock();
            let Some(turn) = inner.turn.as_mut().filter(|t| t.id == id) else {
                return Err(KnowledgeServerRefusal::SelectionRequired);
            };
            turn.scopes = narrow(&turn.scopes, Some(&current));
        }
        let live = inner.live.clone();
        let Some(turn) = inner.turn.as_mut() else {
            return Err(KnowledgeServerRefusal::SelectionRequired);
        };
        let scopes = narrow(&turn.scopes, live.as_ref());
        if !turn.any_active || scopes.is_empty() {
            return Err(KnowledgeServerRefusal::SelectionRequired);
        }
        if turn.calls >= MAX_CALLS_PER_TURN {
            return Err(KnowledgeServerRefusal::BudgetExceeded {
                limit: MAX_CALLS_PER_TURN,
            });
        }
        turn.calls += 1;
        Ok(KnowledgeServerAdmission {
            scopes,
            returned: turn.returned.clone(),
        })
    }
}

impl QueryEngine {
    pub fn with_knowledge_server_factory(
        mut self,
        factory: Arc<dyn KnowledgeServerFactory>,
    ) -> Self {
        if self.knowledge_server_factory.is_none() {
            self.knowledge_server_factory = Some(factory);
        }
        self
    }

    pub fn knowledge_server_selection(&self) -> &KnowledgeServerSelection {
        &self.knowledge_server_selection
    }

    pub(crate) fn knowledge_server_access(&self) -> Option<Arc<dyn KnowledgeServerAccess>> {
        self.knowledge_server_factory
            .as_ref()
            .map(|factory| factory.bind(self))
    }

    /// Attach knowledge search only for an eligible turn with selected sources.
    pub(crate) fn knowledge_server_tools(&self, registry: ToolRegistry) -> ToolRegistry {
        let registry = registry.filtered_out_by_patterns(&[KNOWLEDGE_SERVER_TOOL_NAME.into()]);
        if self.knowledge_server_factory.is_none()
            || self.subagent_runtime_control.is_some()
            || self.subagent_system_prompt.is_some()
            || self.agent_depth() > 0
            || !self.knowledge_server_selection.visible()
        {
            return registry;
        }
        let settings = crate::recover_read_lock(&self.settings, "settings");
        if matches!(
            settings.tools.profile,
            kcoder_config::ToolProfile::Nano | kcoder_config::ToolProfile::None
        ) || ToolRegistry::name_is_disabled(KNOWLEDGE_SERVER_TOOL_NAME, &settings.tools.disabled)
        {
            return registry;
        }
        registry.register(KnowledgeServerTool)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::engine_builder::TestEngineBuilder;
    use async_trait::async_trait;
    use kcoder_tools::ToolContext;
    use kcoder_tools::knowledge_server::{
        KnowledgeServerConnection, KnowledgeServerSearchResult, KnowledgeServerTarget,
    };
    use kcoder_types::knowledge_hub::*;

    struct NoAccess;
    #[async_trait]
    impl KnowledgeServerAccess for NoAccess {
        fn admit(
            &self,
            _: &ToolContext,
        ) -> Result<KnowledgeServerAdmission, KnowledgeServerRefusal> {
            Err(KnowledgeServerRefusal::SelectionRequired)
        }
        async fn connections(&self) -> Result<Vec<KnowledgeServerConnection>, KnowledgeHubError> {
            unreachable!()
        }
        async fn knowledge_base(
            &self,
            _: &KnowledgeServerTarget,
            _: &str,
        ) -> Result<KnowledgeHubKnowledgeBase, KnowledgeHubError> {
            unreachable!()
        }
        async fn search(
            &self,
            _: &KnowledgeServerTarget,
            _: &[String],
            _: &str,
            _: u32,
            _: Option<bool>,
        ) -> Result<KnowledgeServerSearchResult, KnowledgeHubError> {
            unreachable!()
        }
        async fn document(
            &self,
            _: &KnowledgeServerTarget,
            _: &str,
        ) -> Result<KnowledgeHubDocument, KnowledgeHubError> {
            unreachable!()
        }
        async fn chunks(
            &self,
            _: &KnowledgeServerTarget,
            _: &str,
            _: Option<&str>,
            _: u32,
        ) -> Result<(Vec<KnowledgeHubChunk>, Option<String>), KnowledgeHubError> {
            unreachable!()
        }
        async fn chunk(
            &self,
            _: &KnowledgeServerTarget,
            _: &str,
        ) -> Result<KnowledgeHubChunk, KnowledgeHubError> {
            unreachable!()
        }
    }

    struct Factory;
    impl KnowledgeServerFactory for Factory {
        fn bind(&self, _: &QueryEngine) -> Arc<dyn KnowledgeServerAccess> {
            Arc::new(NoAccess)
        }
    }

    fn scope(kbs: &[&str]) -> KnowledgeHubSessionScope {
        KnowledgeHubSessionScope {
            connection_id: "khc-1".into(),
            workspace_id: "ws-1".into(),
            kb_ids: kbs.iter().map(|kb| (*kb).to_owned()).collect(),
        }
    }

    #[test]
    fn project_defaults_only_shrink_within_a_turn_and_cannot_leak_to_the_next() {
        let selection = KnowledgeServerSelection::default();
        let _guard = selection.begin_project_turn(vec![scope(&["one", "two"])], true);
        assert_eq!(
            selection.admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        let _guard = selection.begin_project_turn(vec![scope(&["one", "two"])], true);
        let after = selection
            .admit_with_project(|| vec![scope(&["two", "three"])])
            .unwrap();
        assert_eq!(after.scopes, vec![scope(&["two"])]);
        assert_eq!(
            selection
                .admit_with_project(|| vec![scope(&["one", "two"])])
                .unwrap()
                .scopes,
            vec![scope(&["two"])]
        );
        assert_eq!(
            selection.admit_with_project(Vec::new).unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        assert_eq!(
            selection
                .admit_with_project(|| vec![scope(&["two"])])
                .unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        let _next = selection.begin_turn(vec![scope(&["personal"])], true);
        assert_eq!(
            selection
                .admit_with_project(|| panic!("session takes priority"))
                .unwrap()
                .scopes,
            vec![scope(&["personal"])]
        );
    }

    #[test]
    fn late_project_grant_cannot_admit_against_a_replacement_turn() {
        let selection = KnowledgeServerSelection::default();
        let _first = selection.begin_project_turn(vec![scope(&["one"])], true);
        let mut next = None;
        let result = selection.admit_with_project(|| {
            next = Some(selection.begin_turn(vec![scope(&["other"])], true));
            vec![scope(&["one"])]
        });
        assert_eq!(
            result.unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        assert_eq!(selection.admit().unwrap().scopes, vec![scope(&["other"])]);
    }

    fn exposed(engine: &QueryEngine) -> bool {
        engine
            .active_tool_registry()
            .get(KNOWLEDGE_SERVER_TOOL_NAME)
            .is_some()
    }

    #[tokio::test]
    async fn tool_is_registered_only_for_a_negotiated_non_empty_active_turn_selection() {
        let root = tempfile::tempdir().unwrap();
        let plain = TestEngineBuilder::new(root.path()).build();
        let _turn = plain
            .knowledge_server_selection()
            .begin_turn(vec![scope(&["kb-1"])], true);
        assert!(
            !exposed(&plain),
            "a host without the factory never exposes it"
        );

        let engine = TestEngineBuilder::new(root.path())
            .build()
            .with_knowledge_server_factory(Arc::new(Factory));
        assert!(!exposed(&engine));
        assert_eq!(
            engine.knowledge_server_selection().admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        {
            let _turn = engine.knowledge_server_selection().begin_turn(vec![], true);
            assert!(!exposed(&engine));
            assert_eq!(
                engine.knowledge_server_selection().admit().unwrap_err(),
                KnowledgeServerRefusal::SelectionRequired
            );
        }
        {
            let _turn = engine
                .knowledge_server_selection()
                .begin_turn(vec![scope(&["kb-1"])], false);
            assert!(!exposed(&engine));
            assert_eq!(
                engine.knowledge_server_selection().admit().unwrap_err(),
                KnowledgeServerRefusal::SelectionRequired
            );
        }
        let turn = engine
            .knowledge_server_selection()
            .begin_turn(vec![scope(&["kb-1"])], true);
        assert!(exposed(&engine));
        let tool = engine
            .active_tool_registry()
            .get(KNOWLEDGE_SERVER_TOOL_NAME)
            .unwrap();
        assert!(tool.is_read_only());
        assert!(engine.knowledge_server_access().is_some());
        drop(turn);
        assert!(!exposed(&engine));
        assert_eq!(
            engine.knowledge_server_selection().admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
    }

    #[tokio::test]
    async fn ordinary_studio_lists_keep_selected_knowledge_attached_under_host_denials() {
        use kcoder_types::StudioWorkMode;

        let root = tempfile::tempdir().unwrap();
        let mut settings = kcoder_config::Settings::default();
        settings.tools.studio.kcoder = Some(vec!["read".into()]);
        settings.tools.studio.kworker = Some(vec!["read".into()]);
        for mode in [StudioWorkMode::Kcoder, StudioWorkMode::Kworker] {
            let engine = TestEngineBuilder::new(root.path())
                .settings(settings.clone())
                .build()
                .with_studio_work_mode(Some(mode))
                .with_knowledge_server_factory(Arc::new(Factory));
            let _turn = engine
                .knowledge_server_selection()
                .begin_turn(vec![scope(&["kb-1"])], true);
            let tools = engine.tool_definitions_for_model().await;
            assert!(
                tools
                    .iter()
                    .any(|tool| tool.name == KNOWLEDGE_SERVER_TOOL_NAME)
            );
            assert!(
                !tools
                    .iter()
                    .any(|tool| tool.name == kcoder_config::LEGACY_KNOWLEDGE_SERVER_TOOL_NAME)
            );
            assert!(!tools.iter().any(|tool| tool.name == "tool_search"));

            for disabled in [
                KNOWLEDGE_SERVER_TOOL_NAME,
                kcoder_config::LEGACY_KNOWLEDGE_SERVER_TOOL_NAME,
                "Knowledge*",
            ] {
                engine.settings.write().unwrap().tools.disabled = vec![disabled.into()];
                assert!(!exposed(&engine));
            }
            engine.settings.write().unwrap().tools.disabled.clear();
            let mut expert = engine.clone();
            expert.agent_uses_own_tool_selection = true;
            expert.agent_tool_ceiling = Some(Arc::new(["read".into()].into()));
            assert!(!exposed(&expert));
            let subagent = engine
                .clone()
                .with_subagent_system_prompt(Some("child".into()));
            assert!(!exposed(&subagent));
        }
    }

    #[test]
    fn removal_narrows_the_running_turn_and_calls_are_budgeted() {
        let selection = KnowledgeServerSelection::default();
        let _turn = selection.begin_turn(vec![scope(&["kb-1", "kb-2"])], true);
        // Additions wait for the next turn; removals apply now.
        selection.set_live(vec![scope(&["kb-2", "kb-3"])]);
        assert_eq!(selection.admit().unwrap().scopes, vec![scope(&["kb-2"])]);
        for _ in 1..64 {
            selection.admit().unwrap();
        }
        assert_eq!(
            selection.admit().unwrap_err(),
            KnowledgeServerRefusal::BudgetExceeded { limit: 64 }
        );
        selection.set_live(vec![]);
        assert_eq!(
            selection.admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
        let next = selection.begin_turn(vec![scope(&["kb-3"])], true);
        assert_eq!(selection.admit().unwrap().scopes, vec![scope(&["kb-3"])]);
        drop(next);
        assert_eq!(
            selection.admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
    }

    #[test]
    fn returned_results_are_shared_within_a_turn_and_replaced_for_the_next_turn() {
        let selection = KnowledgeServerSelection::default();
        let scopes = vec![scope(&["kb-1", "kb-2"])];
        let first_turn = selection.begin_turn(scopes.clone(), true);
        let first = selection.admit().unwrap();
        selection.set_live(vec![scope(&["kb-2"])]);
        let same_turn = selection.admit().unwrap();
        assert!(Arc::ptr_eq(&first.returned, &same_turn.returned));
        assert_eq!(same_turn.scopes, vec![scope(&["kb-2"])]);

        let second_turn = selection.begin_turn(scopes, true);
        let second = selection.admit().unwrap();
        assert!(!Arc::ptr_eq(&first.returned, &second.returned));

        // An old call and its guard can outlive the current snapshot.
        drop(first_turn);
        let current = selection.admit().unwrap();
        assert!(Arc::ptr_eq(&second.returned, &current.returned));
        assert!(Arc::ptr_eq(&first.returned, &same_turn.returned));
        drop(second_turn);
        assert_eq!(
            selection.admit().unwrap_err(),
            KnowledgeServerRefusal::SelectionRequired
        );
    }
}
