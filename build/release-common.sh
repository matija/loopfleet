#!/usr/bin/env bash
# Shared validation + setup for build/release.sh.
# Sourced by it; exports ROOT, TARGET_TRIPLE, BUNDLE_DIR, APPLE_*,
# TAURI_SIGNING_PRIVATE_KEY, RELEASE_VERSION, RELEASE_TAG, GH_REPO, defines
# require_macos_target(), notarize_dmg(), and the logging helpers below.
#
# If RELEASE_PREFLIGHT_ONLY=1 (set by --preflight in the release scripts),
# this file exits 0 right after validation instead of continuing on to a build.
#
# Order is deliberate: the environment (tools, Apple credentials, updater key)
# is checked first because it is instant and a release can't be published
# without it; the git-state and test gates, which cost seconds to minutes,
# only run once the credentials are known to be there.

for _release_arg in "$@"; do
  [[ "$_release_arg" == "--preflight" ]] && RELEASE_PREFLIGHT_ONLY=1
done
unset _release_arg

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_TRIPLE="${TARGET_TRIPLE:-aarch64-apple-darwin}"
BUNDLE_DIR="$ROOT/target/$TARGET_TRIPLE/release/bundle"

# --- pretty output -------------------------------------------------------
# Colors only when attached to a terminal and NO_COLOR is unset.
if [[ ( -t 1 || -t 2 ) && -z "${NO_COLOR:-}" ]]; then
  _c_reset=$'\033[0m'; _c_bold=$'\033[1m'; _c_dim=$'\033[2m'
  _c_blue=$'\033[34m'; _c_green=$'\033[32m'
  _c_yellow=$'\033[33m'; _c_red=$'\033[31m'; _c_cyan=$'\033[36m'
else
  _c_reset=''; _c_bold=''; _c_dim=''
  _c_blue=''; _c_green=''; _c_yellow=''; _c_red=''; _c_cyan=''
fi

step() { printf '%s\n' "${_c_bold}${_c_blue}==>${_c_reset} ${_c_bold}$*${_c_reset}"; }
info() { printf '%s\n' "    ${_c_dim}$*${_c_reset}"; }
ok()   { printf '%s\n' "${_c_green}✓${_c_reset}  $*"; }
warn() { printf '%s\n' "${_c_yellow}⚠  warning:${_c_reset} $*" >&2; }
err()  { printf '%s\n' "${_c_red}✗  error:${_c_reset} $*" >&2; }

# A boxed banner summarizing the run, e.g. banner "Release (aarch64)".
banner() {
  printf '\n%s%s%s\n' "${_c_bold}${_c_cyan}" "──────────────────────────────────────────" "${_c_reset}"
  printf '%s %s%s\n'  "${_c_bold}${_c_cyan}" "$*" "${_c_reset}"
  printf '%s%s%s\n\n' "${_c_bold}${_c_cyan}" "──────────────────────────────────────────" "${_c_reset}"
}

require_env() {
  local var
  for var in "$@"; do
    [[ -n "${!var:-}" ]] || { err "$var not set"; exit 1; }
  done
}

expand_tilde() {
  case "$1" in
    "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;;
    *)     printf '%s' "$1" ;;
  esac
}

# Release builds only run on macOS (codesigning/notarization require it), and
# the requested Rust target must be installed. Apple Silicon hosts can build
# x86_64-apple-darwin too, via the Rust cross-compilation target.
require_macos_target() {
  local target="$1"
  [[ "$(uname -s)" == "Darwin" ]] || { err "release builds must run on macOS"; exit 1; }
  rustup target list --installed | grep -Fqx "$target" || {
    err "Rust target not installed: $target"
    info "Run 'rustup target add $target' first."
    exit 1
  }
}

# Reads the version fresh from package.json (called both before and after a
# version bump, so it must not rely on a cached value).
release_version() {
  node -e 'process.stdout.write(require(process.argv[1]).version)' "$ROOT/package.json"
}

# Refuse to release from a dirty tree or an unpushed HEAD. GitHub rejects
# `gh release create --target <sha>` (HTTP 422) if the SHA isn't on the remote,
# and a dirty tree means the built artifacts don't correspond to any commit.
require_clean_pushed_tree() {
  if ! git diff --quiet --ignore-submodules HEAD; then
    err "working tree has uncommitted changes. Commit your version bump first."
    git status --short >&2
    exit 1
  fi
  if ! git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    err "current branch has no upstream. Run 'git push -u origin <branch>' first."
    exit 1
  fi
  git fetch --quiet
  if ! git merge-base --is-ancestor HEAD '@{u}'; then
    err "HEAD is not on the remote. Run 'git push' first."
    exit 1
  fi
}

# --- credentials and tools, checked first ------------------------------------
# Everything a release needs from the environment is validated before anything
# slow or stateful runs: a release without the signing identity, the notary
# credentials, or the updater key is not a release we ever want to make, and
# finding that out should cost a second, not a full `cargo test --workspace`.
# None of these checks read the git state or the build, so they are free to go
# first.

command -v gh >/dev/null 2>&1 || { err "gh (GitHub CLI) is required to publish releases"; exit 1; }
gh auth status >/dev/null 2>&1 || { err "gh is not authenticated. Run 'gh auth login' first."; exit 1; }

require_env APPLE_SIGNING_IDENTITY APPLE_API_KEY_PATH APPLE_API_ISSUER
APPLE_API_KEY="${APPLE_API_KEY:-${APPLE_API_KEY_ID:-}}"
require_env APPLE_API_KEY

APPLE_API_KEY_PATH=$(expand_tilde "$APPLE_API_KEY_PATH")
[[ -f "$APPLE_API_KEY_PATH" ]] || {
  err "APPLE_API_KEY_PATH file not found: $APPLE_API_KEY_PATH"; exit 1
}

if ! security find-identity -v -p codesigning | grep -Fq "$APPLE_SIGNING_IDENTITY"; then
  err "signing identity not in keychain: $APPLE_SIGNING_IDENTITY"
  info "Run 'security find-identity -v -p codesigning' to list installed identities."
  exit 1
fi

# Normalize the Tauri updater signing key to TAURI_SIGNING_PRIVATE_KEY (base64).
# Accepts TAURI_SIGNING_PRIVATE_KEY_PATH (file) or TAURI_SIGNING_PRIVATE_KEY (inline);
# either may hold a plaintext minisign secret ("untrusted comment: ...") or its base64.
TAURI_SIGNING_PRIVATE_KEY="${TAURI_SIGNING_PRIVATE_KEY:-}"
TAURI_SIGNING_PRIVATE_KEY_PATH=$(expand_tilde "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}")
if [[ -n "$TAURI_SIGNING_PRIVATE_KEY_PATH" ]]; then
  [[ -f "$TAURI_SIGNING_PRIVATE_KEY_PATH" ]] || {
    err "TAURI_SIGNING_PRIVATE_KEY_PATH file not found: $TAURI_SIGNING_PRIVATE_KEY_PATH"; exit 1
  }
  TAURI_SIGNING_PRIVATE_KEY=$(<"$TAURI_SIGNING_PRIVATE_KEY_PATH")
elif [[ -z "$TAURI_SIGNING_PRIVATE_KEY" ]]; then
  err "set TAURI_SIGNING_PRIVATE_KEY_PATH or TAURI_SIGNING_PRIVATE_KEY."
  info "Generate one with: npm run tauri signer generate -- --ci -w ~/.tauri/loopfleet.key"
  exit 1
fi
unset TAURI_SIGNING_PRIVATE_KEY_PATH

if [[ "$TAURI_SIGNING_PRIVATE_KEY" == "untrusted comment:"* \
   || "$TAURI_SIGNING_PRIVATE_KEY" == "trusted comment:"* ]]; then
  TAURI_SIGNING_PRIVATE_KEY=$(printf '%s' "$TAURI_SIGNING_PRIVATE_KEY" | base64 | tr -d '\n')
elif printf '%s' "$TAURI_SIGNING_PRIVATE_KEY" | tr -d '\n\r' | base64 -d 2>/dev/null \
     | head -n 1 | grep -Eq '^(untrusted|trusted) comment:'; then
  TAURI_SIGNING_PRIVATE_KEY=$(printf '%s' "$TAURI_SIGNING_PRIVATE_KEY" | tr -d '\n\r')
else
  err "Tauri signing key isn't a recognizable minisign secret (plaintext or base64)."
  exit 1
fi

export APPLE_SIGNING_IDENTITY APPLE_API_KEY APPLE_API_KEY_PATH APPLE_API_ISSUER
export TAURI_SIGNING_PRIVATE_KEY
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""

require_clean_pushed_tree

# Every file build/bump.sh rewrites. The version bump is committed as exactly
# this set, so a stray edit elsewhere can never ride along in a release commit.
BUMP_FILES=(
  Cargo.toml
  Cargo.lock
  package.json
  package-lock.json
  frontend/package.json
  frontend/package-lock.json
  node_modules/.package-lock.json
  src-tauri/tauri.conf.json
  README.md
)

# Commits and pushes the version bump written by build/bump.sh. The tree was
# verified clean and pushed above, so the only changes here are the bump's, and
# the release can point `gh release create --target` at a commit that exists on
# the remote. Skipped (as a no-op) when the manifests were already at the
# requested version.
commit_version_bump() {
  local version="$1"

  # Only the tracked ones: node_modules/.package-lock.json exists in this repo
  # because the root node_modules is checked in, and `git add` on an ignored
  # path is an error rather than a no-op.
  local files=() f
  for f in "${BUMP_FILES[@]}"; do
    if git -C "$ROOT" ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
      files+=("$f")
    fi
  done

  if git -C "$ROOT" diff --quiet -- "${files[@]}"; then
    info "Manifests already at $version; nothing to commit."
    return 0
  fi

  step "Committing version bump to $version..."
  git -C "$ROOT" add -- "${files[@]}"
  git -C "$ROOT" commit --quiet -m "chore(release): bump version to $version"
  ok "Committed $(git -C "$ROOT" rev-parse --short HEAD)"

  if ! git -C "$ROOT" diff --quiet --ignore-submodules HEAD; then
    err "working tree still has uncommitted changes after the version bump."
    git -C "$ROOT" status --short >&2
    exit 1
  fi

  step "Pushing $(git -C "$ROOT" rev-parse --abbrev-ref HEAD)..."
  git -C "$ROOT" push --quiet
  ok "Pushed"
}

# Runs the full test suite before any build starts. A release built on top
# of failing checks/tests is worse than no release, so this must pass
# before we touch signing, notarization, or GitHub.
run_release_tests() {
  step "Running frontend checks (npm run check)..."
  (cd "$ROOT/frontend" && npm run check)
  ok "Frontend checks passed"

  step "Running frontend tests (npm test)..."
  (cd "$ROOT/frontend" && npm test)
  ok "Frontend tests passed"

  step "Running Rust workspace tests (cargo test --workspace)..."
  (cd "$ROOT" && cargo test --workspace)
  ok "Rust tests passed"
}

run_release_tests

RELEASE_VERSION="$(release_version)"
RELEASE_TAG="${RELEASE_TAG:-$RELEASE_VERSION}"
GH_REPO="${GH_REPO:-matija/loopfleet}"
export RELEASE_VERSION RELEASE_TAG GH_REPO

ok "Environment validated ${_c_dim}(repo ${GH_REPO}, tag ${RELEASE_TAG})${_c_reset}"

if [[ "${RELEASE_PREFLIGHT_ONLY:-}" == "1" ]]; then
  ok "Preflight checks passed."
  exit 0
fi

verify_bundle_architecture() {
  local target="$1" executable="$2" expected actual
  case "$target" in
    aarch64-apple-darwin) expected=arm64 ;;
    x86_64-apple-darwin) expected=x86_64 ;;
    *) err "unsupported macOS target: $target"; return 1 ;;
  esac
  actual="$(lipo -archs "$executable")" || return 1
  [[ "$actual" == "$expected" ]] || { err "expected $expected in $executable, found $actual"; return 1; }
}

notarize_dmg() {
  local dmg="$1"
  step "Notarizing $(basename "$dmg")..."
  xcrun notarytool submit "$dmg" \
    --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" \
    --issuer "$APPLE_API_ISSUER" --wait
  step "Stapling..."
  xcrun stapler staple "$dmg"
  step "Verifying signature..."
  spctl --assess --type open --context context:primary-signature "$dmg"
  ok "Notarized & stapled"
}
