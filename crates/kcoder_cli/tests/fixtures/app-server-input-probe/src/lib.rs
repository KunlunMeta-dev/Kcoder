//! Runs the actual JSONL/parser ownership regressions without linking the full CLI.
#![cfg(test)]

// Unused production entry points are exercised by the full app-server host suites.
#[path = "../../../../src/app_server/protocol_io.rs"]
#[allow(dead_code)]
mod protocol_io;
#[path = "../../../../src/app_server/connection_input.rs"]
#[allow(dead_code)]
mod connection_input;
