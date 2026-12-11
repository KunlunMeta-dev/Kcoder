//! Per-inner-Provider Native reservation and cumulative usage accounting.
mod api;
mod auxiliary;
mod binding;
mod budget_input;
mod provider;
mod retry_observation;
mod workflow_root;
pub use api::*;
pub use auxiliary::NativeAuxiliaryModelRequest;
pub(crate) use auxiliary::NativeAuxiliaryWork;
pub(crate) use binding::ModelRequestBinding;
pub use budget_input::{effective_output_limit, reservation_input};
pub use provider::admission_identity;
pub(crate) use retry_observation::stream_with_retry_observation;
pub use workflow_root::NativeWorkflowRootRequest;

pub(crate) use provider::inherited_observer;
pub(crate) use provider::{local_error, observe_reserved_group_stream};
#[cfg(test)]
mod tests;

mod additive;
mod transition;
pub use transition::NativeModelTransitionRequest;

#[cfg(test)]
mod transition_tests;
