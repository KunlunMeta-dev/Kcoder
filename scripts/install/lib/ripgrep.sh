#!/usr/bin/env bash

# ripgrep distribution: prefer an explicit or system rg, then download a binary
# matching official archive. The program retains its Rust fallback, so offline installation is not blocked.

KCODER_RIPGREP_VERSION="${KCODER_RIPGREP_VERSION:-15.1.0}"

kcoder_ripgrep_target() {
  local target="${1:-$(rustc -vV 2>/dev/null | sed -n 's/^host: //p')}"
  case "$target" in
    x86_64-unknown-linux-gnu|x86_64-unknown-linux-musl) printf '%s\n' x86_64-unknown-linux-musl ;;
    aarch64-unknown-linux-gnu|aarch64-unknown-linux-musl) printf '%s\n' aarch64-unknown-linux-gnu ;;
    x86_64-apple-darwin) printf '%s\n' x86_64-apple-darwin ;;
    aarch64-apple-darwin) printf '%s\n' aarch64-apple-darwin ;;
    x86_64-pc-windows-msvc|x86_64-pc-windows-gnu) printf '%s\n' x86_64-pc-windows-msvc ;;
    i686-pc-windows-msvc) printf '%s\n' i686-pc-windows-msvc ;;
    aarch64-pc-windows-msvc) printf '%s\n' aarch64-pc-windows-msvc ;;
    *) return 1 ;;
  esac
}

kcoder_ripgrep_target_extension() {
  case "$1" in
    *-windows-*) printf '%s\n' zip ;;
    *) printf '%s\n' tar.gz ;;
  esac
}

kcoder_ripgrep_existing() {
  if [[ -n "${KCODER_RIPGREP_BIN:-}" && -x "$KCODER_RIPGREP_BIN" ]]; then
    printf '%s\n' "$KCODER_RIPGREP_BIN"
    return 0
  fi
  if command -v rg >/dev/null 2>&1; then
    command -v rg
    return 0
  fi
  return 1
}

kcoder_ripgrep_hash() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum < "$1" | awk '{print $1}'
  else
    shasum -a 256 < "$1" | awk '{print $1}'
  fi
}

kcoder_ripgrep_pins() {
  local pins
  pins="$(dirname "${BASH_SOURCE[0]}")/ripgrep-pins.txt"
  awk -v name="$1" '$1 == name && NF == 3 { print $2, $3; hits++ } END { if (hits != 1) exit 1 }' "$pins"
}

kcoder_ripgrep_unpack() {
  local archive="$1" output="$2" filename="$3" pins expected binary
  pins="$(kcoder_ripgrep_pins "$filename")" || return 1
  read -r expected binary <<<"$pins"
  [[ "$(kcoder_ripgrep_hash "$archive")" == "$expected" ]] || {
    echo "Unverified ripgrep archive: $filename" >&2
    return 1
  }
  # Stream only the named executable, without restoring archive paths or modes.
  if [[ "$filename" == *.zip ]]; then
    unzip -p "$archive" "${filename%.zip}/rg.exe" > "$output" || return 1
  else
    tar -xzOf "$archive" "${filename%.tar.gz}/rg" > "$output" || return 1
  fi
  [[ "$(kcoder_ripgrep_hash "$output")" == "$binary" ]] || {
    echo "Unverified ripgrep executable: $filename" >&2
    return 1
  }
}

kcoder_ripgrep_download() (
  set -euo pipefail
  local target="$1" destination="$2" extension filename url temp archive
  extension="$(kcoder_ripgrep_target_extension "$target")"
  filename="ripgrep-${KCODER_RIPGREP_VERSION}-${target}.${extension}"
  kcoder_ripgrep_pins "$filename" >/dev/null || { echo "No pinned ripgrep release: $filename" >&2; return 1; }
  url="https://github.com/BurntSushi/ripgrep/releases/download/${KCODER_RIPGREP_VERSION}/${filename}"
  temp="$(mktemp -d "${TMPDIR:-/tmp}/kcoder-ripgrep.XXXXXX")" || return 1
  archive="$temp/$filename"
  trap 'rm -rf "$temp"' EXIT
  if command -v curl >/dev/null 2>&1; then
    curl --fail --location --proto '=https' --silent --show-error "$url" --output "$archive" || return 1
  elif command -v wget >/dev/null 2>&1; then
    wget --https-only --quiet --output-document="$archive" "$url" || return 1
  else
    echo "Cannot download ripgrep: curl or wget is required" >&2
    return 1
  fi
  kcoder_ripgrep_unpack "$archive" "$temp/verified-rg" "$filename" || return 1
  mkdir -p "$(dirname "$destination")" || return 1
  install -m 0755 "$temp/verified-rg" "$destination" || return 1
  printf '%s\n' "$destination"
)

# Local installers may use an operator's rg. Release staging never ships
# an unpinned executable from PATH or from a manually supplied file.
kcoder_stage_release_ripgrep() {
  local directory="$1" target="$2" rg_target filename pins digest name=rg source target_path
  rg_target="$(kcoder_ripgrep_target "$target")" || return 1
  filename="ripgrep-$KCODER_RIPGREP_VERSION-$rg_target.$(kcoder_ripgrep_target_extension "$rg_target")"
  pins="$(kcoder_ripgrep_pins "$filename")" || return 1
  digest="${pins##* }"
  [[ "$target" == *-windows-* ]] && name=rg.exe
  target_path="$directory/$name"
  if source="$(kcoder_ripgrep_existing)" && [[ "$(kcoder_ripgrep_hash "$source")" == "$digest" ]]; then
    mkdir -p "$directory" && install -m 0755 "$source" "$target_path" || return 1
  else
    [[ "${KCODER_SKIP_RIPGREP_DOWNLOAD:-0}" != 1 ]] || return 1
    kcoder_ripgrep_download "$rg_target" "$target_path" || return 1
  fi
  if [[ "$(kcoder_ripgrep_hash "$target_path")" != "$digest" ]]; then
    rm -f "$target_path"
    return 1
  fi
}

# Install rg into the target resource directory. Return 1 on failure and let the caller decide whether to continue with the Rust fallback.
kcoder_install_ripgrep() {
  local resource_dir="$1" target="${2:-$(kcoder_ripgrep_target)}" rg_target destination
  local rg_name=rg
  [[ "$target" == *-windows-* ]] && rg_name=rg.exe
  destination="$resource_dir/$rg_name"

  if [[ -x "$destination" ]]; then
    printf '%s\n' "$destination"
    return 0
  fi
  if rg_target="$(kcoder_ripgrep_target "$target")"; then
    if [[ -n "${KCODER_RIPGREP_BIN:-}" && -x "$KCODER_RIPGREP_BIN" ]]; then
      mkdir -p "$resource_dir"
      install -m 0755 "$KCODER_RIPGREP_BIN" "$destination"
      printf '%s\n' "$destination"
      return 0
    fi
    local host_target
    if host_target="$(kcoder_ripgrep_target 2>/dev/null)" && [[ "$rg_target" == "$host_target" ]]; then
      if existing="$(kcoder_ripgrep_existing 2>/dev/null)"; then
        mkdir -p "$resource_dir"
        install -m 0755 "$existing" "$destination"
        printf '%s\n' "$destination"
        return 0
      fi
    fi
    if [[ "${KCODER_SKIP_RIPGREP_DOWNLOAD:-0}" == 1 ]]; then
      return 1
    fi
    kcoder_ripgrep_download "$rg_target" "$destination"
    return
  fi
  echo "No ripgrep distribution mapping for Rust target: $target" >&2
  return 1
}
