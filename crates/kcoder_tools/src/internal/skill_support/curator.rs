//! Durable project skill curation transactions and backup operations.

#[path = "curator/input.rs"]
mod input;
pub use input::{SkillCuratorAction, SkillCuratorInput};

use crate::SkillSupportError;
use crate::skill_provenance::{SkillOrigin, SkillProvenanceStore, load_project_provenance};
use crate::skill_telemetry::{SkillState, load_store};
use chrono::{DateTime, Utc};
use flate2::Compression;
use flate2::write::GzEncoder;
use kcoder_skills::{
    ExpectedSkillRevision, SkillCommitReceipt, SkillCommitRequest, SkillMetadataDelta,
    SkillMetadataPatch, SkillMetadataPrecondition, SkillMetadataPredicate, SkillMetadataStore,
    SkillMutation, SkillMutationActor, SkillOperationKind, SkillPackage, SkillPackageFile,
    SkillStore,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

const DEFAULT_STALE_AFTER_DAYS: i64 = 30;
const DEFAULT_ARCHIVE_AFTER_DAYS: i64 = 90;
const BACKUPS_DIR: &str = ".backups";
const QUALITY_RETAIN_HELPFUL_SCORE: f64 = 0.75;
pub const QUALITY_RETAIN_SPECIFICITY_SCORE: f64 = 0.75;
const MAX_PATCHED_SUPPORTING_FILE_BYTES: usize = 1_048_576;
const PATCHABLE_SUPPORTING_DIRS: &[&str] = &["references", "templates", "scripts", "assets"];

#[derive(Debug, Serialize)]
pub struct CuratorResult {
    success: bool,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    actions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

/// The tool host supplies live identity and reloads its own registry after a transaction.
pub trait CuratorHost {
    fn cwd(&self) -> PathBuf;
    fn session_id(&self) -> String;
    fn mutation_actor(&self) -> Option<&SkillMutationActor>;
    fn tool_call_id(&self) -> Option<&str>;
    fn reload_registry(&self) -> Result<(), SkillSupportError>;
    /// Self-evolution score of a skill, when the host records one.
    fn evolution_signal(&self, _name: &str, _origin: &SkillOrigin) -> Option<EvolutionSignal> {
        None
    }
    /// A skill was archived (`true`) or restored (`false`) by a committed
    /// curator transaction; the host carries the skill's learned overlay.
    fn evolution_archived(&self, _name: &str, _origin: &SkillOrigin, _archived: bool) {}
}

/// Observations a skill needs before its evolution score can archive it.
pub const LOW_SCORE_MIN_OBSERVATIONS: u64 = 20;
/// Posterior mean below which a score counts as low.
pub const LOW_SCORE_MAX_MEAN: f64 = 0.35;
/// Upper credible bound below which a low score counts as persistent.
pub const LOW_SCORE_MAX_UPPER: f64 = 0.5;

/// Stable-channel self-evolution score of one skill revision.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EvolutionSignal {
    pub observations: u64,
    pub mean: f64,
    /// Upper bound of the 95% credible interval.
    pub upper: f64,
}

impl EvolutionSignal {
    /// Persistently low: at least [`LOW_SCORE_MIN_OBSERVATIONS`] scored
    /// usages, mean below [`LOW_SCORE_MAX_MEAN`] and even the optimistic
    /// bound below [`LOW_SCORE_MAX_UPPER`].
    pub fn persistently_low(&self) -> bool {
        self.observations >= LOW_SCORE_MIN_OBSERVATIONS
            && self.mean < LOW_SCORE_MAX_MEAN
            && self.upper < LOW_SCORE_MAX_UPPER
    }
}

pub fn execute(
    ctx: &dyn CuratorHost,
    cwd: &Path,
    root: &Path,
    input: SkillCuratorInput,
) -> Result<CuratorResult, SkillSupportError> {
    match input.action {
        SkillCuratorAction::Status => curator_status(cwd),
        SkillCuratorAction::Run => run_curator(
            ctx,
            root,
            input.stale_after_days.unwrap_or(DEFAULT_STALE_AFTER_DAYS),
            input
                .archive_after_days
                .unwrap_or(DEFAULT_ARCHIVE_AFTER_DAYS),
            input.dry_run,
            input.include_non_agent_created,
            input.include_bundled,
        ),
        SkillCuratorAction::Pin => {
            let name = required_name(input.name)?;
            let backup = create_curator_backup(root)?;
            commit_usage_field(
                ctx,
                root,
                &name,
                "pinned",
                Value::Bool(true),
                "pin",
                &backup,
            )
        }
        SkillCuratorAction::Unpin => {
            let name = required_name(input.name)?;
            let backup = create_curator_backup(root)?;
            commit_usage_field(
                ctx,
                root,
                &name,
                "pinned",
                Value::Bool(false),
                "unpin",
                &backup,
            )
        }
        SkillCuratorAction::Archive => {
            let name = required_name(input.name)?;
            archive_skill(
                ctx,
                root,
                &name,
                input.include_non_agent_created,
                input.include_bundled,
            )
        }
        SkillCuratorAction::Restore => {
            let name = required_name(input.name)?;
            restore_skill(ctx, root, &name)
        }
        SkillCuratorAction::Consolidate => {
            let into = required_name(input.into.or(input.name))?;
            consolidate_skills(
                ctx,
                root,
                &into,
                input.targets,
                input.include_non_agent_created,
                input.include_bundled,
            )
        }
        SkillCuratorAction::ReviewAndPatch => {
            let name = required_name(input.name)?;
            let old = required_text(input.old_string, "old_string")?;
            let new = input.new_string.unwrap_or_default();
            review_and_patch_skill(
                ctx,
                root,
                &name,
                input.file_path.as_deref(),
                &old,
                &new,
                input.replace_all,
                input.review_notes.as_deref(),
                input.dry_run,
            )
        }
        SkillCuratorAction::Usage => unreachable!(),
        SkillCuratorAction::MarkState => {
            let name = required_name(input.name)?;
            let state = input.state.ok_or_else(|| {
                SkillSupportError::InvalidInput("state is required for mark_state".to_string())
            })?;
            let backup = create_curator_backup(root)?;
            commit_usage_field(
                ctx,
                root,
                &name,
                "state",
                serde_json::to_value(state)
                    .map_err(|error| SkillSupportError::Execution(error.to_string()))?,
                "mark_state",
                &backup,
            )
        }
        SkillCuratorAction::ScoreQuality => unreachable!(),
    }
}

pub fn score_quality_transaction(
    ctx: &dyn CuratorHost,
    root: &Path,
    name: Option<&str>,
) -> Result<Vec<String>, SkillSupportError> {
    let mut usage =
        load_store(root).map_err(|error| SkillSupportError::Execution(error.to_string()))?;
    let before = usage.clone();
    let scored = crate::skill_telemetry::score_quality_in_store(root, &mut usage, name)
        .map_err(|error| SkillSupportError::Execution(error.to_string()))?;
    if scored.is_empty() {
        return Ok(scored);
    }
    let store = SkillStore::open(root).map_err(skill_store_error)?;
    let mut patches = BTreeMap::new();
    let mut mutations = Vec::new();
    for skill in &scored {
        let record = usage.skills.get(skill).ok_or_else(|| {
            SkillSupportError::Execution(format!("quality scorer omitted record for '{skill}'"))
        })?;
        if record.quality
            == before
                .skills
                .get(skill)
                .and_then(|record| record.quality.clone())
        {
            continue;
        }
        let mut patch = SkillMetadataPatch::default();
        patch.update.insert(
            "quality".to_string(),
            serde_json::to_value(&record.quality)
                .map_err(|error| SkillSupportError::Execution(error.to_string()))?,
        );
        patches.insert(skill.clone(), patch);
        let revision = store
            .current_revision(skill)
            .map_err(skill_store_error)?
            .ok_or_else(|| SkillSupportError::InvalidInput(format!("skill '{skill}' not found")))?;
        let package = store
            .read_package(skill)
            .map_err(skill_store_error)?
            .ok_or_else(|| SkillSupportError::InvalidInput(format!("skill '{skill}' not found")))?;
        mutations.push(SkillMutation::PutPackage {
            package,
            expected: ExpectedSkillRevision::Exact(revision),
        });
    }
    let backup = create_curator_backup(root)?;
    commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, "score-quality", name.unwrap_or("all")),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::CuratorRun,
            preconditions: Vec::new(),
            mutations,
            metadata: SkillMetadataDelta {
                usage: patches,
                curator_log_entries: vec![curator_log_entry(
                    "score_quality",
                    name,
                    &backup,
                    &scored,
                )],
                ..Default::default()
            },
        },
    )?;
    Ok(scored)
}

fn curator_status(cwd: &Path) -> Result<CuratorResult, SkillSupportError> {
    let usage = crate::skill_telemetry::load_project_usage(cwd)
        .map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    let provenance =
        load_project_provenance(cwd).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    Ok(CuratorResult {
        success: true,
        message: format!(
            "Loaded {} usage record(s) and {} provenance record(s).",
            usage.skills.len(),
            provenance.skills.len()
        ),
        actions: None,
        data: Some(serde_json::json!({
            "usage": usage.skills,
            "provenance": provenance.skills,
        })),
    })
}

fn commit_usage_field(
    ctx: &dyn CuratorHost,
    root: &Path,
    name: &str,
    field: &str,
    value: Value,
    action: &str,
    backup: &Path,
) -> Result<CuratorResult, SkillSupportError> {
    validate_curator_skill_name(name)?;
    let mut patch = SkillMetadataPatch::default();
    patch.update.insert(field.to_string(), value.clone());
    patch
        .create
        .insert("created_at".to_string(), serde_json::json!(Utc::now()));
    let (receipt, runtime_status) = commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, action, name),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::MetadataOnly,
            preconditions: Vec::new(),
            mutations: Vec::new(),
            metadata: SkillMetadataDelta {
                usage: BTreeMap::from([(name.to_string(), patch)]),
                curator_log_entries: vec![curator_log_entry(action, Some(name), backup, &[])],
                ..Default::default()
            },
        },
    )?;
    Ok(CuratorResult {
        success: true,
        message: format!("Skill '{name}' {action} committed."),
        actions: None,
        data: Some(receipt_data(&receipt, runtime_status)),
    })
}

fn commit_curator(
    ctx: &dyn CuratorHost,
    root: &Path,
    request: SkillCommitRequest,
) -> Result<(SkillCommitReceipt, &'static str), SkillSupportError> {
    let store = SkillStore::open(root).map_err(skill_store_error)?;
    let receipt = store.commit(request).map_err(skill_store_error)?;
    match ctx.reload_registry() {
        Ok(_) => {
            if let Err(error) = store.record_reload_status(&receipt.transaction_id, true) {
                tracing::warn!(%error, "failed to clear curator registry reload marker");
            }
            Ok((receipt, "registry_reloaded"))
        }
        Err(error) => {
            tracing::warn!(
                transaction_id = %receipt.transaction_id,
                %error,
                "curator transaction committed but registry reload is pending"
            );
            if let Err(marker_error) = store.record_reload_status(&receipt.transaction_id, false) {
                tracing::warn!(%marker_error, "failed to persist curator registry reload marker");
            }
            Ok((receipt, "committed_reload_pending"))
        }
    }
}

fn curator_actor(ctx: &dyn CuratorHost) -> SkillMutationActor {
    ctx.mutation_actor()
        .cloned()
        .unwrap_or_else(|| SkillMutationActor::ForegroundAgent {
            session_id: ctx.session_id(),
            tool_call_id: ctx
                .tool_call_id()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("curator-{}", uuid::Uuid::new_v4())),
        })
}

fn curator_operation_id(ctx: &dyn CuratorHost, action: &str, name: &str) -> String {
    let identity = ctx
        .tool_call_id()
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    format!("skill-curator:{action}:{name}:{identity}")
        .chars()
        .take(256)
        .collect()
}

fn curator_log_entry(
    action: &str,
    skill: Option<&str>,
    backup: &Path,
    actions: &[String],
) -> Value {
    serde_json::json!({
        "timestamp": Utc::now(),
        "action": action,
        "skill": skill,
        "backup": backup.display().to_string(),
        "actions": actions,
    })
}

fn receipt_data(receipt: &SkillCommitReceipt, runtime_status: &str) -> Value {
    serde_json::json!({
        "transaction_id": receipt.transaction_id,
        "generation": receipt.generation,
        "status": receipt.status,
        "runtime_status": runtime_status,
        "before": receipt.before,
        "after": receipt.after,
    })
}

fn skill_store_error(error: kcoder_skills::SkillStoreError) -> SkillSupportError {
    match error {
        kcoder_skills::SkillStoreError::Conflict {
            name,
            expected,
            actual,
        } => SkillSupportError::InvalidInput(format!(
            "status=conflict; skill={name}; expected_revision={expected}; actual_revision={actual}"
        )),
        kcoder_skills::SkillStoreError::PolicyRejected(message) => {
            SkillSupportError::InvalidInput(format!("status=policy_rejected; {message}"))
        }
        kcoder_skills::SkillStoreError::RecoveryRequired {
            transaction_id,
            reason,
        } => SkillSupportError::Execution(format!(
            "status=recovery_required; transaction_id={transaction_id}; {reason}"
        )),
        other => SkillSupportError::Execution(other.to_string()),
    }
}

fn run_curator(
    ctx: &dyn CuratorHost,
    root: &Path,
    stale_after_days: i64,
    archive_after_days: i64,
    dry_run: bool,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> Result<CuratorResult, SkillSupportError> {
    if stale_after_days < 0 || archive_after_days < 0 {
        return Err(SkillSupportError::InvalidInput(
            "stale_after_days and archive_after_days must be non-negative".to_string(),
        ));
    }

    let provenance = load_project_provenance(&ctx.cwd())
        .map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    let mut usage = load_store(root).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    let usage_before = usage.clone();
    let quality_candidates = curator_lifecycle_candidates(
        root,
        &usage,
        &provenance,
        include_non_agent_created,
        include_bundled,
    );
    let quality_changes = crate::skill_telemetry::score_quality_in_store_for_names(
        root,
        &mut usage,
        &quality_candidates,
    )
    .map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    let now = Utc::now();
    let mut actions = Vec::new();
    let mut archive_names = Vec::new();

    if !quality_changes.is_empty() {
        actions.push(format!(
            "refresh quality scores: {}",
            quality_changes.join(", ")
        ));
    }

    for record in usage.skills.values_mut() {
        if !root.join(&record.name).join("SKILL.md").is_file() {
            continue;
        }
        if record.pinned || record.state == SkillState::Archived {
            continue;
        }
        let age_days = (now - last_activity(record)).num_days();
        let origin = provenance
            .skills
            .get(&record.name)
            .map(|record| &record.origin);
        let can_process_lifecycle =
            can_archive_origin(origin, include_non_agent_created, include_bundled);
        if !can_process_lifecycle {
            continue;
        }
        if record.state == SkillState::Active && age_days >= stale_after_days {
            actions.push(format!("mark stale: {} (idle {age_days}d)", record.name));
            if !dry_run {
                record.state = SkillState::Stale;
            }
        }
        // A persistently low evolution score archives an idle skill once it
        // is stale, without waiting for the archive age; quality heuristics
        // do not outweigh measured outcomes.
        let low_score = origin
            .and_then(|origin| ctx.evolution_signal(&record.name, origin))
            .filter(EvolutionSignal::persistently_low);
        if let Some(signal) = low_score
            && age_days >= stale_after_days
        {
            actions.push(format!(
                "archive: {} (idle {age_days}d, evolution score {:.2} over {} usages)",
                record.name, signal.mean, signal.observations
            ));
            if !dry_run {
                record.state = SkillState::Archived;
                archive_names.push(record.name.clone());
            }
            continue;
        }
        if age_days >= archive_after_days {
            if let Some(reason) = quality_retain_reason(record) {
                actions.push(format!(
                    "retain high-quality: {} (idle {age_days}d, {reason})",
                    record.name
                ));
                continue;
            }
            actions.push(format!("archive: {} (idle {age_days}d)", record.name));
            if !dry_run {
                record.state = SkillState::Archived;
                archive_names.push(record.name.clone());
            }
        }
    }

    if !dry_run && !actions.is_empty() {
        let backup = create_curator_backup(root)?;
        let store = SkillStore::open(root).map_err(skill_store_error)?;
        let archived = archive_names.iter().cloned().collect::<BTreeSet<_>>();
        let mut mutations = Vec::new();
        let mut usage_patches = BTreeMap::new();
        let mut provenance_patches = BTreeMap::new();
        let mut preconditions = Vec::new();
        for (name, record) in &usage.skills {
            let Some(before) = usage_before.skills.get(name) else {
                continue;
            };
            let state_changed = record.state != before.state;
            let quality_changed = record.quality != before.quality;
            if !state_changed && !quality_changed {
                continue;
            }
            let mut patch = SkillMetadataPatch::default();
            if state_changed {
                patch.update.insert(
                    "state".to_string(),
                    serde_json::to_value(record.state).unwrap(),
                );
            }
            if quality_changed {
                patch.update.insert(
                    "quality".to_string(),
                    serde_json::to_value(&record.quality).unwrap_or(Value::Null),
                );
            }
            usage_patches.insert(name.clone(), patch);
            preconditions.extend(archive_preconditions(
                name,
                include_non_agent_created,
                include_bundled,
            ));

            let revision = store
                .current_revision(name)
                .map_err(skill_store_error)?
                .ok_or_else(|| {
                    SkillSupportError::InvalidInput(format!("skill '{name}' not found"))
                })?;
            if archived.contains(name) {
                mutations.push(SkillMutation::Archive {
                    name: name.clone(),
                    expected: revision,
                    archive_name: name.clone(),
                });
                let mut provenance_patch = SkillMetadataPatch::default();
                provenance_patch.update.insert(
                    "write_origin".to_string(),
                    serde_json::json!("auto_curator_archive"),
                );
                provenance_patches.insert(name.clone(), provenance_patch);
            } else {
                let package = store
                    .read_package(name)
                    .map_err(skill_store_error)?
                    .ok_or_else(|| {
                        SkillSupportError::InvalidInput(format!("skill '{name}' not found"))
                    })?;
                mutations.push(SkillMutation::PutPackage {
                    package,
                    expected: ExpectedSkillRevision::Exact(revision),
                });
            }
        }
        let archived_origins: Vec<(String, SkillOrigin)> = archive_names
            .iter()
            .filter_map(|name| {
                provenance
                    .skills
                    .get(name)
                    .map(|record| (name.clone(), record.origin.clone()))
            })
            .collect();
        let (receipt, runtime_status) = commit_curator(
            ctx,
            root,
            SkillCommitRequest {
                operation_id: curator_operation_id(ctx, "run", "batch"),
                actor: curator_actor(ctx),
                operation: SkillOperationKind::CuratorRun,
                preconditions,
                mutations,
                metadata: SkillMetadataDelta {
                    provenance: provenance_patches,
                    usage: usage_patches,
                    curator_log_entries: vec![curator_log_entry("run", None, &backup, &actions)],
                    ..Default::default()
                },
            },
        )?;
        for (name, origin) in &archived_origins {
            ctx.evolution_archived(name, origin, true);
        }
        return Ok(CuratorResult {
            success: true,
            message: format!("Curator applied {} action(s).", actions.len()),
            actions: Some(actions),
            data: Some(receipt_data(&receipt, runtime_status)),
        });
    }

    Ok(CuratorResult {
        success: true,
        message: if dry_run {
            format!("Curator dry-run found {} action(s).", actions.len())
        } else {
            format!("Curator applied {} action(s).", actions.len())
        },
        actions: Some(actions),
        data: None,
    })
}

fn curator_lifecycle_candidates(
    root: &Path,
    usage: &crate::skill_telemetry::SkillTelemetryStore,
    provenance: &SkillProvenanceStore,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> BTreeSet<String> {
    usage
        .skills
        .values()
        .filter(|record| root.join(&record.name).join("SKILL.md").is_file())
        .filter(|record| !record.pinned && record.state != SkillState::Archived)
        .filter(|record| {
            let origin = provenance
                .skills
                .get(&record.name)
                .map(|record| &record.origin);
            can_archive_origin(origin, include_non_agent_created, include_bundled)
        })
        .map(|record| record.name.clone())
        .collect()
}

fn archive_skill(
    ctx: &dyn CuratorHost,
    root: &Path,
    name: &str,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> Result<CuratorResult, SkillSupportError> {
    require_archive_allowed(
        &ctx.cwd(),
        root,
        name,
        include_non_agent_created,
        include_bundled,
    )?;
    let backup = create_curator_backup(root)?;
    let store = SkillStore::open(root).map_err(skill_store_error)?;
    let revision = store
        .current_revision(name)
        .map_err(skill_store_error)?
        .ok_or_else(|| SkillSupportError::InvalidInput(format!("skill '{name}' not found")))?;
    let mut usage = SkillMetadataPatch::default();
    usage
        .update
        .insert("state".to_string(), serde_json::json!("archived"));
    let mut provenance = SkillMetadataPatch::default();
    provenance.update.insert(
        "write_origin".to_string(),
        serde_json::json!("curator_archive"),
    );
    let (receipt, runtime_status) = commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, "archive", name),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::Archive,
            preconditions: archive_preconditions(name, include_non_agent_created, include_bundled),
            mutations: vec![SkillMutation::Archive {
                name: name.to_string(),
                expected: revision,
                archive_name: name.to_string(),
            }],
            metadata: SkillMetadataDelta {
                provenance: BTreeMap::from([(name.to_string(), provenance)]),
                usage: BTreeMap::from([(name.to_string(), usage)]),
                curator_log_entries: vec![curator_log_entry("archive", Some(name), &backup, &[])],
                ..Default::default()
            },
        },
    )?;
    if let Some(origin) = skill_origin(&ctx.cwd(), name) {
        ctx.evolution_archived(name, &origin, true);
    }
    Ok(CuratorResult {
        success: true,
        message: format!("Skill '{name}' archived."),
        actions: None,
        data: Some(receipt_data(&receipt, runtime_status)),
    })
}

fn require_archive_allowed(
    cwd: &Path,
    root: &Path,
    name: &str,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> Result<(), SkillSupportError> {
    let usage = load_store(root).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    if usage.skills.get(name).is_some_and(|record| record.pinned) {
        return Err(SkillSupportError::InvalidInput(format!(
            "skill '{name}' is pinned; unpin it before archiving"
        )));
    }

    let provenance =
        load_project_provenance(cwd).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    match provenance.skills.get(name).map(|record| &record.origin) {
        Some(SkillOrigin::AgentCreated) => Ok(()),
        Some(SkillOrigin::Bundled) if include_bundled => Ok(()),
        Some(SkillOrigin::Bundled) => Err(SkillSupportError::InvalidInput(format!(
            "archive does not process bundled skills by default; skill '{name}' has bundled provenance. Set include_bundled=true only for an intentional prune_builtins override"
        ))),
        Some(_) if include_non_agent_created => Ok(()),
        Some(origin) => Err(SkillSupportError::InvalidInput(format!(
            "archive only archives agent-created skills by default; skill '{name}' has origin {origin:?}. Set include_non_agent_created=true only for an intentional manual override"
        ))),
        None if include_non_agent_created => Ok(()),
        None => Err(SkillSupportError::InvalidInput(format!(
            "archive requires agent-created provenance for skill '{name}' by default. Set include_non_agent_created=true only for an intentional manual override"
        ))),
    }
}

/// Recorded provenance origin of a project skill.
fn skill_origin(cwd: &Path, name: &str) -> Option<SkillOrigin> {
    load_project_provenance(cwd)
        .ok()?
        .skills
        .get(name)
        .map(|record| record.origin.clone())
}

fn can_archive_origin(
    origin: Option<&SkillOrigin>,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> bool {
    match origin {
        Some(SkillOrigin::AgentCreated) => true,
        Some(SkillOrigin::Bundled) => include_bundled,
        Some(_) | None => include_non_agent_created,
    }
}

fn archive_preconditions(
    name: &str,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> Vec<SkillMetadataPrecondition> {
    let mut conditions = vec![SkillMetadataPrecondition {
        store: SkillMetadataStore::Usage,
        skill: name.to_string(),
        field: "pinned".to_string(),
        predicate: SkillMetadataPredicate::MissingOrEquals,
        value: Value::Bool(false),
    }];
    let origin = match (include_non_agent_created, include_bundled) {
        (true, true) => None,
        (true, false) => Some((
            SkillMetadataPredicate::NotEquals,
            serde_json::json!("bundled"),
        )),
        (false, true) => Some((
            SkillMetadataPredicate::In,
            serde_json::json!(["agent_created", "bundled"]),
        )),
        (false, false) => Some((
            SkillMetadataPredicate::Equals,
            serde_json::json!("agent_created"),
        )),
    };
    if let Some((predicate, value)) = origin {
        conditions.push(SkillMetadataPrecondition {
            store: SkillMetadataStore::Provenance,
            skill: name.to_string(),
            field: "origin".to_string(),
            predicate,
            value,
        });
    }
    conditions
}

fn restore_skill(
    ctx: &dyn CuratorHost,
    root: &Path,
    name: &str,
) -> Result<CuratorResult, SkillSupportError> {
    let archived = archive_root(root).join(name);
    let live = root.join(name);
    if !archived.join("SKILL.md").is_file() {
        return Err(SkillSupportError::InvalidInput(format!(
            "archived skill '{name}' not found"
        )));
    }
    if live.exists() {
        return Err(SkillSupportError::InvalidInput(format!(
            "cannot restore skill '{name}': live skill already exists"
        )));
    }
    let backup = create_curator_backup(root)?;
    let archived_revision = kcoder_skills::skill_revision(&archived)
        .map_err(skill_store_error)?
        .ok_or_else(|| {
            SkillSupportError::InvalidInput(format!("archived skill '{name}' not found"))
        })?;
    let mut usage = SkillMetadataPatch::default();
    usage
        .update
        .insert("state".to_string(), serde_json::json!("active"));
    let mut provenance = SkillMetadataPatch::default();
    provenance.update.insert(
        "write_origin".to_string(),
        serde_json::json!("curator_restore"),
    );
    let (receipt, runtime_status) = commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, "restore", name),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::Restore,
            preconditions: Vec::new(),
            mutations: vec![SkillMutation::Restore {
                name: name.to_string(),
                archive_name: name.to_string(),
                expected_archive_revision: archived_revision,
                expected_live: ExpectedSkillRevision::Absent,
            }],
            metadata: SkillMetadataDelta {
                provenance: BTreeMap::from([(name.to_string(), provenance)]),
                usage: BTreeMap::from([(name.to_string(), usage)]),
                curator_log_entries: vec![curator_log_entry("restore", Some(name), &backup, &[])],
                ..Default::default()
            },
        },
    )?;
    if let Some(origin) = skill_origin(&ctx.cwd(), name) {
        ctx.evolution_archived(name, &origin, false);
    }
    Ok(CuratorResult {
        success: true,
        message: format!("Skill '{name}' restored."),
        actions: None,
        data: Some(receipt_data(&receipt, runtime_status)),
    })
}

fn consolidate_skills(
    ctx: &dyn CuratorHost,
    root: &Path,
    into: &str,
    targets: Vec<String>,
    include_non_agent_created: bool,
    include_bundled: bool,
) -> Result<CuratorResult, SkillSupportError> {
    validate_curator_skill_name(into)?;
    let targets = normalize_targets(targets)?;
    if targets.len() < 2 {
        return Err(SkillSupportError::InvalidInput(
            "consolidate requires at least two target skills".to_string(),
        ));
    }
    if targets.iter().any(|target| target == into) {
        return Err(SkillSupportError::InvalidInput(
            "consolidate destination cannot also be a target".to_string(),
        ));
    }

    let destination = root.join(into);
    if destination.exists() {
        return consolidate_existing_result(ctx, root, into, &targets);
    }
    for target in &targets {
        validate_curator_skill_name(target)?;
        require_archive_allowed(
            &ctx.cwd(),
            root,
            target,
            include_non_agent_created,
            include_bundled,
        )?;
        if !root.join(target).join("SKILL.md").is_file() {
            return Err(SkillSupportError::InvalidInput(format!(
                "target skill '{target}' not found"
            )));
        }
        if archive_root(root).join(target).exists() {
            return Err(SkillSupportError::InvalidInput(format!(
                "archived skill '{target}' already exists"
            )));
        }
    }

    let mut sources = Vec::new();
    for target in &targets {
        let content = fs::read_to_string(root.join(target).join("SKILL.md")).map_err(|e| {
            SkillSupportError::Execution(format!("failed to read target skill '{target}': {e}"))
        })?;
        sources.push((target.clone(), content));
    }

    let actions = vec![format!("consolidate: {} -> {}", targets.join(", "), into)];
    let backup = create_curator_backup(root)?;
    let store = SkillStore::open(root).map_err(skill_store_error)?;
    let mut expected_sources = Vec::new();
    let mut preconditions = Vec::new();
    let mut usage = BTreeMap::new();
    let mut provenance = BTreeMap::new();
    for target in &targets {
        let revision = store
            .current_revision(target)
            .map_err(skill_store_error)?
            .ok_or_else(|| {
                SkillSupportError::InvalidInput(format!("skill '{target}' not found"))
            })?;
        expected_sources.push((target.clone(), revision));
        preconditions.extend(archive_preconditions(
            target,
            include_non_agent_created,
            include_bundled,
        ));
        let mut usage_patch = SkillMetadataPatch::default();
        usage_patch
            .update
            .insert("state".to_string(), serde_json::json!("archived"));
        usage.insert(target.clone(), usage_patch);
        let mut provenance_patch = SkillMetadataPatch::default();
        provenance_patch.update.insert(
            "write_origin".to_string(),
            serde_json::json!("curator_consolidate_source"),
        );
        provenance.insert(target.clone(), provenance_patch);
    }
    let now = Utc::now();
    let mut destination_usage = SkillMetadataPatch::default();
    destination_usage
        .create
        .insert("created_at".to_string(), serde_json::json!(now));
    destination_usage
        .update
        .insert("state".to_string(), serde_json::json!("active"));
    usage.insert(into.to_string(), destination_usage);
    let mut destination_provenance = SkillMetadataPatch::default();
    destination_provenance
        .update
        .insert("origin".to_string(), serde_json::json!("agent_created"));
    destination_provenance
        .create
        .insert("created_by".to_string(), serde_json::json!("agent"));
    destination_provenance.update.insert(
        "write_origin".to_string(),
        serde_json::json!("curator_consolidate"),
    );
    provenance.insert(into.to_string(), destination_provenance);
    let destination_package = SkillPackage {
        name: into.to_string(),
        files: vec![SkillPackageFile {
            relative_path: PathBuf::from("SKILL.md"),
            content: render_consolidated_skill(into, &sources).into_bytes(),
            executable: false,
        }],
    };
    let (receipt, runtime_status) = commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, "consolidate", into),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::Consolidate,
            preconditions,
            mutations: vec![SkillMutation::Consolidate {
                sources: expected_sources,
                destination: destination_package,
                expected_destination: ExpectedSkillRevision::Absent,
            }],
            metadata: SkillMetadataDelta {
                provenance,
                usage,
                curator_log_entries: vec![curator_log_entry(
                    "consolidate",
                    Some(into),
                    &backup,
                    &actions,
                )],
                ..Default::default()
            },
        },
    )?;

    Ok(CuratorResult {
        success: true,
        message: format!("Consolidated {} skill(s) into '{into}'.", targets.len()),
        actions: Some(actions),
        data: Some(receipt_data(&receipt, runtime_status)),
    })
}

fn consolidate_existing_result(
    ctx: &dyn CuratorHost,
    root: &Path,
    into: &str,
    targets: &[String],
) -> Result<CuratorResult, SkillSupportError> {
    let destination = root.join(into);
    if !destination.join("SKILL.md").is_file() {
        return Err(SkillSupportError::InvalidInput(format!(
            "destination skill '{into}' already exists but is not a skill"
        )));
    }
    if load_project_provenance(&ctx.cwd())
        .ok()
        .and_then(|store| store.skills.get(into).cloned())
        .is_some_and(|record| record.origin != SkillOrigin::AgentCreated)
    {
        return Err(SkillSupportError::InvalidInput(format!(
            "destination skill '{into}' already exists with non-agent provenance"
        )));
    }

    for target in targets {
        validate_curator_skill_name(target)?;
        if root.join(target).join("SKILL.md").exists() {
            return Err(SkillSupportError::InvalidInput(format!(
                "destination skill '{into}' already exists; target skill '{target}' is still live"
            )));
        }
        if !archive_root(root).join(target).join("SKILL.md").is_file() {
            return Err(SkillSupportError::InvalidInput(format!(
                "destination skill '{into}' already exists; archived target skill '{target}' not found"
            )));
        }
    }

    ctx.reload_registry()?;
    let actions = vec![format!(
        "unchanged: {} already consolidated into {}",
        targets.join(", "),
        into
    )];
    Ok(CuratorResult {
        success: true,
        message: format!("Consolidation into '{into}' already exists."),
        actions: Some(actions),
        data: None,
    })
}

#[allow(clippy::too_many_arguments)]
fn review_and_patch_skill(
    ctx: &dyn CuratorHost,
    root: &Path,
    name: &str,
    file_path: Option<&str>,
    old: &str,
    new: &str,
    replace_all: bool,
    review_notes: Option<&str>,
    dry_run: bool,
) -> Result<CuratorResult, SkillSupportError> {
    validate_curator_skill_name(name)?;
    if old.is_empty() {
        return Err(SkillSupportError::InvalidInput(
            "old_string cannot be empty".to_string(),
        ));
    }
    let skill_dir = root.join(name);
    if !skill_dir.join("SKILL.md").is_file() {
        return Err(SkillSupportError::InvalidInput(format!(
            "skill '{name}' not found"
        )));
    }
    require_review_patch_allowed(&ctx.cwd(), root, name)?;
    let target = resolve_review_patch_target(&skill_dir, file_path)?;
    let original = fs::read_to_string(&target)
        .map_err(|e| SkillSupportError::Execution(format!("failed to read {:?}: {e}", target)))?;
    let matches = original.matches(old).count();
    if matches == 0 {
        return Err(SkillSupportError::InvalidInput(
            "old_string was not found in target file".to_string(),
        ));
    }
    let updated = if replace_all {
        original.replace(old, new)
    } else {
        original.replacen(old, new, 1)
    };
    if is_skill_md(&target) {
        validate_skill_content(&updated)?;
    } else if updated.len() > MAX_PATCHED_SUPPORTING_FILE_BYTES {
        return Err(SkillSupportError::InvalidInput(format!(
            "supporting file exceeds {MAX_PATCHED_SUPPORTING_FILE_BYTES} bytes"
        )));
    }

    let replacements = if replace_all { matches } else { 1 };
    let mut actions = vec![format!(
        "review_and_patch: {} ({replacements} replacement{})",
        target.strip_prefix(root).unwrap_or(&target).display(),
        if replacements == 1 { "" } else { "s" }
    )];
    if let Some(notes) = review_notes
        .map(str::trim)
        .filter(|notes| !notes.is_empty())
    {
        actions.push(format!("review notes: {notes}"));
    }

    if dry_run {
        return Ok(CuratorResult {
            success: true,
            message: format!("Curator review patch dry-run found {replacements} replacement(s)."),
            actions: Some(actions),
            data: None,
        });
    }

    let backup = create_curator_backup(root)?;
    let store = SkillStore::open(root).map_err(skill_store_error)?;
    let revision = store
        .current_revision(name)
        .map_err(skill_store_error)?
        .ok_or_else(|| SkillSupportError::InvalidInput(format!("skill '{name}' not found")))?;
    let relative = target.strip_prefix(&skill_dir).map_err(|_| {
        SkillSupportError::InvalidInput(
            "review patch target escaped the skill directory".to_string(),
        )
    })?;
    let now = Utc::now();
    let mut usage = SkillMetadataPatch::default();
    usage.increment.insert("patch_count".to_string(), 1);
    usage
        .update
        .insert("last_patched_at".to_string(), serde_json::json!(now));
    let mut provenance = SkillMetadataPatch::default();
    provenance.update.insert(
        "write_origin".to_string(),
        serde_json::json!("curator_review_patch"),
    );
    let (receipt, runtime_status) = commit_curator(
        ctx,
        root,
        SkillCommitRequest {
            operation_id: curator_operation_id(ctx, "review-and-patch", name),
            actor: curator_actor(ctx),
            operation: SkillOperationKind::CuratorRun,
            preconditions: vec![
                SkillMetadataPrecondition {
                    store: SkillMetadataStore::Usage,
                    skill: name.to_string(),
                    field: "pinned".to_string(),
                    predicate: SkillMetadataPredicate::MissingOrEquals,
                    value: Value::Bool(false),
                },
                SkillMetadataPrecondition {
                    store: SkillMetadataStore::Provenance,
                    skill: name.to_string(),
                    field: "origin".to_string(),
                    predicate: SkillMetadataPredicate::Equals,
                    value: serde_json::json!("agent_created"),
                },
            ],
            mutations: vec![SkillMutation::PatchText {
                name: name.to_string(),
                expected: ExpectedSkillRevision::Exact(revision),
                relative_path: relative.to_path_buf(),
                old_string: old.to_string(),
                new_string: new.to_string(),
                replace_all,
            }],
            metadata: SkillMetadataDelta {
                provenance: BTreeMap::from([(name.to_string(), provenance)]),
                usage: BTreeMap::from([(name.to_string(), usage)]),
                curator_log_entries: vec![curator_log_entry(
                    "review_and_patch",
                    Some(name),
                    &backup,
                    &actions,
                )],
                ..Default::default()
            },
        },
    )?;

    Ok(CuratorResult {
        success: true,
        message: format!("Review patch applied to skill '{name}'."),
        actions: Some(actions),
        data: Some(serde_json::json!({
            "path": target.display().to_string(),
            "replacements": replacements,
            "transaction": receipt_data(&receipt, runtime_status),
        })),
    })
}

fn require_review_patch_allowed(
    cwd: &Path,
    root: &Path,
    name: &str,
) -> Result<(), SkillSupportError> {
    let usage = load_store(root).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    if usage.skills.get(name).is_some_and(|record| record.pinned) {
        return Err(SkillSupportError::InvalidInput(format!(
            "skill '{name}' is pinned; curator review patches are disabled until it is unpinned"
        )));
    }

    let provenance =
        load_project_provenance(cwd).map_err(|e| SkillSupportError::Execution(e.to_string()))?;
    match provenance.skills.get(name).map(|record| &record.origin) {
        Some(SkillOrigin::AgentCreated) => Ok(()),
        Some(origin) => Err(SkillSupportError::InvalidInput(format!(
            "review_and_patch only modifies agent-created skills; skill '{name}' has origin {origin:?}"
        ))),
        None => Err(SkillSupportError::InvalidInput(format!(
            "review_and_patch requires provenance for skill '{name}' and only modifies agent-created skills"
        ))),
    }
}

fn normalize_targets(targets: Vec<String>) -> Result<Vec<String>, SkillSupportError> {
    let mut normalized = Vec::new();
    for target in targets {
        let target = target.trim();
        if target.is_empty() {
            continue;
        }
        if !normalized.iter().any(|existing| existing == target) {
            normalized.push(target.to_string());
        }
    }
    if normalized.is_empty() {
        return Err(SkillSupportError::InvalidInput(
            "consolidate requires target skills".to_string(),
        ));
    }
    Ok(normalized)
}

fn resolve_review_patch_target(
    dir: &Path,
    file_path: Option<&str>,
) -> Result<PathBuf, SkillSupportError> {
    match file_path.map(str::trim).filter(|path| !path.is_empty()) {
        None | Some("SKILL.md") => Ok(dir.join("SKILL.md")),
        Some(path) => resolve_review_supporting_path(dir, path),
    }
}

fn resolve_review_supporting_path(
    dir: &Path,
    file_path: &str,
) -> Result<PathBuf, SkillSupportError> {
    let relative = Path::new(file_path);
    if relative.is_absolute() {
        return Err(SkillSupportError::InvalidInput(
            "file_path must be relative".to_string(),
        ));
    }
    let mut components = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => components.push(part.to_owned()),
            _ => {
                return Err(SkillSupportError::InvalidInput(
                    "file_path cannot contain '.', '..', prefixes, or root components".to_string(),
                ));
            }
        }
    }
    let Some(first) = components.first().and_then(|part| part.to_str()) else {
        return Err(SkillSupportError::InvalidInput(
            "file_path cannot be empty".to_string(),
        ));
    };
    if !PATCHABLE_SUPPORTING_DIRS.contains(&first) {
        return Err(SkillSupportError::InvalidInput(format!(
            "file_path must be SKILL.md or start with one of: {}",
            PATCHABLE_SUPPORTING_DIRS.join(", ")
        )));
    }
    let target = components
        .into_iter()
        .fold(dir.to_path_buf(), |acc, part| acc.join(part));
    if !target.is_file() {
        return Err(SkillSupportError::InvalidInput(format!(
            "supporting file '{}' not found",
            file_path
        )));
    }
    Ok(target)
}

fn validate_curator_skill_name(name: &str) -> Result<(), SkillSupportError> {
    let valid = !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_');
    if valid {
        Ok(())
    } else {
        Err(SkillSupportError::InvalidInput(format!(
            "invalid skill name '{name}'; use letters, numbers, '-' or '_'"
        )))
    }
}

fn validate_skill_content(content: &str) -> Result<(), SkillSupportError> {
    let trimmed = content.trim_start();
    if !trimmed.starts_with("---") || !trimmed[3..].contains("\n---") {
        return Err(SkillSupportError::InvalidInput(
            "SKILL.md must contain YAML frontmatter".to_string(),
        ));
    }
    if !trimmed.contains("\nname:") && !trimmed.contains("\r\nname:") {
        return Err(SkillSupportError::InvalidInput(
            "SKILL.md frontmatter must include name".to_string(),
        ));
    }
    if !trimmed.contains("\ndescription:") && !trimmed.contains("\r\ndescription:") {
        return Err(SkillSupportError::InvalidInput(
            "SKILL.md frontmatter must include description".to_string(),
        ));
    }
    Ok(())
}

fn is_skill_md(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("SKILL.md")
}

fn render_consolidated_skill(into: &str, sources: &[(String, String)]) -> String {
    let title = into.replace(['-', '_'], " ");
    let source_names = sources
        .iter()
        .map(|(name, _)| format!("`{name}`"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut content = String::new();
    let _ = writeln!(content, "---");
    let _ = writeln!(content, "name: {into}");
    let _ = writeln!(
        content,
        "description: Umbrella skill consolidated from {source_names}."
    );
    let _ = writeln!(content, "---\n");
    let _ = writeln!(content, "# {}\n", title);
    let _ = writeln!(
        content,
        "This umbrella skill consolidates reusable guidance from {source_names}.\n"
    );
    for (name, source) in sources {
        let _ = writeln!(content, "## From `{name}`\n");
        let body = strip_skill_frontmatter(source).trim();
        if body.is_empty() {
            let _ = writeln!(content, "- Review archived skill `{name}` for details.\n");
        } else {
            let _ = writeln!(content, "{body}\n");
        }
    }
    content
}

fn strip_skill_frontmatter(content: &str) -> &str {
    let trimmed = content.trim_start();
    if !trimmed.starts_with("---") {
        return content;
    }
    let after_first = &trimmed[3..];
    if let Some(end) = after_first.find("\n---") {
        &after_first[end + 4..]
    } else {
        content
    }
}

fn archive_root(root: &Path) -> PathBuf {
    root.join(".archive")
}

fn last_activity(record: &crate::skill_telemetry::SkillTelemetry) -> DateTime<Utc> {
    [
        record.last_viewed_at,
        record.last_used_at,
        record.last_patched_at,
    ]
    .into_iter()
    .flatten()
    .max()
    .unwrap_or(record.created_at)
}

fn quality_retain_reason(record: &crate::skill_telemetry::SkillTelemetry) -> Option<String> {
    let quality = record.quality.as_ref()?;
    let helpful = quality.helpful_score.unwrap_or_default();
    let specificity = quality.specificity_score.unwrap_or_default();
    if helpful >= QUALITY_RETAIN_HELPFUL_SCORE {
        Some(format!("helpful_score {helpful:.3}"))
    } else if specificity >= QUALITY_RETAIN_SPECIFICITY_SCORE {
        Some(format!("specificity_score {specificity:.3}"))
    } else {
        None
    }
}

fn create_curator_backup(root: &Path) -> Result<PathBuf, SkillSupportError> {
    use kcoder_config::PrivateDirectory;
    use std::ffi::{OsStr, OsString};

    let directory = PrivateDirectory::open_or_create(root)
        .and_then(|store| store.open_child(OsStr::new(BACKUPS_DIR), true))
        .map_err(|error| {
            SkillSupportError::Execution(format!("failed to open backup directory: {error}"))
        })?;
    let name = OsString::from(format!("{}.tar.gz", timestamp_slug()));
    let pending = OsString::from(format!(".{}.partial", uuid::Uuid::new_v4()));
    let file = directory
        .open_read_write_file(&pending, true)
        .map_err(|error| {
            SkillSupportError::Execution(format!("failed to create curator backup: {error}"))
        })?;

    // Keep the archive out of the restore inventory until the gzip trailer and
    // file contents have been flushed. A timestamp collision must never overwrite a backup.
    let result = (|| -> anyhow::Result<()> {
        let mut encoder = GzEncoder::new(&file, Compression::default());
        write_tar_archive(root, &mut encoder)?;
        encoder.finish()?.sync_all()?;
        let expected = PrivateDirectory::identity_of_file(&file)?;
        anyhow::ensure!(
            PrivateDirectory::same_file_identity(
                &directory.regular_file_identity(&pending)?,
                &expected
            ),
            "curator backup staging file changed"
        );
        directory.rename_no_replace(&pending, &name)?;
        Ok(())
    })();
    if let Err(error) = result {
        if let (Ok(original), Ok(current)) = (
            PrivateDirectory::identity_of_file(&file),
            directory.regular_file_identity(&pending),
        ) && PrivateDirectory::same_file_identity(&current, &original)
        {
            let _ = directory.remove_regular_file(&pending);
        }
        return Err(SkillSupportError::Execution(format!(
            "failed to write curator backup: {error}"
        )));
    }
    Ok(root.join(BACKUPS_DIR).join(name))
}

fn timestamp_slug() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}-{:09}", now.as_secs(), now.subsec_nanos())
}

fn write_tar_archive(root: &Path, writer: &mut impl Write) -> io::Result<()> {
    let mut entries = Vec::new();
    for entry in WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.depth() != 1 || entry.file_name() != BACKUPS_DIR)
    {
        let entry = entry?;
        // Only root coordination locks are transient. A package may legitimately
        // ship its own lock files, including a file with the same name.
        if entry.depth() == 1
            && entry.file_type().is_file()
            && (entry.file_name() == ".usage.json.lock" || entry.file_name() == ".curator-run.lock")
        {
            continue;
        }
        entries.push(entry.into_path());
    }
    entries.sort();

    for path in entries {
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let relative = path.strip_prefix(root).map_err(io::Error::other)?;
        if metadata.is_dir() {
            write_tar_header(writer, relative, 0, true, &metadata)?;
        } else if metadata.is_file() {
            let content = fs::read(&path)?;
            write_tar_header(writer, relative, content.len() as u64, false, &metadata)?;
            writer.write_all(&content)?;
            write_tar_padding(writer, content.len() as u64)?;
        }
    }
    writer.write_all(&[0u8; 1024])?;
    Ok(())
}

fn write_tar_header(
    writer: &mut impl Write,
    relative: &Path,
    size: u64,
    is_dir: bool,
    metadata: &fs::Metadata,
) -> io::Result<()> {
    let mut header = [0u8; 512];
    let path = tar_path(relative, is_dir);
    let (name, prefix) = split_tar_path(&path)?;
    write_bytes(&mut header, 0, 100, name.as_bytes());
    write_octal(&mut header, 100, 8, if is_dir { 0o755 } else { 0o644 });
    write_octal(&mut header, 108, 8, 0);
    write_octal(&mut header, 116, 8, 0);
    write_octal(&mut header, 124, 12, size);
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    write_octal(&mut header, 136, 12, mtime);
    for byte in &mut header[148..156] {
        *byte = b' ';
    }
    header[156] = if is_dir { b'5' } else { b'0' };
    write_bytes(&mut header, 257, 6, b"ustar\0");
    write_bytes(&mut header, 263, 2, b"00");
    write_bytes(&mut header, 345, 155, prefix.as_bytes());
    let checksum = header.iter().map(|byte| u32::from(*byte)).sum::<u32>();
    write_checksum(&mut header, checksum);
    writer.write_all(&header)
}

fn tar_path(path: &Path, is_dir: bool) -> String {
    let mut path = path
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    if is_dir && !path.ends_with('/') {
        path.push('/');
    }
    path
}

fn split_tar_path(path: &str) -> io::Result<(&str, &str)> {
    if path.len() <= 100 {
        return Ok((path, ""));
    }
    for idx in path.match_indices('/').map(|(idx, _)| idx).rev() {
        let prefix = &path[..idx];
        let name = &path[idx + 1..];
        if prefix.len() <= 155 && name.len() <= 100 {
            return Ok((name, prefix));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("tar path too long: {path}"),
    ))
}

fn write_bytes(header: &mut [u8; 512], offset: usize, len: usize, bytes: &[u8]) {
    let count = bytes.len().min(len);
    header[offset..offset + count].copy_from_slice(&bytes[..count]);
}

fn write_octal(header: &mut [u8; 512], offset: usize, len: usize, value: u64) {
    let encoded = format!("{value:0width$o}\0", width = len - 1);
    write_bytes(header, offset, len, encoded.as_bytes());
}

fn write_checksum(header: &mut [u8; 512], value: u32) {
    let encoded = format!("{value:06o}\0 ");
    write_bytes(header, 148, 8, encoded.as_bytes());
}

fn write_tar_padding(writer: &mut impl Write, size: u64) -> io::Result<()> {
    let padding = (512 - (size % 512)) % 512;
    if padding > 0 {
        writer.write_all(&vec![0u8; padding as usize])?;
    }
    Ok(())
}

fn required_name(name: Option<String>) -> Result<String, SkillSupportError> {
    let name = name.unwrap_or_default();
    if name.trim().is_empty() {
        return Err(SkillSupportError::InvalidInput(
            "name is required for this action".to_string(),
        ));
    }
    Ok(name.trim().to_string())
}

fn required_text(value: Option<String>, field: &str) -> Result<String, SkillSupportError> {
    let value = value.unwrap_or_default();
    if value.is_empty() {
        return Err(SkillSupportError::InvalidInput(format!(
            "{field} is required for review_and_patch"
        )));
    }
    Ok(value)
}

#[cfg(test)]
mod backup_tests {
    use super::*;
    use flate2::read::GzDecoder;
    use kcoder_skills::CuratorScheduleState;
    use std::io::Read;

    #[test]
    fn backup_while_curator_lease_is_held_keeps_the_schedule_and_package_files() {
        let private = tempfile::tempdir().unwrap();
        let root = private.path().join("skills");
        let store = SkillStore::open(&root).unwrap();
        let lease = store.try_curator_run_lease().unwrap().unwrap();
        lease
            .record(&CuratorScheduleState::seeded(Utc::now()))
            .unwrap();
        fs::create_dir_all(root.join("demo")).unwrap();
        fs::write(root.join("demo/SKILL.md"), "private skill content").unwrap();
        fs::write(root.join("demo/.curator-run.lock"), "package data").unwrap();
        fs::write(root.join("demo/dependencies.lock"), "pinned").unwrap();
        fs::write(root.join(".usage.json.lock"), "").unwrap();
        fs::write(root.join(".usage.json"), "{}").unwrap();

        let backup = create_curator_backup(&root).unwrap();
        assert!(store.try_curator_run_lease().unwrap().is_none());
        let mut archive = Vec::new();
        GzDecoder::new(fs::File::open(backup).unwrap())
            .read_to_end(&mut archive)
            .unwrap();
        let names = archive
            .chunks_exact(512)
            .filter(|entry| &entry[257..263] == b"ustar\0")
            .map(|entry| {
                std::str::from_utf8(&entry[..100])
                    .unwrap()
                    .trim_end_matches('\0')
            })
            .collect::<Vec<_>>();
        assert!(!names.contains(&".curator-run.lock"), "{names:?}");
        assert!(!names.contains(&".usage.json.lock"));
        assert!(!names.iter().any(|name| name.starts_with(".backups")));
        for expected in [
            ".curator-schedule.json",
            ".usage.json",
            "demo/SKILL.md",
            "demo/.curator-run.lock",
            "demo/dependencies.lock",
        ] {
            assert!(names.contains(&expected), "{names:?}");
        }
        assert!(
            archive
                .windows(b"private skill content".len())
                .any(|part| part == b"private skill content")
        );
    }

    #[test]
    fn failed_snapshot_never_publishes_a_partial_backup() {
        let private = tempfile::tempdir().unwrap();
        let root = private.path().join("skills");
        fs::create_dir_all(root.join("demo")).unwrap();
        fs::write(root.join("demo/SKILL.md"), "keep").unwrap();
        let previous = create_curator_backup(&root).unwrap();
        let original = fs::read(&previous).unwrap();
        // A tar name with no usable split must fail after earlier entries were written.
        fs::write(root.join("z".repeat(110)), "too long").unwrap();
        let error = create_curator_backup(&root).unwrap_err();
        assert!(error.to_string().contains("tar path too long"), "{error}");
        assert_eq!(fs::read_dir(root.join(BACKUPS_DIR)).unwrap().count(), 1);
        assert_eq!(fs::read(previous).unwrap(), original);
    }
}
