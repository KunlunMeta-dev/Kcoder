use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};
use kcoder_plugins::authoring::{
    Platform, check_catalog, check_plugin, export_catalog, new_project, pack,
};

#[derive(Parser)]
#[command(version, about = "Develop and distribute Rust tool plugins for KCoder")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Generate a Cargo project with an example tool and plugin manifests.
    New {
        destination: PathBuf,
        #[arg(long)]
        name: String,
        #[arg(long)]
        sdk_path: PathBuf,
    },
    /// Check an Agent Plugins directory with KCoder's manifest validation.
    Check { plugin: PathBuf },
    /// Package a release executable and Agent Plugins directory as a ZIP.
    Pack {
        plugin: PathBuf,
        #[arg(long)]
        binary: PathBuf,
        #[arg(long, value_enum)]
        platform: Platform,
        #[arg(long)]
        output: PathBuf,
    },
    /// Validate or export the community plugin registry.
    Catalog {
        #[command(subcommand)]
        action: CatalogAction,
    },
}

#[derive(Subcommand)]
enum CatalogAction {
    Check {
        registry: PathBuf,
        #[arg(long)]
        previous: Option<PathBuf>,
    },
    Export {
        registry: PathBuf,
        #[arg(long, value_enum)]
        platform: Platform,
        #[arg(long)]
        output_dir: PathBuf,
    },
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Command::New {
            destination,
            name,
            sdk_path,
        } => {
            new_project(&destination, &name, &sdk_path)?;
            println!("{}", destination.display());
        }
        Command::Check { plugin } => {
            println!("{}", serde_json::to_string_pretty(&check_plugin(&plugin)?)?)
        }
        Command::Pack {
            plugin,
            binary,
            platform,
            output,
        } => {
            println!(
                "{}",
                serde_json::to_string_pretty(&pack(&plugin, &binary, platform, &output)?)?
            );
        }
        Command::Catalog {
            action: CatalogAction::Check { registry, previous },
        } => {
            println!(
                "Checked {} community plugins",
                check_catalog(&registry, previous.as_deref())?
            );
        }
        Command::Catalog {
            action:
                CatalogAction::Export {
                    registry,
                    platform,
                    output_dir,
                },
        } => {
            println!(
                "{}",
                export_catalog(&registry, platform, &output_dir)?.display()
            );
        }
    }
    Ok(())
}
