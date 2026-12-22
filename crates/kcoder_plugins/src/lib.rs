//! KCoder plugin-package discovery, compatible manifest parsing, and runtime contribution entry points.

mod bundled;
mod computer_use;
pub use computer_use::{
    COMPUTER_USE_PLUGIN_ID, computer_use_enabled_in_existing_store, computer_use_enabled_in_store,
    computer_use_guidance_needs_update, computer_use_policy_allows,
    computer_use_requires_explicit_enable,
};
#[cfg(feature = "authoring")]
pub mod authoring;

mod cancellation;
mod contributions;
mod discovery;
mod hosted;
mod icon;
mod identity;
mod manager;
mod manifest;
mod marketplace;
mod marketplace_availability;
mod materialize;
pub mod migration;
mod model;
mod project;
pub use project::PluginProjectBinding;
mod prompts;
pub use prompts::PromptSummary;
mod store;

pub use cancellation::PluginCancellationToken;
pub use discovery::{
    EffectiveMcpContribution, EffectiveMcpServer, EffectiveMcpToolPolicy, EffectivePluginSnapshot,
    LoadedPlugin, PluginLoadDiagnostic, PluginRegistry, PluginSkillRootOwner,
};
pub use identity::{PluginId, PluginIdError};
pub use manager::{
    MarketplaceDiagnostic, MarketplaceListItem, MarketplaceListResult, PluginDoctorReport,
    PluginListItem, PluginListResult, PluginManager, PluginProxySettings, PluginReadResult,
    PluginSkillPolicyConflict, PluginSkillPolicyUpdate, plugin_skill_policy_revision,
};
pub use manifest::{PluginManifestError, load_plugin_manifest};
pub use marketplace::{
    AuthPolicy, InstallPolicy, MarketplaceEntry, MarketplaceManifest, PluginSource,
    find_marketplace_manifest_path, load_marketplace_manifest,
};
pub use model::{
    CompatibilityIssue, CompatibilityLevel, CompatibilityReport, LoadedPluginManifest, PluginAsset,
    PluginContributionDeclarations, PluginHookDeclaration, PluginInterface, PluginManifest,
    PluginManifestFormat, PluginMcpDeclaration, PluginResource,
};
pub use store::{
    CopyStats, InstallLimits, InstalledPluginRecord, InstalledPluginSource, PluginInUseError,
    PluginStore, PluginStoreSnapshot, PluginVersionLease,
};

mod network;
mod proxy_discovery;
pub use network::{plugin_network_error_kind, validate_plugin_proxy};
pub use proxy_discovery::ProxyDetection;
