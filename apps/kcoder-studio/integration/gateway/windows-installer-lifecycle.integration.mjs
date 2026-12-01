import { runIntegration } from '../../e2e/harness/run-context.mjs';
import { verifyWindowsInstallerMechanism } from '../../e2e/harness/windows-installer-lifecycle.mjs';

const env = process.env;
const groupChatSetupPins = env.KCODER_E2E_WINDOWS_INSTALLER_GROUP === '1' ? {
  entryOnly: env.KCODER_E2E_WINDOWS_INSTALLER_GROUP_ENTRY_ONLY === '1',
  nativeSha256: env.KCODER_E2E_WINDOWS_INSTALLER_GROUP_NATIVE_SHA256,
  hostSha256: env.KCODER_E2E_WINDOWS_INSTALLER_GROUP_HOST_SHA256,
  manifestSha256: env.KCODER_E2E_WINDOWS_INSTALLER_GROUP_MANIFEST_SHA256,
} : undefined;
const options = {
  groupChatSetupPins,
  interactiveSession: env.KCODER_E2E_WINDOWS_INTERACTIVE_SESSION?Number(env.KCODER_E2E_WINDOWS_INTERACTIVE_SESSION):undefined,
  profileQualificationOnly: env.KCODER_E2E_WINDOWS_OS_PROFILE_QUALIFICATION === '1',
  nativeBundledParentRoute: env.KCODER_E2E_WINDOWS_INSTALLER_BUNDLED_ROUTE === '1',
  nativeWebFreshOnly: env.KCODER_E2E_WINDOWS_INSTALLER_NATIVE_WEB_FRESH_ONLY === '1',
  chunkedTransfer: env.KCODER_E2E_WINDOWS_CHUNKED_TRANSFER === '1',
  nativeWebSearch: env.KCODER_E2E_WINDOWS_INSTALLER_NATIVE_WEB === '1',
  nativeConsent: env.KCODER_E2E_WINDOWS_NATIVE_LIBTEST,
  externalConsent: env.KCODER_E2E_WEB_EXTERNAL_NETWORK,
  startupWindowExpected: env.KCODER_E2E_WINDOWS_INSTALLER_STARTUP === '1',
  officeFreshInstallOnly: env.KCODER_E2E_WINDOWS_INSTALLER_OFFICE_FRESH === '1',
  officeUpgradeOnly: env.KCODER_E2E_WINDOWS_INSTALLER_OFFICE_UPGRADE_ONLY === '1',
  officeNative: env.KCODER_E2E_WINDOWS_INSTALLER_OFFICE === '1',
  probeWithProductFix: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE_FIX === '1',
  probeTerminalHolder: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE_TERMINAL === '1',
  minimalUninstallProbe: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE === '1',
  probeVolume: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE_VOLUME,
  probeCli: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE_CLI,
  probeSupervisor: env.KCODER_E2E_WINDOWS_UNINSTALL_PROBE_SUPERVISOR,
  target: env.KCODER_E2E_WINDOWS_SSH_TARGET,
  installation: env.KCODER_E2E_WINDOWS_STUDIO_DIRECTORY,
  installer: env.KCODER_E2E_WINDOWS_OLD_INSTALLER,
  newInstaller: env.KCODER_E2E_WINDOWS_NEW_INSTALLER,
  mechanismOnlyUpgrade: env.KCODER_E2E_WINDOWS_INSTALLER_MECHANISM_UPGRADE === '1',
  smokeOnly: env.KCODER_E2E_WINDOWS_INSTALLER_SMOKE === '1',
  exerciseUI: env.KCODER_E2E_WINDOWS_INSTALLER_UI === '1',
  directoryTrust: env.KCODER_E2E_WINDOWS_INSTALLER_DIRECTORY_TRUST === '1',
  node: env.KCODER_E2E_WINDOWS_NODE,
  expectedCommit: env.KCODER_E2E_WINDOWS_EXPECTED_COMMIT,
  expectedCliSha256: env.KCODER_E2E_WINDOWS_EXPECTED_CLI_SHA256,
};

const testId = options.profileQualificationOnly ? 'windows-owned-os-profile-qualification'
  : groupChatSetupPins?.entryOnly ? 'windows-real-nsis-installed-group-entry-only'
  : groupChatSetupPins ? 'windows-real-nsis-installed-group-setup'
  : options.nativeWebSearch?(options.nativeWebFreshOnly?'windows-real-nsis-native-default-web-fresh':'windows-real-nsis-native-default-web'):options.officeFreshInstallOnly?'windows-real-nsis-isolated-user-office-fresh':options.officeUpgradeOnly?'windows-real-nsis-isolated-user-office-upgrade':'windows-real-nsis-isolated-user-mechanism';

const modelPolicy = options.profileQualificationOnly ? 'Normal-logon ordinary OS profile, Known Folders and original supervisor EOF qualification only; no installation, personal baseline or model'
  : groupChatSetupPins?.entryOnly ? 'Actual fresh NSIS install and restart under an ordinary SID; pinned installed Native, Electron and manifest; group entry/list RPC and uninstall retention only; zero model calls; excludes ordinary-chat reply/history and full meeting acceptance.'
  : groupChatSetupPins ? 'Actual fresh NSIS installation and restart under one ordinary SID; pinned installed host, Native and manifest; group capability negotiation and successful list RPC; three bounded ordinary-chat protocol fixtures, no meeting or live-model quality claim.'
  : options.nativeWebSearch&&options.nativeBundledParentRoute?'One ordinary SID, one fresh NSIS install; default native ASK Search/Fetch followed by one distinct owned profile pinned to SearxNG under actual automatic-proxy flags; successful native EOF and owned worker cleanup; no model quality, upgrade or unobserved route-counter claim.':options.nativeWebSearch?(options.nativeWebFreshOnly?'Actual single NSIS fresh install under one temporary ordinary SID; normal ASK approvals for exact native WebSearch and HTTPS WebFetch; bounded localhost provider; no model quality or upgrade claim.':'Actual old/new NSIS install under one temporary ordinary SID; three bounded local model protocol responses invoke native WebSearch and HTTPS WebFetch with no search/MCP settings; separate native and external gates; no paid model or personal proxy/config changes.'):options.officeFreshInstallOnly?'Actual single frozen-stage NSIS installation and ordinary-account Electron Office. No upgrade/history claim; bounded synthetic protocol only.':options.officeUpgradeOnly?'Actual same ordinary-account old/new NSIS upgrade and new installed Electron Office generation/completed save; excludes old UI startup/history restoration; controlled bounded protocol, no model quality claim.':options.officeNative?'Actual full NSIS upgrade and installed Electron ordinary-account Office protocol: three bounded controlled Provider requests, native DOCX generation and native completed claim; no external model/platform or quality claim.':'no model: actual NSIS install/uninstall under a temporary unprivileged Windows account, personal installation unchanged';

await runIntegration(import.meta.url, {
  variantId: options.interactiveSession ? 'interactive-profile' : 'default',
  testId,
  tier: 'manual-live',
  modelPolicy: modelPolicy,
  cleanupTimeoutMs: 120000,
}, context => verifyWindowsInstallerMechanism(context, options));
