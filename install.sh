#!/bin/sh
set -eu

REPO="pmndre/ping"
NODE_VERSION="${PING_NODE_VERSION:-v22.24.0}"
NODE_DIST_URL="${PING_NODE_DIST_URL:-https://nodejs.org/dist}"
PING_HOME="${PING_HOME:-$HOME/.ping}"
PING_BIN_DIR="${PING_BIN_DIR:-$HOME/.local/bin}"

say() {
  printf '%s\n' "$*"
}

err() {
  printf 'ping install error: %s\n' "$*" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || err "Required command '$1' is not installed."
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 1 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    err "Either curl or wget is required to download files."
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    err "No SHA-256 tool found (expected sha256sum, shasum, or openssl)."
  fi
}

lookup_sha256() {
  sums_file="$1"
  target="$2"
  awk -v target="$target" '
    /^[[:space:]]*#/ || NF < 2 { next }
    {
      name = $2
      sub(/^\*/, "", name)
      base = name
      sub(/^.*\//, "", base)
      if (name == target || base == target) {
        print tolower($1)
        exit
      }
    }
  ' "$sums_file"
}

verify_sha256() {
  file="$1"
  expected="$2"
  label="$3"
  [ -n "$expected" ] || err "Checksum for $label not found."
  actual="$(sha256_file "$file")"
  if [ "$actual" != "$expected" ]; then
    err "SHA-256 mismatch for $label (expected $expected, got $actual)."
  fi
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

detect_platform() {
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"

  case "$os_raw" in
    Darwin) OS="darwin" ;;
    Linux)  OS="linux" ;;
    *)      err "Unsupported operating system: $os_raw (use install.ps1 on Windows)." ;;
  esac

  case "$arch_raw" in
    x86_64|amd64)  ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *)             err "Unsupported CPU architecture: $arch_raw." ;;
  esac

  NODE_PLATFORM="${OS}-${ARCH}"
  if [ "$OS" = "linux" ] && [ "$ARCH" = "x64" ]; then
    if ldd --version 2>&1 | grep -qi musl; then
      NODE_PLATFORM="linux-x64-musl"
    fi
  fi
}

install_node() {
  node_dir="$PING_HOME/runtime/node"
  node_bin="$node_dir/node"
  version_file="$node_dir/.version"

  if [ -x "$node_bin" ] && [ -f "$version_file" ] && [ "$(cat "$version_file")" = "$NODE_VERSION" ]; then
    say "Using bundled Node $NODE_VERSION"
    return
  fi

  node_base="node-${NODE_VERSION}-${NODE_PLATFORM}"
  node_archive="${node_base}.tar.gz"
  node_url="${NODE_DIST_URL}/${NODE_VERSION}/${node_archive}"
  sums_url="${NODE_DIST_URL}/${NODE_VERSION}/SHASUMS256.txt"

  say "Downloading Node ${NODE_VERSION} (${NODE_PLATFORM})..."
  download "$sums_url" "$TMP_DIR/node-SHASUMS256.txt"
  expected_sum="$(lookup_sha256 "$TMP_DIR/node-SHASUMS256.txt" "$node_archive")"
  download "$node_url" "$TMP_DIR/$node_archive"
  verify_sha256 "$TMP_DIR/$node_archive" "$expected_sum" "$node_archive"

  mkdir -p "$TMP_DIR/node-extract" "$node_dir"
  if ! tar -xzf "$TMP_DIR/$node_archive" -C "$TMP_DIR/node-extract" "$node_base/bin/node" 2>/dev/null; then
    tar -xzf "$TMP_DIR/$node_archive" -C "$TMP_DIR/node-extract"
  fi

  extracted_node="$TMP_DIR/node-extract/$node_base/bin/node"
  [ -f "$extracted_node" ] || err "Downloaded Node archive did not contain $node_base/bin/node."

  cp "$extracted_node" "$node_bin.tmp.$$"
  chmod 755 "$node_bin.tmp.$$"
  mv -f "$node_bin.tmp.$$" "$node_bin"
  printf '%s\n' "$NODE_VERSION" > "$version_file"
}

install_app() {
  if [ -n "${PING_RELEASE_URL:-}" ]; then
    release_base="${PING_RELEASE_URL%/}"
  elif [ -n "${PING_VERSION:-}" ]; then
    case "$PING_VERSION" in
      v*) tag="$PING_VERSION" ;;
      *)  tag="v$PING_VERSION" ;;
    esac
    release_base="https://github.com/${REPO}/releases/download/${tag}"
  else
    release_base="https://github.com/${REPO}/releases/latest/download"
  fi

  archive_name="ping-dist.tar.gz"
  sums_url="${release_base}/SHA256SUMS"
  archive_url="${release_base}/${archive_name}"

  say "Downloading ping..."
  download "$sums_url" "$TMP_DIR/SHA256SUMS"
  expected_sum="$(lookup_sha256 "$TMP_DIR/SHA256SUMS" "$archive_name")"
  download "$archive_url" "$TMP_DIR/$archive_name"
  verify_sha256 "$TMP_DIR/$archive_name" "$expected_sum" "$archive_name"

  mkdir -p "$PING_HOME"
  stage_dir="$PING_HOME/.app.new.$$"
  backup_dir="$PING_HOME/.app.old.$$"
  app_dir="$PING_HOME/app"

  rm -rf "$stage_dir" "$backup_dir"
  mkdir -p "$stage_dir"
  tar -xzf "$TMP_DIR/$archive_name" -C "$stage_dir"
  [ -f "$stage_dir/dist/cli.js" ] || err "Downloaded ping bundle is missing dist/cli.js."
  chmod 755 "$stage_dir/dist/cli.js"

  if [ -d "$app_dir" ]; then
    mv "$app_dir" "$backup_dir"
  fi
  if ! mv "$stage_dir" "$app_dir"; then
    if [ -d "$backup_dir" ] && [ ! -d "$app_dir" ]; then
      mv "$backup_dir" "$app_dir" || true
    fi
    err "Failed to install ping into $app_dir."
  fi
  rm -rf "$backup_dir"
}

install_shim() {
  mkdir -p "$PING_BIN_DIR"
  shim_path="$PING_BIN_DIR/pingd"
  node_q="$(sh_quote "$PING_HOME/runtime/node/node")"
  cli_q="$(sh_quote "$PING_HOME/app/dist/cli.js")"

  cat > "$shim_path.tmp.$$" <<EOF
#!/bin/sh
exec $node_q $cli_q "\$@"
EOF
  chmod 755 "$shim_path.tmp.$$"
  mv -f "$shim_path.tmp.$$" "$shim_path"
}

ensure_path() {
  case ":$PATH:" in
    *":$PING_BIN_DIR:"*)
      PATH_UPDATED=""
      return
      ;;
  esac

  if [ "${PING_NO_MODIFY_PATH:-0}" = "1" ]; then
    PATH_UPDATED="skipped"
    return
  fi

  shell_name="$(basename "${SHELL:-sh}")"
  case "$shell_name" in
    zsh)
      rc_file="${ZDOTDIR:-$HOME}/.zshrc"
      line="export PATH=\"$PING_BIN_DIR:\$PATH\""
      ;;
    bash)
      if [ "$OS" = "darwin" ]; then
        rc_file="$HOME/.bash_profile"
      else
        rc_file="$HOME/.bashrc"
      fi
      line="export PATH=\"$PING_BIN_DIR:\$PATH\""
      ;;
    fish)
      rc_file="${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
      line="fish_add_path \"$PING_BIN_DIR\""
      ;;
    *)
      rc_file="$HOME/.profile"
      line="export PATH=\"$PING_BIN_DIR:\$PATH\""
      ;;
  esac

  mkdir -p "$(dirname "$rc_file")"
  if [ -f "$rc_file" ] && grep -Fq "$PING_BIN_DIR" "$rc_file"; then
    PATH_UPDATED="$rc_file"
    return
  fi

  printf '\n# Added by ping installer\n%s\n' "$line" >> "$rc_file"
  PATH_UPDATED="$rc_file"
}

main() {
  need_cmd tar
  need_cmd uname
  detect_platform

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ping-install.XXXXXX")"
  trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

  install_node
  install_app
  install_shim

  installed_version="$("$PING_BIN_DIR/pingd" --version 2>/dev/null || true)"
  [ -n "$installed_version" ] || err "Installed pingd failed verification."

  ensure_path

  say ""
  say "Installed ping v${installed_version} -> $PING_BIN_DIR/pingd"
  if [ -n "$PATH_UPDATED" ]; then
    if [ "$PATH_UPDATED" = "skipped" ]; then
      say "Add $PING_BIN_DIR to your PATH to run pingd."
    else
      say "Added $PING_BIN_DIR to $PATH_UPDATED"
      say "Restart your shell or run:"
      say "  export PATH=\"$PING_BIN_DIR:\$PATH\""
    fi
  fi
  say ""
  say "Next steps:"
  say "  pingd setup      # pick models to download"
  say "  pingd            # start the local scheduler"
}

main "$@"
