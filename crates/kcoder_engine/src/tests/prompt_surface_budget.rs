mod prompt_surface_budget {
//! Deterministic system-prompt surface measurements, budgets and duplication guards.
//!
//! Each surface runs one real turn against a recording provider and measures the
//! exact `system` text and tool definitions the provider receives. Workspace paths
//! and the test executable name are replaced by fixed placeholders so the counts do
//! not depend on where the test runs. Budgets sit just above the measured sizes:
//! growth must be a deliberate, reviewed budget change.
use super::*;
use crate::prompt_runtime::{ENGINEERING_GUIDANCE, EXTENDED_TASK_GUIDANCE, FULL_TASK_GUIDANCE, OFFICE_GUIDANCE};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Surface {
    CliFull,
    CliFullDirect,
    CliCore,
    CliNano,
    CliNone,
    Orchestrate,
    StudioKcoder,
    StudioKworker,
    ExploreSubagent,
}

impl Surface {
    const ALL: [Surface; 9] = [
        Surface::CliFull,
        Surface::CliFullDirect,
        Surface::CliCore,
        Surface::CliNano,
        Surface::CliNone,
        Surface::Orchestrate,
        Surface::StudioKcoder,
        Surface::StudioKworker,
        Surface::ExploreSubagent,
    ];

    fn label(self) -> &'static str {
        match self {
            Surface::CliFull => "cli_full",
            Surface::CliFullDirect => "cli_full_direct",
            Surface::CliCore => "cli_core",
            Surface::CliNano => "cli_nano",
            Surface::CliNone => "cli_none",
            Surface::Orchestrate => "orchestrate",
            Surface::StudioKcoder => "studio_kcoder",
            Surface::StudioKworker => "studio_kworker",
            Surface::ExploreSubagent => "explore_subagent",
        }
    }

    /// Previous Linux fixture measurements (system + compact definitions):
    /// CLI 8,274 + 88,244, Studio KCoder 8,274 + 93,497, KWorker 9,672 + 94,257.
    /// The new combined limits include the whole Full decision block.
    fn full_combined_limit(self) -> Option<usize> {
        match self {
            Surface::CliFull => Some(44_250),
            Surface::CliFullDirect => Some(73_500),
            Surface::StudioKcoder => Some(47_000),
            Surface::StudioKworker => Some(46_750),
            _ => None,
        }
    }
}

/// Keep the Full decision paragraph under its own budget.
/// Charge it independently so that the shared system limits cannot drift.
const FULL_DECISION_CHARS_LIMIT: usize = 2_800;
// The extended guidance is shared across the two modes up to the role-specific examples.
const ENGINEERING_EXAMPLE_CHARS_LIMIT: usize = 5_900;
const OFFICE_EXAMPLE_CHARS_LIMIT: usize = 4_850;

/// Upper bounds in Unicode scalar values for one rendered surface.
struct SurfaceBudget {
    surface: Surface,
    shared_system_chars: usize,
    /// Compact JSON of the attached tool definitions.
    tools_json_chars: usize,
}

/// Keep an opt-out surface so the deferred definitions remain subject to the
/// same character, rule and duplication checks as the default request.
const SURFACE_BUDGETS: &[SurfaceBudget] = &[
    SurfaceBudget {
        surface: Surface::CliFull,
        shared_system_chars: 8_600,
        tools_json_chars: 33_000,
    },
    SurfaceBudget {
        surface: Surface::CliFullDirect,
        shared_system_chars: 8_600,
        tools_json_chars: 63_000,
    },
    SurfaceBudget {
        surface: Surface::CliCore,
        shared_system_chars: 6_600,
        tools_json_chars: 35_000,
    },
    SurfaceBudget {
        surface: Surface::CliNano,
        shared_system_chars: 4_750,
        tools_json_chars: 15_000,
    },
    SurfaceBudget {
        surface: Surface::CliNone,
        shared_system_chars: 3_500,
        tools_json_chars: 2,
    },
    SurfaceBudget {
        surface: Surface::Orchestrate,
        shared_system_chars: 15_400,
        tools_json_chars: 82_000,
    },
    SurfaceBudget {
        surface: Surface::StudioKcoder,
        shared_system_chars: 8_600,
        tools_json_chars: 36_000,
    },
    SurfaceBudget {
        surface: Surface::StudioKworker,
        shared_system_chars: 10_050,
        tools_json_chars: 36_000,
    },
    SurfaceBudget {
        surface: Surface::ExploreSubagent,
        shared_system_chars: 7_000,
        tools_json_chars: 11_500,
    },
];

/// A system paragraph may share at most this many word 8-grams with the attached
/// tool descriptions; a larger overlap means a rule is stated in two places.
const MAX_SHARED_EIGHT_GRAMS_PER_PARAGRAPH: usize = 2;

/// SHA-256 of `KUNLUNMETA_PROFILE_PROMPT`. The developer profile is fixed product
/// copy: any change must be an explicit, reviewed update of this digest.
const KUNLUNMETA_PROFILE_SHA256: &str =
    "2cea908ee1eb62825a3aa1dae91c62285dd6cea1e03ed9c7f636ca3845f61f3e";

const CWD_PLACEHOLDER: &str = "<workspace>";
const EXE_PLACEHOLDER: &str = "<executable>";

struct RenderedSurface {
    system: String,
    cache_prefix_bytes: usize,
    tools: Vec<kcoder_types::ToolDefinition>,
}

fn presentation(mode: kcoder_types::StudioWorkMode) -> Option<kcoder_types::ClientPresentationV1> {
    Some(kcoder_types::ClientPresentationV1 {
        version: 1,
        studio_work_mode: Some(mode),
        inline_widgets: true,
        isolated_widgets: false,
    })
}

/// Limit the catalog to these two skills even when TMPDIR sits inside a project.
fn fixture_skills(root: &std::path::Path) -> SkillRegistry {
    let skills = root.join("fixture-skills");
    for (name, description) in [
        (
            "fixture-report",
            "Write a structured status report from supplied notes.",
        ),
        (
            "fixture-review",
            "Review a supplied change for correctness risks.",
        ),
    ] {
        let directory = skills.join(name);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {description}\n---\n\nFixture body.\n"),
        )
        .unwrap();
    }
    SkillRegistry::load_for_profile(root, [skills], &root.join("test-config"), false).unwrap()
}

/// The host-composed registry: profile tools plus Config, after the default
/// `tools.disabled` patterns, as the CLI and app-server compose it.
fn surface_registry(surface: Surface) -> ToolRegistry {
    let disabled = Settings::default().tools.disabled;
    let compose = |registry: ToolRegistry| {
        registry
            .register(kcoder_tools::ConfigTool)
            .filtered_out_by_patterns(&disabled)
    };
    let full = compose(kcoder_tools::default_registry());
    match surface {
        Surface::CliCore => compose(kcoder_tools::core_registry()),
        Surface::CliNano => compose(kcoder_tools::nano_registry()),
        Surface::CliNone => ToolRegistry::new(),
        Surface::ExploreSubagent => crate::agent::filter_tools_for_agent_kind(
            &full,
            kcoder_tools::AgentKind::Explore,
            false,
        ),
        _ => full,
    }
}

fn normalize(text: &str, cwd: &std::path::Path) -> String {
    let mut text = text.replace(&cwd.display().to_string(), CWD_PLACEHOLDER);
    if let Some(stem) = std::env::current_exe()
        .ok()
        .and_then(|path| {
            path.file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
        })
        .filter(|stem| !stem.trim().is_empty())
    {
        text = text.replace(&format!("`{stem}`"), &format!("`{EXE_PLACEHOLDER}`"));
    }
    text
}

async fn render_surface_in(
    surface: Surface,
    root: &std::path::Path,
    model: &str,
    window: usize,
) -> RenderedSurface {
    let mut settings = crate::test_support::engine_builder::fixture_settings();
    settings.permission_mode = PermissionMode::Yolo;
    settings.model = model.to_string();
    match surface {
        Surface::CliFullDirect => settings.tools.defer_extensions = false,
        Surface::CliCore => settings.tools.profile = kcoder_config::ToolProfile::Core,
        Surface::CliNano => settings.tools.profile = kcoder_config::ToolProfile::Nano,
        Surface::CliNone => settings.tools.profile = kcoder_config::ToolProfile::None,
        _ => {}
    }
    settings.context_window_tokens = Some(window);
    settings.context_output_headroom = Some(2_048);
    settings.max_tokens = Some(4_096);
    let requests = Arc::new(Mutex::new(Vec::new()));
    let mut engine = TestEngineBuilder::new(root)
        .provider(Arc::new(RequestRecordingProvider {
            requests: Arc::clone(&requests),
        }))
        .settings(settings)
        .skill_registry(fixture_skills(root))
        .tool_registry(surface_registry(surface))
        .build_with_profile_directory();
    match surface {
        Surface::StudioKcoder | Surface::StudioKworker => {
            let mode = if surface == Surface::StudioKcoder {
                kcoder_types::StudioWorkMode::Kcoder
            } else {
                kcoder_types::StudioWorkMode::Kworker
            };
            engine = engine
                .with_studio_work_mode(Some(mode))
                .with_client_presentation(presentation(mode))
                .with_widget_tool(kcoder_tools::ShowWidgetTool::preview());
        }
        Surface::Orchestrate => {
            engine
                .state
                .enter_orchestrate_before_first_message()
                .unwrap();
        }
        Surface::ExploreSubagent => {
            engine = engine.with_agent_depth(1).with_subagent_system_prompt(Some(
                kcoder_tools::AgentKind::Explore.system_prompt().to_string(),
            ));
        }
        Surface::CliFull
        | Surface::CliFullDirect
        | Surface::CliCore
        | Surface::CliNano
        | Surface::CliNone => {}
    }
    crate::test_support::engine_builder::initialize_owned_native_profile(&engine).unwrap();
    engine.state.add_message(Message::user_text("hi"));
    engine
        .run_turn_stream(&kcoder_permissions::AutoAllowPrompt)
        .collect::<Vec<_>>()
        .await;
    // Session-end work may add an auxiliary request without a system prompt.
    let request = requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| request.system.is_some())
        .cloned()
        .expect("foreground request with a system prompt");
    let system = request.system.as_deref().unwrap();
    let prefix = &system[..request.system_cache_prefix_bytes().expect("system cache boundary")];
    RenderedSurface {
        system: normalize(system, root),
        cache_prefix_bytes: normalize(prefix, root).len(),
        tools: request.tools,
    }
}

async fn render_surface(surface: Surface) -> RenderedSurface {
    let root = tempfile::tempdir().unwrap();
    let window = if matches!(surface, Surface::CliNano | Surface::CliNone) {
        16_384
    } else {
        65_536
    };
    render_surface_in(surface, root.path(), "surface-fixture-model", window).await
}

fn chars(text: &str) -> usize {
    text.chars().count()
}

fn tools_json_chars(tools: &[kcoder_types::ToolDefinition]) -> usize {
    chars(&serde_json::to_string(tools).unwrap())
}

fn words(text: &str) -> Vec<String> {
    text.split(|ch: char| !(ch.is_alphanumeric() || ch == '_'))
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn eight_grams(text: &str) -> BTreeSet<String> {
    words(text)
        .windows(8)
        .map(|window| window.join(" "))
        .collect()
}

/// System paragraphs and the 8-grams each shares with the attached tool descriptions.
fn shared_paragraphs(rendered: &RenderedSurface) -> Vec<(String, Vec<String>)> {
    let tool_grams = rendered
        .tools
        .iter()
        .flat_map(|tool| eight_grams(&tool.description))
        .collect::<BTreeSet<_>>();
    rendered
        .system
        .split("\n\n")
        .filter_map(|paragraph| {
            let shared = eight_grams(paragraph)
                .intersection(&tool_grams)
                .cloned()
                .collect::<Vec<_>>();
            (!shared.is_empty()).then(|| (paragraph.to_string(), shared))
        })
        .collect()
}

fn hex_sha256(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

/// Print every surface's measurement; this test never fails on size.
#[tokio::test]
async fn prompt_surface_measurement_report() {
    for surface in Surface::ALL {
        let rendered = render_surface(surface).await;
        let shared = shared_paragraphs(&rendered);
        eprintln!(
            "surface={} system_chars={} tools={} tools_json_chars={} decision_chars={} combined_chars={} shared_paragraphs={} shared_8grams={}",
            surface.label(),
            chars(&rendered.system),
            rendered.tools.len(),
            tools_json_chars(&rendered.tools),
            [
                FULL_TASK_GUIDANCE,
                EXTENDED_TASK_GUIDANCE,
                ENGINEERING_GUIDANCE,
                OFFICE_GUIDANCE
            ]
            .into_iter()
            .filter(|section| rendered.system.contains(*section))
            .map(chars)
            .sum::<usize>(),
            chars(&rendered.system) + tools_json_chars(&rendered.tools),
            shared.len(),
            shared.iter().map(|(_, grams)| grams.len()).sum::<usize>(),
        );
        for (paragraph, grams) in shared {
            let head = paragraph.chars().take(90).collect::<String>();
            eprintln!("  shared={:>3} {head:?}", grams.len());
        }
    }
}

/// Keep the original limits for every shared paragraph. Each additional
/// section must be present exactly once and entirely before the cache boundary.
fn check_surface_budget(budget: &SurfaceBudget, rendered: &RenderedSurface, large_window: bool) {
    let surface = budget.surface;
    let full = surface.full_combined_limit().is_some();
    let office = surface == Surface::StudioKworker;
    let extended = full && large_window;
    let mut extra = 0;
    for (section, expected) in [
        (FULL_TASK_GUIDANCE, full),
        (EXTENDED_TASK_GUIDANCE, extended),
        (ENGINEERING_GUIDANCE, extended && !office),
        (OFFICE_GUIDANCE, extended && office),
    ] {
        let copies = usize::from(expected);
        assert_eq!(
            rendered.system.matches(section).count(),
            copies,
            "{surface:?}"
        );
        let prefix = &rendered.system[..rendered.cache_prefix_bytes];
        assert_eq!(
            prefix.matches(section).count(),
            copies,
            "{surface:?}: stable prefix"
        );
        extra += copies * chars(section);
    }
    let short = usize::from(full) * chars(FULL_TASK_GUIDANCE);
    let extension_limit = match (extended, office) {
        (false, _) => 0,
        (true, false) => ENGINEERING_EXAMPLE_CHARS_LIMIT,
        (true, true) => OFFICE_EXAMPLE_CHARS_LIMIT,
    };
    assert!(
        short <= FULL_DECISION_CHARS_LIMIT,
        "{surface:?}: base decisions"
    );
    assert!(
        extra - short <= extension_limit,
        "{surface:?}: extended examples"
    );
    let system = chars(&rendered.system);
    let tools = tools_json_chars(&rendered.tools);
    assert!(
        system - extra <= budget.shared_system_chars,
        "{surface:?}: system grew to {system} chars (shared budget {} plus {extra} for decisions)",
        budget.shared_system_chars
    );
    assert!(
        tools <= budget.tools_json_chars,
        "{surface:?}: tools {tools} > {}",
        budget.tools_json_chars
    );
    if let Some(limit) = surface.full_combined_limit() {
        assert!(
            system + tools <= limit + extension_limit,
            "{surface:?}: {system} + {tools} exceeds {limit} + {extension_limit}"
        );
    }
}

#[tokio::test]
async fn prompt_surfaces_stay_within_budget() {
    for budget in SURFACE_BUDGETS {
        let rendered = render_surface(budget.surface).await;
        check_surface_budget(budget, &rendered, true);
        if budget.surface.full_combined_limit().is_some() {
            let root = tempfile::tempdir().unwrap();
            let short =
                render_surface_in(budget.surface, root.path(), "surface-fixture-model", 32_768)
                    .await;
            check_surface_budget(budget, &short, false);
            assert_eq!(
                serde_json::to_vec(&short.tools).unwrap(),
                serde_json::to_vec(&rendered.tools).unwrap()
            );
            let common = rendered
                .system
                .replace(EXTENDED_TASK_GUIDANCE, "")
                .replace(ENGINEERING_GUIDANCE, "")
                .replace(OFFICE_GUIDANCE, "");
            assert_eq!(
                common, short.system,
                "{:?}: only the extra examples may vary",
                budget.surface
            );
        }
    }
    assert_eq!(
        SURFACE_BUDGETS
            .iter()
            .map(|budget| budget.surface.label())
            .collect::<Vec<_>>(),
        Surface::ALL.map(Surface::label).to_vec(),
        "every measured surface needs exactly one budget"
    );
}

#[tokio::test]
async fn default_full_surface_only_replaces_deferred_definitions_with_discovery() {
    let direct = render_surface(Surface::CliFullDirect).await;
    let ordinary = render_surface(Surface::CliFull).await;
    let routes = &["ToolSearch", "ToolExecute"];
    let deferred = DEFAULT_FULL_DEFERRED_BUILTINS.iter()
        .map(|name| kcoder_types::model_tool_names::model_name(name))
        .collect::<Vec<_>>();
    let remaining = |surface: &RenderedSurface, attached: &[&str], absent: &[&str]| {
        let names = surface
            .tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<Vec<_>>();
        for &name in attached {
            assert_eq!(
                names.iter().filter(|&&candidate| candidate == name).count(),
                1,
                "{name}"
            );
        }
        for &name in absent {
            assert!(!names.contains(&name), "{name}");
        }
        names
            .into_iter()
            .filter(|name| !attached.contains(name))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        remaining(&direct, &deferred, routes),
        remaining(&ordinary, routes, &deferred),
        "unaffected capabilities must retain their provider order"
    );
    for surface in [&direct, &ordinary] {
        assert!(surface.system.contains("fixture-report"));
        assert!(surface.system.contains("fixture-review"));
    }
    assert!(direct.system.contains("Use the Remember tool"));
    assert!(!ordinary.system.contains("Use the Remember tool"));
    assert!(tools_json_chars(&ordinary.tools) < tools_json_chars(&direct.tools));
}

#[tokio::test]
async fn system_prompt_does_not_restate_attached_tool_descriptions() {
    for surface in Surface::ALL {
        let rendered = render_surface(surface).await;
        for (paragraph, grams) in shared_paragraphs(&rendered) {
            assert!(
                grams.len() <= MAX_SHARED_EIGHT_GRAMS_PER_PARAGRAPH,
                "{}: system paragraph repeats {} 8-grams of an attached tool description; keep the rule in one place.\nparagraph: {paragraph}\nshared: {grams:?}",
                surface.label(),
                grams.len()
            );
        }
    }
}

#[tokio::test]
async fn developer_profile_is_unchanged_and_follows_the_identity_line() {
    assert_eq!(
        hex_sha256(crate::prompt_runtime::KUNLUNMETA_PROFILE_PROMPT),
        KUNLUNMETA_PROFILE_SHA256
    );
    for surface in Surface::ALL {
        let rendered = render_surface(surface).await;
        let identity = if surface == Surface::StudioKworker {
            crate::prompt_runtime::KWORKER_IDENTITY_PROMPT
        } else {
            crate::prompt_runtime::KCODER_IDENTITY_PROMPT
        };
        assert!(
            rendered.system.starts_with(&format!(
                "{identity}\n\n{}\n\n",
                crate::prompt_runtime::KUNLUNMETA_PROFILE_PROMPT
            )),
            "{}: identity and developer profile must lead the system prompt",
            surface.label()
        );
        assert_eq!(
            rendered
                .system
                .matches(crate::prompt_runtime::KUNLUNMETA_PROFILE_PROMPT)
                .count(),
            1,
            "{}",
            surface.label()
        );
    }
}

/// Workspace path and model identifier are per-session facts. They belong to the
/// dynamic tail so the long static prefix stays byte-identical across sessions.
#[tokio::test]
async fn static_system_prefix_is_identical_across_workspaces_and_models() {
    for surface in [Surface::CliFull, Surface::StudioKworker] {
        let first_root = tempfile::tempdir().unwrap();
        let second_root = tempfile::Builder::new()
            .prefix("another-workspace-with-a-longer-name-")
            .tempdir()
            .unwrap();
        let first = render_surface_in(surface, first_root.path(), "first-model", 65_536).await;
        let second = render_surface_in(
            surface,
            second_root.path(),
            "a-different-model-identifier",
            262_144,
        )
        .await;
        assert_eq!(
            serde_json::to_vec(&first.tools).unwrap(),
            serde_json::to_vec(&second.tools).unwrap(),
            "{}: tool order or definition changed across workspaces",
            surface.label()
        );
        let first_raw = first.system.replace(CWD_PLACEHOLDER, "/first");
        let second_raw = second.system.replace(CWD_PLACEHOLDER, "/second/workspace");
        let common = first_raw
            .bytes()
            .zip(second_raw.bytes())
            .take_while(|(left, right)| left == right)
            .count();
        let tail = first_raw
            .find(crate::prompt_runtime::DYNAMIC_CONTEXT_LEAD)
            .expect("dynamic tail marker");
        assert!(
            common >= tail,
            "{}: the system prompt diverges at byte {common}, before the dynamic tail at {tail}:\n{}",
            surface.label(),
            &first_raw[common.saturating_sub(80)..(common + 80).min(first_raw.len())]
        );
        assert!(tail * 2 > first_raw.len(), "{}", surface.label());
    }
}

/// Rules removed from the system prompt because an attached tool already carries
/// them. If a tool description is rewritten, the rule must survive somewhere in
/// that tool's definition (description or schema), or return to the system prompt.
const RELOCATED_RULES: &[(&str, &[&str])] = &[
    (
        SHELL_TOOL,
        &["process lifecycle is scoped to the current session"],
    ),
    (SHELL_TOOL, &["curl http 000 alone does not prove"]),
    (SHELL_TOOL, &["in-command health check alone"]),
    (
        "Agent",
        &["more than 4 sub-agents", "4-running sub-agent cap"],
    ),
    ("Agent", &["keep the parent task open"]),
    ("Agent", &["subagent_type=explore"]),
    ("Skill", &["load it before following its workflow"]),
    ("Skill", &["trust, guard and approval checks still apply"]),
    ("WebSearch", &["empty search is not evidence"]),
    (
        "WorkflowDraft",
        &[
            "read a draft before editing it",
            "read existing drafts before edits",
            "read the existing draft before editing",
        ],
    ),
    ("WorkflowDraft", &["expected_revision"]),
];

#[tokio::test]
async fn rules_dropped_from_the_system_prompt_remain_in_their_tool_definitions() {
    let rendered = render_surface(Surface::CliFullDirect).await;
    for &(tool, variants) in RELOCATED_RULES {
        let tool = kcoder_types::model_tool_names::model_name(tool);
        let definition = rendered
            .tools
            .iter()
            .find(|definition| definition.name == tool)
            .unwrap_or_else(|| panic!("{tool} must be attached on the cli_full_direct surface"));
        let text = serde_json::to_string(definition).unwrap().to_lowercase();
        assert!(
            variants.iter().any(|variant| text.contains(variant)),
            "{tool} no longer states a rule the system prompt delegates to it: {variants:?}"
        );
    }
}
}
