//! Host-owned fork permission and memory-write policy primitives.
//!
//! These primitives are internal building blocks for host-controlled forks such
//! as the forthcoming group-chat member call. They are not admission, not Native
//! authorization, and not filesystem confinement: the child's filtered tool
//! registry remains the outer capability boundary, and Native child admission is
//! still enforced by the fork entry point independently of these values.

use super::*;
use kcoder_config::{PermissionAction, PermissionRule};

/// Largest number of exact tool names one fork permission scope may carry.
pub const MAX_FORK_PERMISSION_SCOPE_TOOLS: usize = 64;
/// Largest byte length of one exact tool name in a fork permission scope.
pub const MAX_FORK_PERMISSION_SCOPE_NAME_BYTES: usize = 128;

/// Exact per-call tool-name allow set for a host-constructed fork.
///
/// Construction is crate-private and validated; the type intentionally does not
/// implement `Deserialize`, so model output or persisted settings cannot forge a
/// scope. While a scope is bound, inherited allowlists, structured allow rules,
/// shell-prefix grants and legacy override allows cannot widen the call;
/// persisted and session deny lists/rules are retained. Effective mode is always
/// `DontAsk`, so any decision that would require a question is denied and
/// `Tool::is_read_only` grants nothing by itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkPermissionScope {
    tool_names: Vec<String>,
}

/// Rejected fork permission scope construction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForkPermissionScopeError {
    TooManyTools { count: usize },
    InvalidToolName { index: usize },
    DuplicateToolName { name: String },
}

impl fmt::Display for ForkPermissionScopeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooManyTools { count } => write!(
                formatter,
                "fork permission scope has {count} tool names; at most {MAX_FORK_PERMISSION_SCOPE_TOOLS} are allowed"
            ),
            Self::InvalidToolName { index } => write!(
                formatter,
                "fork permission scope tool name at index {index} is not an exact tool name (ASCII letters, digits, '_' or '-', 1..={MAX_FORK_PERMISSION_SCOPE_NAME_BYTES} bytes; no wildcard or pattern syntax)"
            ),
            Self::DuplicateToolName { name } => {
                write!(
                    formatter,
                    "fork permission scope repeats tool name `{name}`"
                )
            }
        }
    }
}

impl StdError for ForkPermissionScopeError {}

#[cfg_attr(
    not(test),
    allow(dead_code, reason = "used by the crate-private scope constructor")
)]
fn is_exact_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_FORK_PERMISSION_SCOPE_NAME_BYTES
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_deny_rule(rule: &PermissionRule) -> bool {
    rule.action == PermissionAction::Deny
}

fn union_into<T: Clone + PartialEq>(target: &mut Vec<T>, extra: impl IntoIterator<Item = T>) {
    for item in extra {
        if !target.contains(&item) {
            target.push(item);
        }
    }
}

impl ForkPermissionScope {
    /// Build a scope from exact tool names. Wildcards, pattern syntax, empty or
    /// oversized names, duplicates and oversized sets are rejected, never
    /// truncated. An empty scope is valid and denies every tool.
    #[cfg_attr(
        not(test),
        allow(
            dead_code,
            reason = "the group member call builds scopes from its trusted phase registry later"
        )
    )]
    pub(crate) fn exact_tool_names<I, S>(names: I) -> Result<Self, ForkPermissionScopeError>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut tool_names = Vec::new();
        for (index, name) in names.into_iter().enumerate() {
            if index >= MAX_FORK_PERMISSION_SCOPE_TOOLS {
                return Err(ForkPermissionScopeError::TooManyTools { count: index + 1 });
            }
            let name = name.into();
            if !is_exact_tool_name(&name) {
                return Err(ForkPermissionScopeError::InvalidToolName { index });
            }
            if tool_names.contains(&name) {
                return Err(ForkPermissionScopeError::DuplicateToolName { name });
            }
            tool_names.push(name);
        }
        Ok(Self { tool_names })
    }

    /// Exact tool names in construction order.
    pub fn tool_names(&self) -> &[String] {
        &self.tool_names
    }

    /// Replace every allow-widening source with the exact scope while keeping
    /// all deny sources. Mode is pinned to `DontAsk`.
    pub(super) fn bind_permissions(&self, permissions: &mut PermissionEngine) {
        permissions.mode = PermissionMode::DontAsk;
        permissions.allowed_tools.clear();
        permissions.rules.retain(is_deny_rule);
        permissions.session_rules.retain(is_deny_rule);
        permissions.session_allowed = self.tool_names.clone();
        permissions.session_allowed_shell_prefixes.clear();
    }

    /// Make child settings describe the same scoped engine. Deny sources are the
    /// union of both sides and are written back to the engine, so a later
    /// `refresh_persisted_settings` from these settings reproduces the scope
    /// instead of restoring inherited allows.
    fn bind_settings(&self, permissions: &mut PermissionEngine, settings: &mut Settings) {
        settings.permission_mode = PermissionMode::DontAsk;
        settings.allowed_tools.clear();
        settings.permission_rules.retain(is_deny_rule);
        settings.session_permission_rules.retain(is_deny_rule);
        settings.session_allowed_tools = self.tool_names.clone();
        union_into(
            &mut settings.denied_tools,
            permissions.denied_tools.iter().cloned(),
        );
        union_into(
            &mut settings.permission_rules,
            permissions.rules.iter().cloned(),
        );
        union_into(
            &mut settings.session_denied_tools,
            permissions.session_denied.iter().cloned(),
        );
        union_into(
            &mut settings.session_permission_rules,
            permissions.session_rules.iter().cloned(),
        );
        permissions.denied_tools = settings.denied_tools.clone();
        permissions.rules = settings.permission_rules.clone();
        union_into(
            &mut permissions.session_denied,
            settings.session_denied_tools.iter().cloned(),
        );
        union_into(
            &mut permissions.session_rules,
            settings.session_permission_rules.iter().cloned(),
        );
    }
}

/// One immutable host permission layer captured when a fork is constructed.
///
/// Deny sources are snapshotted so a later settings mutation or permission
/// refresh cannot drop them; the scope (if any) strips every allow-widening
/// source at each actual decision, not only at construction.
#[derive(Debug, Clone)]
pub(crate) struct ForkPermissionLayer {
    mode: PermissionMode,
    scope: Option<ForkPermissionScope>,
    denied_tools: Vec<String>,
    session_denied: Vec<String>,
    deny_rules: Vec<PermissionRule>,
    session_deny_rules: Vec<PermissionRule>,
}

impl ForkPermissionLayer {
    /// Capture the bound child permissions. Returns `None` when neither a forced
    /// mode nor a scope is present, keeping ordinary forks unchanged.
    pub(super) fn capture(
        overrides: &SubagentContextOverrides,
        permissions: &PermissionEngine,
    ) -> Option<Self> {
        if overrides.forced_permission_mode.is_none() && overrides.permission_scope.is_none() {
            return None;
        }
        Some(Self {
            mode: permissions.mode,
            scope: overrides.permission_scope.clone(),
            denied_tools: permissions.denied_tools.clone(),
            session_denied: permissions.session_denied.clone(),
            deny_rules: permissions
                .rules
                .iter()
                .filter(|rule| is_deny_rule(rule))
                .cloned()
                .collect(),
            session_deny_rules: permissions
                .session_rules
                .iter()
                .filter(|rule| is_deny_rule(rule))
                .cloned()
                .collect(),
        })
    }

    fn bind(&self, permissions: &mut PermissionEngine) {
        permissions.mode = self.mode;
        union_into(
            &mut permissions.denied_tools,
            self.denied_tools.iter().cloned(),
        );
        union_into(
            &mut permissions.session_denied,
            self.session_denied.iter().cloned(),
        );
        union_into(&mut permissions.rules, self.deny_rules.iter().cloned());
        union_into(
            &mut permissions.session_rules,
            self.session_deny_rules.iter().cloned(),
        );
        if let Some(scope) = &self.scope {
            scope.bind_permissions(permissions);
        }
    }
}

/// Ordered host permission layers (outermost first). Nested forks inherit the
/// parent's layers and can only add more; every layer must allow a call.
#[derive(Debug, Clone)]
pub(crate) struct ForkPermissionCeiling {
    layers: Arc<[ForkPermissionLayer]>,
}

impl ForkPermissionCeiling {
    /// Inherited layers (outermost first) plus this fork's own layer.
    pub(super) fn combine(
        inherited: Option<&ForkPermissionCeiling>,
        own: Option<ForkPermissionLayer>,
    ) -> Option<Self> {
        let mut layers = inherited
            .map(|ceiling| ceiling.layers.to_vec())
            .unwrap_or_default();
        layers.extend(own);
        (!layers.is_empty()).then(|| Self {
            layers: layers.into(),
        })
    }

    /// Make the child engine and raw settings report the ceiling's effective
    /// mode before construction, so an inner forced mode cannot make raw
    /// settings claim a weaker mode than an ancestor DontAsk layer enforces.
    pub(super) fn bind_mode(&self, permissions: &mut PermissionEngine, settings: &mut Settings) {
        if let Some(mode) = self.mode() {
            permissions.mode = mode;
            settings.permission_mode = mode;
        }
    }

    fn denies_questions(&self) -> bool {
        self.layers
            .iter()
            .any(|layer| layer.mode == PermissionMode::DontAsk)
    }

    fn mode(&self) -> Option<PermissionMode> {
        if self.denies_questions() {
            Some(PermissionMode::DontAsk)
        } else {
            self.layers.last().map(|layer| layer.mode)
        }
    }

    fn decide(
        &self,
        permissions: &PermissionEngine,
        tool: &dyn kcoder_tools::Tool,
        input: &serde_json::Value,
    ) -> kcoder_permissions::PermissionDecision {
        use kcoder_permissions::PermissionDecision;
        let mut decision = PermissionDecision::Allow;
        for layer in self.layers.iter() {
            let mut bound = permissions.clone();
            layer.bind(&mut bound);
            match bound.decide(tool, input) {
                PermissionDecision::Deny => return PermissionDecision::Deny,
                PermissionDecision::Ask => decision = PermissionDecision::Ask,
                PermissionDecision::Allow => {}
            }
        }
        if decision == PermissionDecision::Ask && self.denies_questions() {
            PermissionDecision::Deny
        } else {
            decision
        }
    }
}

/// Host-owned memory-write policy for a fork engine.
///
/// `Ordinary` keeps every existing fork default. `NoMemory` is decided before
/// child construction and binds the engine for its lifetime: no structured
/// session registration, prompt/observation/summary/source rows, plaintext
/// auto-memory, session-memory updates, memory-summary Provider requests or
/// implicit tool-repair persistence on teardown. It does not depend on child
/// `Settings`, so later settings mutation or hot reload cannot weaken it, and it
/// is inherited by any nested fork. The shared manager/store stays reusable for
/// reads only.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ForkMemoryPolicy {
    #[default]
    Ordinary,
    NoMemory,
}

impl ForkMemoryPolicy {
    /// Monotonic combination: once isolated, a policy never becomes ordinary.
    pub(crate) fn tightened_by(self, other: Self) -> Self {
        if self == Self::NoMemory || other == Self::NoMemory {
            Self::NoMemory
        } else {
            Self::Ordinary
        }
    }

    /// Whether the constructor may register a structured-memory session. The
    /// write is skipped in advance rather than registered and deleted later.
    pub(crate) fn registers_session_on_construct(self) -> bool {
        self == Self::Ordinary
    }
}

impl QueryEngine {
    /// Bind a memory-write policy. Binding can only tighten the current policy.
    pub(crate) fn with_memory_write_policy(mut self, policy: ForkMemoryPolicy) -> Self {
        self.memory_write_policy = self.memory_write_policy.tightened_by(policy);
        self
    }

    /// True when this engine must not write shared memory or issue memory
    /// maintenance Provider requests. Reads remain available.
    pub(crate) fn memory_writes_isolated(&self) -> bool {
        self.memory_write_policy == ForkMemoryPolicy::NoMemory
    }

    /// Install a combined host permission ceiling. Layers are immutable
    /// afterwards and independent of mutable `Settings`; `None` keeps any
    /// existing ceiling.
    pub(crate) fn with_fork_permission_ceiling(
        mut self,
        ceiling: Option<ForkPermissionCeiling>,
    ) -> Self {
        if ceiling.is_some() {
            self.fork_permission_ceiling = ceiling;
        }
        self
    }

    /// Host-forced mode, when a ceiling exists. Mode helpers and Hook input use
    /// this instead of mutable settings.
    pub(crate) fn fork_forced_permission_mode(&self) -> Option<PermissionMode> {
        self.fork_permission_ceiling
            .as_ref()
            .and_then(ForkPermissionCeiling::mode)
    }

    /// Whether a host ceiling forbids any branch that would ask a question.
    pub(crate) fn fork_permission_denies_questions(&self) -> bool {
        self.fork_permission_ceiling
            .as_ref()
            .is_some_and(ForkPermissionCeiling::denies_questions)
    }

    /// Permission-engine decision at the actual execution boundary. Without a
    /// ceiling this is exactly `PermissionEngine::decide`. With one, each layer
    /// is re-applied to the current engine first, so refreshed settings cannot
    /// widen it, and `Ask` becomes `Deny` under `DontAsk`.
    pub(crate) fn permission_decision_for(
        &self,
        tool: &dyn kcoder_tools::Tool,
        input: &serde_json::Value,
    ) -> kcoder_permissions::PermissionDecision {
        let permissions = crate::recover_read_lock(&self.permissions, "permissions");
        match &self.fork_permission_ceiling {
            None => permissions.decide(tool, input),
            Some(ceiling) => ceiling.decide(&permissions, tool, input),
        }
    }

    /// Ceiling gate applied after every decision branch (including the unattended
    /// channel path that reads the mutable engine directly) and again at the
    /// dispatch boundary on the normalized, coerced input. An `Allow` stands
    /// only if the immutable ceiling also allows the final input; without a
    /// ceiling the decision is returned unchanged. Never produces `Ask`.
    pub(crate) fn fork_ceiling_final_decision(
        &self,
        decision: kcoder_permissions::PermissionDecision,
        tool: &dyn kcoder_tools::Tool,
        input: &serde_json::Value,
    ) -> kcoder_permissions::PermissionDecision {
        use kcoder_permissions::PermissionDecision;
        if self.fork_permission_ceiling.is_none() || decision != PermissionDecision::Allow {
            return decision;
        }
        // Under DontAsk, `permission_decision_for` already maps Ask to Deny. For a
        // non-DontAsk forced mode, Ask means a prompt already answered this call.
        match self.permission_decision_for(tool, input) {
            PermissionDecision::Deny => PermissionDecision::Deny,
            PermissionDecision::Allow | PermissionDecision::Ask => PermissionDecision::Allow,
        }
    }

    /// Terminal denial for a late (dispatch-boundary) ceiling rejection. Emits
    /// `ToolDenied` exactly once, then the same `PermissionDenied` Hook
    /// notification as the ordinary Deny branch on the actual final input with
    /// a content-free reason. Hook effects and failures are observed only: they
    /// never turn the denial into an allow, retry or prompt.
    pub(crate) async fn fork_ceiling_late_denial(
        &self,
        id: &str,
        name: &str,
        input: &serde_json::Value,
        events: &mut Vec<crate::EngineEvent>,
    ) -> ToolOutput {
        const REASON: &str = "FORK_PERMISSION_DENIED: the host fork permission ceiling does not cover the final tool input";
        events.push(crate::EngineEvent::ToolDenied {
            id: id.into(),
            name: name.into(),
            reason: REASON.into(),
        });
        let (mut denied_events, _effects, _blocking_error) = self
            .run_simple_hooks(
                kcoder_hooks::HookEvent::PermissionDenied,
                name,
                serde_json::json!({
                    "tool_name": name,
                    "tool_input": input,
                    "reason": "permission denied",
                }),
            )
            .await;
        events.append(&mut denied_events);
        ToolOutput::error(REASON)
    }

    /// Constrain a PreToolUse Hook permission decision by the host ceiling.
    /// Without a ceiling the Hook decision is returned unchanged. With one, a
    /// Hook `Allow` cannot override the engine (it defers to the ceiling
    /// decision), a Hook `Ask` cannot bypass an engine `Deny`, and under
    /// `DontAsk` a Hook `Ask` is denied without any approval request.
    pub(crate) fn fork_ceiling_hook_decision(
        &self,
        hook_decision: Option<kcoder_hooks::HookPermissionBehavior>,
        tool: &dyn kcoder_tools::Tool,
        input: &serde_json::Value,
    ) -> Option<kcoder_hooks::HookPermissionBehavior> {
        use kcoder_hooks::HookPermissionBehavior;
        if self.fork_permission_ceiling.is_none() {
            return hook_decision;
        }
        match hook_decision {
            Some(HookPermissionBehavior::Allow) => None,
            Some(HookPermissionBehavior::Ask)
                if self.fork_permission_denies_questions()
                    || self.permission_decision_for(tool, input)
                        == kcoder_permissions::PermissionDecision::Deny =>
            {
                Some(HookPermissionBehavior::Deny)
            }
            other => other,
        }
    }
}

/// Effective child mode. A scope pins `DontAsk`; otherwise a forced mode wins
/// for every parent mode, including Bypass/Yolo; otherwise the legacy
/// ask-only override keeps its prior semantics.
pub(super) fn effective_permission_mode(
    parent_mode: PermissionMode,
    overrides: &SubagentContextOverrides,
) -> PermissionMode {
    if overrides.permission_scope.is_some() {
        return PermissionMode::DontAsk;
    }
    if let Some(mode) = overrides.forced_permission_mode {
        return mode;
    }
    match overrides.permission_mode_if_parent_asks {
        Some(mode) if parent_mode == PermissionMode::Ask => mode,
        _ => parent_mode,
    }
}

/// Reject inconsistent host policy before the fork acquires a permit, writes a
/// transcript or contacts a Provider. This is consistency checking, not admission.
pub(super) fn validate_fork_overrides(overrides: &SubagentContextOverrides) -> anyhow::Result<()> {
    if overrides.permission_scope.is_some() {
        anyhow::ensure!(
            overrides.forced_permission_mode == Some(PermissionMode::DontAsk),
            "forked agent policy rejected: FORK_PERMISSION_SCOPE_REQUIRES_FORCED_DONT_ASK"
        );
        anyhow::ensure!(
            overrides.session_allowed_tools.is_empty()
                && overrides.session_allowed_shell_prefixes.is_empty(),
            "forked agent policy rejected: FORK_PERMISSION_SCOPE_FORBIDS_LEGACY_ALLOWS"
        );
    }
    Ok(())
}

/// Apply the forced mode and optional scope to child settings before the child
/// engine is constructed, so Hook input, prompt-bypass checks and permission
/// refresh observe the same mode the child `PermissionEngine` enforces. With no
/// forced mode and no scope, settings are left untouched.
pub(super) fn bind_child_permission_settings(
    overrides: &SubagentContextOverrides,
    permissions: &mut PermissionEngine,
    settings: &mut Settings,
) {
    if let Some(scope) = &overrides.permission_scope {
        scope.bind_permissions(permissions);
        scope.bind_settings(permissions, settings);
    } else if overrides.forced_permission_mode.is_some() {
        settings.permission_mode = permissions.mode;
    }
}
