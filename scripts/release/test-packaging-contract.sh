#!/usr/bin/env bash

set -euo pipefail

repo_dir="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
windows_installer="$repo_dir/scripts/install/installers/kcoder-windows-installer.nsi"
windows_marketplace_paths="$repo_dir/scripts/install/lib/windows-marketplace-paths.ps1"
windows_marketplace_repair="$repo_dir/scripts/install/installers/repair-windows-marketplaces.ps1"
retired_stem_a=kunlun
retired_stem_b=code
retired_stem="${retired_stem_a}${retired_stem_b}"

bash -n "$repo_dir/scripts/release/package_release.sh"
bash -n "$repo_dir/scripts/release/package_windows_release.sh"
rg -q 'Set-StrictMode -Version Latest' "$repo_dir/scripts/release/package_release.ps1"
test -f "$windows_installer"
test -f "$windows_marketplace_paths"
test -f "$windows_marketplace_repair"
[[ "$(od -An -tx1 -N3 "$windows_installer" | tr -d ' \n')" == "efbbbf" ]]
rg -q 'Remove-NonPortableWindowsMarketplaces' "$windows_marketplace_paths"
rg -q '\^/' "$windows_marketplace_paths"
rg -q 'root' "$windows_marketplace_paths"
rg -q 'bak-' "$windows_marketplace_repair"
rg -q 'File\]::Replace' "$windows_marketplace_repair"
rg -q 'config validate' "$windows_marketplace_repair"
rg -q 'marketplace list' "$windows_marketplace_repair"
rg -q 'Get-NonPortableWindowsMarketplaceNames' "$windows_marketplace_repair"
rg -q 'File /oname=kcoder.exe' "$windows_installer"
rg -q 'File /oname=kcoder-process-supervisor.exe' "$windows_installer"
rg -q 'MUI_PAGE_DIRECTORY' "$windows_installer"
rg -q 'InstallDir "\$LOCALAPPDATA\\Programs\\KCoder"' "$windows_installer"
rg -q 'InstallDirRegKey HKCU "Software\\KCoder" "InstallDir"' "$windows_installer"
rg -q 'WriteRegStr HKCU "Software\\KCoder"' "$windows_installer"
rg -q 'CreateShortCut "\$SMPROGRAMS\\KCoder\\KCoder.lnk"' "$windows_installer"
rg -Fq 'OutFile "${OUT_FILE}"' "$windows_installer"
rg -q 'PATH is too long for safe legacy cleanup' "$windows_installer"
rg -q 'PATH is too long for a safe automatic update' "$windows_installer"
rg -Fq '${If} $4 > 1021' "$windows_installer"
rg -Fq 'IntOp $6 $4 + $5' "$windows_installer"
rg -Fq '${If} $6 > 1023' "$windows_installer"
rg -Fq '$LOCALAPPDATA\Programs\${RETIRED_NAME_COMPACT}' "$windows_installer"
rg -Fq '$SMPROGRAMS\${RETIRED_NAME_SPACED}\${RETIRED_NAME_SPACED}.lnk' "$windows_installer"
! rg -q "File /oname=${retired_stem}.exe" "$windows_installer"
rg -q 'x86_64-pc-windows-gnu' "$repo_dir/scripts/release/package_windows_release.sh"
rg -q 'kcoder_process_supervisor' "$repo_dir/scripts/release/package_windows_release.sh"
rg -q 'install-kcoder.ps1' "$repo_dir/scripts/release/package_windows_release.sh"
rg -q 'install-kcoder.ps1' "$repo_dir/scripts/release/package_release.ps1"
! rg -q "${retired_stem}\.exe" "$repo_dir/scripts/release/package_release.ps1"
! rg -q "${retired_stem}\.exe" "$repo_dir/scripts/release/package_windows_release.sh"
! rg -q "stage/${retired_stem}" "$repo_dir/scripts/release/package_release.sh"
! rg -q "name = \"${retired_stem}\"" "$repo_dir/crates/kcoder_cli/Cargo.toml"
[[ ! -e "$repo_dir/crates/kcoder_cli/src/bin${retired_stem}.rs" ]]
! rg -q "name = \"${retired_stem_a}\"" "$repo_dir/crates/kcoder_cli/Cargo.toml"
[[ ! -e "$repo_dir/crates/kcoder_cli/src/bin/${retired_stem_a}.rs" ]]
rg -q 'ProgramFiles' "$repo_dir/scripts/release/install-kcoder.ps1"
rg -q "SetEnvironmentVariable\('Path',.*'User'" "$repo_dir/scripts/release/install-kcoder.ps1"
rg -q 'Get-ChildItem -LiteralPath \$Source -Force' "$repo_dir/scripts/release/install-kcoder.ps1"
rg -q 'Copy-Item -LiteralPath \$item\.FullName.*-Recurse -Force' "$repo_dir/scripts/release/install-kcoder.ps1"
rg -q '\[switch\]\$NoPause' "$repo_dir/scripts/release/install-kcoder.ps1"
rg -q 'Read-Host.*Installation failed' "$repo_dir/scripts/release/install-kcoder.ps1"
if rg -n '\|[[:space:]]*$' "$repo_dir/scripts/release/install-kcoder.ps1"; then
  echo "Windows PowerShell installer must not use a multiline pipeline." >&2
  exit 1
fi
# PowerShell 5 parses this file correctly through its UTF-8 BOM.
node -e 'const fs=require("node:fs");const b=fs.readFileSync(process.argv[1]);if(!b.subarray(0,3).equals(Buffer.from([239,187,191])))throw new Error("PowerShell installer requires UTF-8 BOM")' "$repo_dir/scripts/release/install-kcoder.ps1"

node "$repo_dir/scripts/release/client-version.mjs" --check >/dev/null
node - "$repo_dir" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const repo = process.argv[2];
const cargo = fs.readFileSync(path.join(repo, "crates/kcoder_cli/Cargo.toml"), "utf8");
const workspace = fs.readFileSync(path.join(repo, "Cargo.toml"), "utf8");
const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1] || (/^version.workspace\s*=\s*true/m.test(cargo) ? workspace.match(/\[workspace.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m)?.[1] : undefined);
if (!cargoVersion) throw new Error("CLI package version is missing");
if (!/^version.workspace\s*=\s*true/m.test(cargo)) throw new Error("CLI native version must stay inherited; stamp product metadata after linking");

const studioPath = path.join(repo, "apps/kcoder-studio/package.json");
const mobilePath = path.join(repo, "apps/kcoder-studio/mobile/package.json");
const studio = JSON.parse(fs.readFileSync(studioPath, "utf8"));
const mobile = JSON.parse(fs.readFileSync(mobilePath, "utf8"));

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(cargoVersion)) throw new Error("Invalid CLI version");
for (const script of ["desktop:pack:linux", "desktop:pack:win", "pack:web", "mobile:pack:web"]) {
  if (typeof studio.scripts?.[script] !== "string") throw new Error(`Missing Studio script: ${script}`);
}
if (typeof mobile.scripts?.["pack:web"] !== "string") throw new Error("Missing Mobile pack:web script");
if (!studio.scripts["pack:web"].includes("mkdirSync")) throw new Error("Studio pack:web does not create its destination");
if (!mobile.scripts["pack:web"].includes("mkdirSync")) throw new Error("Mobile pack:web does not create its destination");
if (!studio.scripts["pack:web"].includes("../../target/packages/kcoder-studio-gateway")) {
  throw new Error("Studio pack:web writes outside the release package root");
}
if (!studio.scripts["pack:web"].includes("stage-studio-gateway-npm.mjs")) {
  throw new Error("Studio pack:web does not stage package-local Gateway resources");
}
if (!mobile.scripts["pack:web"].includes("../../../target/packages/kcoder-studio-mobile")) {
  throw new Error("Mobile pack:web writes outside the release package root");
}
if (!studio.private || !mobile.private) throw new Error("Release npm tarballs must remain explicit private packages");
if (!studio.files?.includes("renderer/dist")) throw new Error("Studio npm package omits renderer dist");
if (!studio.files?.includes("mobile/dist")) throw new Error("Studio npm package omits Mobile Web dist");
if (!studio.files?.includes("bin") || !studio.files?.includes("gateway-resources")) {
  throw new Error("Studio npm package omits its native Gateway runtime resources");
}
if (!mobile.files?.includes("dist")) throw new Error("Mobile npm package omits Expo dist");
const rendererNpmIgnore = fs.readFileSync(path.join(repo, "apps/kcoder-studio/renderer/.npmignore"), "utf8");
if (!rendererNpmIgnore.includes("!dist/") || !rendererNpmIgnore.includes("!dist/**")) {
  throw new Error("Renderer npm ignore rules omit dist from the parent tarball");
}
const mobileNpmIgnore = fs.readFileSync(path.join(repo, "apps/kcoder-studio/mobile/.npmignore"), "utf8");
if (!mobileNpmIgnore.includes("!dist/") || !mobileNpmIgnore.includes("!dist/**")) {
  throw new Error("Mobile npm ignore rules omit dist from the parent Gateway tarball");
}

const electronConfig = JSON.stringify(studio.build ?? {});
if (!electronConfig.includes("target/release/kcoder")) {
  throw new Error("Electron package does not embed the release CLI sidecar");
}
console.log(`release packaging contract: ok (CLI ${cargoVersion}, Studio ${studio.version}, Mobile ${mobile.version})`);
NODE

node --test "$repo_dir/scripts/release/client-version.test.mjs" "$repo_dir/scripts/release/artifact-manifest.test.mjs" "$repo_dir/scripts/release/build-identity.test.mjs" "$repo_dir/scripts/release/delivery-journal.test.mjs" "$repo_dir/scripts/release/mobile-ios.test.mjs" "$repo_dir/apps/kcoder-studio/e2e/harness/release-plan.test.mjs"
