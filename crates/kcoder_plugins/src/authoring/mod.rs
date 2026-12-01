//! Local developer tools for Rust Agent Plugins packages.

mod catalog;
mod package;
mod project;
#[cfg(test)]
mod tests;

use clap::ValueEnum;
use serde::{Deserialize, Serialize};

pub use catalog::{check_catalog, export_catalog};
pub use package::{CheckedPlugin, PackageReceipt, check_plugin, pack};
pub use project::new_project;

pub(super) const COMMUNITY_MARKETPLACE: &str = "kcoder-community";

/// The operating systems and architectures supported by the community catalog.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    LinuxX64,
    WindowsX64,
    MacosArm64,
}

impl Platform {
    pub const ALL: [Self; 3] = [Self::LinuxX64, Self::WindowsX64, Self::MacosArm64];

    pub const fn name(self) -> &'static str {
        match self {
            Self::LinuxX64 => "linux-x64",
            Self::WindowsX64 => "windows-x64",
            Self::MacosArm64 => "macos-arm64",
        }
    }

    fn executable(self) -> &'static str {
        match self {
            Self::WindowsX64 => "kcoder-plugin-tool.exe",
            Self::LinuxX64 | Self::MacosArm64 => "kcoder-plugin-tool",
        }
    }
}
