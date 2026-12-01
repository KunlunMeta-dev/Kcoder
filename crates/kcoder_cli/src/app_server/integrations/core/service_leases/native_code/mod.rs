//! Native saved-code background service. Channel Host deployment remains separate.
mod approval;
pub(super) use kcoder_host_transport::native_code_diagnostics as diagnostics;
pub(crate) mod entry;
#[cfg(target_os = "linux")]
mod launch;
pub(crate) mod manager;
#[cfg(target_os = "linux")]
mod owner;
pub(crate) mod rpc;
#[cfg(target_os = "linux")]
mod runtime;
mod source;
#[cfg(target_os = "linux")]
mod worker;
pub(crate) use approval::NativeCodeServiceApproval;
#[cfg(target_os = "linux")]
pub(crate) use owner::NativeCodeServiceOwner;
#[cfg(target_os = "linux")]
use source::NativeSavedCodeSource;

use super::{NativeIntegrationContext, NativeServiceLeases, now};
use anyhow::Result;
use kcoder_types::integrations::core::*;
