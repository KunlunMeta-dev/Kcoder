import assert from 'node:assert/strict';
import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { runWindowsNativeLibtest, validateNativeLibtestOptions } from '../../e2e/harness/windows-native-libtest.mjs';

const cases = {
  partial: 'private_files::windows_stream_publication::tests::process_exit_removes_partial_stream_and_complete_publication_is_no_replace',
  prepared: 'storage::tree_copy::tests::same_operation_recovers_when_killed_after_file_prepared_before_publication',
  published: 'storage::tree_copy::tests::same_id_recovers_publication_before_its_completion_receipt_without_recopying',
  stream: 'private_files::windows_stream_publication::tests::killed_owner_preserves_the_actual_prepared_identity_at_each_publication_boundary',
  cross: 'storage::tree_copy::tests::same_operation_recovers_after_windows_cross_volume_stream_kill',
};
const env = process.env;
const variant = env.KCODER_E2E_WINDOWS_STORAGE_CASE;
assert.ok(Object.hasOwn(cases, variant), 'Choose one storage publication boundary');
const exactTest = cases[variant];
const options = {
  consent: env.KCODER_E2E_WINDOWS_NATIVE_LIBTEST,
  target: env.KCODER_E2E_WINDOWS_SSH_TARGET,
  parent: env.KCODER_E2E_WINDOWS_PROBE_PARENT,
  node: env.KCODER_E2E_WINDOWS_NODE,
  testBinary: env.KCODER_E2E_WINDOWS_NATIVE_TEST_BIN,
  testSha256: env.KCODER_E2E_WINDOWS_NATIVE_TEST_SHA256,
  sourceTreeSha256: env.KCODER_E2E_WINDOWS_NATIVE_SOURCE_SHA256,
  supervisor: env.KCODER_E2E_WINDOWS_NATIVE_SUPERVISOR_BIN,
  supervisorSha256: env.KCODER_E2E_WINDOWS_NATIVE_SUPERVISOR_SHA256,
  exactTest, expectedTests: [exactTest],
  ...(variant === 'cross' ? { runIgnored: true } : {}),
};
validateNativeLibtestOptions(options);
await runIntegration(import.meta.url, {
  testId: 'windows-storage-publication-' + variant,
  variantId: variant,
  tier: 'manual-live',
  modelPolicy: 'One pinned Windows Rust test on an owned temporary file tree. No personal data, application installation, GUI or model.',
}, context => runWindowsNativeLibtest(context, options));
