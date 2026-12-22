#!/usr/bin/env bash
# Edgeweir node installer, served by the Edgeweir console at /install.sh.
#
#   Copy the complete manual command from the console, or supply a private
#   token file: sudo bash install.sh --token-file /private/token \
#     --server https://<console>:8443 --ca-sha256 <fingerprint>
#
# --server wss://<console> (ws:// for a plain-HTTP console) connects through
# the node channel's WebSocket entry on the console's web port instead.
#
# The token never appears on a command line (it would be visible in the
# process list): --token-file PATH is preferred; EDGEWEIR_TOKEN remains an
# input for existing callers. `edgeweir-node enroll` always reads a private file.
#
# What it does, in order:
#   1. downloads checksums.txt and its cosign signature bundle for the
#      edgeweir-node version (from the console mirror, then GitHub);
#   2. verifies the keyless signature of checksums.txt: the certificate must
#      be the edgeweir-node release workflow at exactly the tag being
#      installed. Without cosign on the machine, a pinned cosign release is
#      downloaded and checked against its SHA-256 first;
#   3. downloads the .deb, .rpm or tar.gz package, and the edgeweir-openresty
#      and edgeweir-openresty-modsecurity packages of the same release (unless
#      --no-modsecurity), and verifies their SHA-256 against the signed
#      checksums.txt; nothing is executed before steps 2 and 3 pass;
#   4. installs edgeweir-openresty (OpenResty built for Edgeweir, under
#      /usr/lib/edgeweir-openresty) and its ModSecurity module first, then
#      the package (deb/rpm create the `edgeweir` user and the state
#      directories; for the tar.gz this script does it);
#   5. enrolls the node with the one-time token (the private key is generated
#      locally and never leaves this machine) and starts the service. On a
#      host that is already enrolled (identity.json in the state directory)
#      no token is needed and nothing is downloaded: the service is started,
#      or restarted when it runs; with --version VER steps 1-4 install that
#      version first. With --force such a host enrolls again with a new token
#      (e.g. after its certificate expired): the packages are installed as
#      on a new host, the service is stopped, the identity replaced and the
#      service started again;
#   6. waits up to 90 seconds for `edgeweir-node healthcheck` to pass (the
#      node has applied its configuration) and exits non-zero when it does
#      not. --no-start skips the service and this check.
# It never stores SSH credentials and never phones home.
#
# For unattended installs (the console's SSH install reads it) every step
# writes one line to stdout, `EDGEWEIR_RESULT {"v":1,"step":...,"status":...}`
# (steps check, download, verify, install, enroll, start, health; the enroll
# line comes from edgeweir-node itself since 1.7.0), and the last line is
# `{"step":"done","status":"ok"|"failed","failed_step":...,"exit":N}`. Exit
# codes: 0 installed; 20 options; 21 unsupported system; 22 node channel
# unreachable or not the pinned CA; 23 download; 24 signature or checksum;
# 25 package install; 26 enrollment (also: enrolled with another console);
# 27 service start; 28 not healthy in time; 29 another install.sh is running.
#
# The whole script is a set of functions; `main` runs on the last line, so a
# download cut short executes nothing.
set -euo pipefail

constants() {
  CONSOLE_URL="__EDGEWEIR_CONSOLE_URL__"
  REPO="marvinli001/edgeweir-node"
  OIDC_ISSUER="https://token.actions.githubusercontent.com"
  STATE_DIR="/var/lib/edgeweir-node"
  CACHE_DIR="/var/cache/edgeweir-node"
  LUA_DIR="/usr/share/edgeweir-node/lua"
  GEOIP_DIR="/usr/share/edgeweir-node/geoip"
  # OpenResty built for Edgeweir, released with edgeweir-node (deb and rpm only).
  OPENRESTY_PACKAGE="edgeweir-openresty"
  MODSECURITY_PACKAGE="edgeweir-openresty-modsecurity"
  NGINX_BIN="/usr/lib/edgeweir-openresty/nginx/sbin/nginx"
  # The oldest C library the packages run on (RHEL 9, Debian 12, Ubuntu 22.04).
  GLIBC_MIN="2.34"
  INSTALL_LOCK="/run/edgeweir-install.lock"
  # Pinned cosign for machines without one; SHA-256 values from the official
  # cosign_checksums.txt of the sigstore/cosign v3.1.3 release.
  COSIGN_VERSION="3.1.3"
  COSIGN_SHA256_AMD64="4629c757b7618056f8ddd7e2625ae9fdd94c0372a65049520bc7d9df9efc7f71"
  COSIGN_SHA256_ARM64="c5d324e091826b0d7a78eb16fef316450b4eb9aaec045611c08ba06f5e73220a"
  # The first edgeweir-node release that connects through wss:// and ws:// URLs.
  WEBSOCKET_MIN_VERSION="0.2.0"
  SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}

# Colours only on a terminal (not in a log file or an SSH install's output).
color() { [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; }
log() {
  if color; then printf '\033[1;34m[edgeweir]\033[0m %s\n' "$*" >&2; else printf '[edgeweir] %s\n' "$*" >&2; fi
}
# The JSON string of $1 (one line).
json_string() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\t'/ }"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  printf '"%s"' "$(printf '%s' "$s" | tr -d '\000-\037')"
}
# result STEP STATUS [JSON FIELDS]: a machine-readable progress line on stdout.
result() {
  printf 'EDGEWEIR_RESULT {"v":1,"step":"%s","status":"%s"%s}\n' "$1" "$2" "${3:+,$3}"
}
# The exit code of a failure in step $1 (outside main: 1).
step_exit() {
  case "$1" in
    args) echo 20 ;; check) echo 21 ;; download) echo 23 ;; verify) echo 24 ;; install) echo 25 ;;
    enroll) echo 26 ;; start) echo 27 ;; health) echo 28 ;; *) echo 1 ;;
  esac
}
die() { die_with "$(step_exit "${STEP:-}")" "$@"; }
# die_with CODE MESSAGE: fails the current step with CODE (and its result lines in main).
die_with() {
  local code="$1"
  shift
  if color; then printf '\033[1;31m[edgeweir] error:\033[0m %s\n' "$*" >&2; else printf '[edgeweir] error: %s\n' "$*" >&2; fi
  if [ -n "${STEP:-}" ]; then
    # edgeweir-node wrote its own enroll line.
    if [ "$STEP" != "enroll" ] || [ "${NODE_RESULTS:-false}" != "true" ]; then
      result "$STEP" failed "\"exit\":${code},\"message\":$(json_string "$*")"
    fi
    result "done" failed "\"failed_step\":\"${STEP}\",\"exit\":${code}"
    REPORTED="true"
  fi
  exit "$code"
}
# On exit: removes the temporary directory; a command that failed under
# `set -e` fails the current step like die (its exit code becomes the step's).
on_exit() {
  local status=$?
  [ -z "${WORK:-}" ] || rm -rf "$WORK"
  [ -z "${TOKEN_WORK:-}" ] || rm -rf "$TOKEN_WORK"
  if [ "$status" -ne 0 ] && [ -n "${STEP:-}" ] && [ "${REPORTED:-false}" != "true" ]; then
    REPORTED="true"
    local code
    code="$(step_exit "$STEP")"
    [ "$status" -ne 20 ] || code=20
    result "$STEP" failed "\"exit\":${code},\"message\":$(json_string "a command failed (exit ${status})")"
    result "done" failed "\"failed_step\":\"${STEP}\",\"exit\":${code}"
    exit "$code"
  fi
}

# apt-get without questions: waits for a dpkg lock held by unattended-upgrades
# (fresh cloud machines) instead of failing, and keeps changed configuration files.
apt_install() {
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get \
    -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
    install -y --no-install-recommends "$@"
}

usage() {
  cat >&2 <<'USAGE'
Usage:
  install.sh --token-file PATH --server URL --ca-sha256 HEX [options]

  --server URL         node channel URL of the console, e.g. https://console.example.com:8443,
                       or wss://console.example.com for its WebSocket entry on the web port
  --ca-sha256 HEX      SHA-256 fingerprint of the console's node CA (pinned during enrollment)
  --token-file PATH    read the enrollment token from PATH instead of $EDGEWEIR_TOKEN
  --version VER        edgeweir-node version to install, e.g. 0.2.0 (default: latest;
                       an enrolled host keeps its installed version without it)
  --format FMT         package to install: auto (default), deb, rpm or tar
  --mirror URL         edgeweir-node mirror (URL/latest, URL/v<version>/<file>);
                       default: the console's /downloads/edgeweir-node
  --mirror-only        never fall back to GitHub
  --no-modsecurity     do not install edgeweir-openresty-modsecurity (no OWASP CRS on this node)
  --no-start           install and enroll only: do not require, enable or start systemd
                       (no health check)
  --force              enroll again on an enrolled host (needs a new token): stops
                       edgeweir-node, replaces its identity and starts it again
  --allow-unsigned     skip the cosign signature check (development only; SHA-256 is still verified)
USAGE
  exit "${1:-20}"
}

parse_args() {
  VERSION="latest"
  SERVER=""
  CA_SHA256=""
  TOKEN_FILE=""
  FORMAT="auto"
  MIRROR=""
  MIRROR_ONLY="false"
  NO_START="false"
  FORCE="false"
  ALLOW_UNSIGNED="false"
  WITH_MODSECURITY="true"
  while [ $# -gt 0 ]; do
    case "$1" in
      --server) SERVER="${2:-}"; shift 2 || usage ;;
      --ca-sha256) CA_SHA256="${2:-}"; shift 2 || usage ;;
      --token-file) TOKEN_FILE="${2:-}"; shift 2 || usage ;;
      --version) VERSION="${2:-}"; shift 2 || usage ;;
      --format) FORMAT="${2:-}"; shift 2 || usage ;;
      --mirror) MIRROR="${2:-}"; shift 2 || usage ;;
      --mirror-only) MIRROR_ONLY="true"; shift ;;
      --no-modsecurity) WITH_MODSECURITY="false"; shift ;;
      --no-start) NO_START="true"; shift ;;
      --force) FORCE="true"; shift ;;
      --allow-unsigned) ALLOW_UNSIGNED="true"; shift ;;
      --token | --token=*)
        die "--token is not accepted (the process list would show it): use --token-file PATH" ;;
      -h | --help) usage 0 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  if [ -z "$SERVER" ] || [ -z "$CA_SHA256" ]; then
    usage
  fi
  [[ "$SERVER" =~ ^(https|wss|ws)://[^[:space:]/]+(/[^[:space:]]*)?$ ]] \
    || die "--server must be an https://, wss:// or ws:// URL"
  [[ "$CA_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "--ca-sha256 must be 64 lowercase hex characters"
  case "$FORMAT" in auto | deb | rpm | tar) ;; *) die "--format must be auto, deb, rpm or tar" ;; esac
  if [ "$VERSION" != "latest" ]; then
    VERSION="${VERSION#v}"
    [[ "$VERSION" =~ $SEMVER_RE ]] || die "--version must be a semantic version, e.g. 0.2.0"
  fi
  MIRROR="${MIRROR:-${CONSOLE_URL%/}/downloads/edgeweir-node}"
  MIRROR="${MIRROR%/}"
  [[ "$MIRROR" =~ ^https?://[^[:space:]]+$ ]] || die "--mirror must be an http(s) URL"
}

# The token is read once and removed from the environment, so no other
# child process (curl, apt, ...) inherits it. An enrolled host keeps its
# identity: rerunning the script (after a failed step, or with --version to
# install another version) needs no token, unless --force enrolls it again.
read_token() {
  TOKEN="${EDGEWEIR_TOKEN:-}"
  export -n TOKEN
  unset EDGEWEIR_TOKEN
  ENROLLED="false"
  if [ -f "${STATE_DIR}/identity.json" ]; then
    ENROLLED="true"
    if [ "$FORCE" != "true" ]; then
      if [ -n "$TOKEN" ] || [ -n "$TOKEN_FILE" ]; then
        log "already enrolled (${STATE_DIR}/identity.json); the token is not used (--force enrolls again)"
      fi
      TOKEN=""
      return 0
    fi
  fi
  if [ -n "$TOKEN_FILE" ]; then
    [ -r "$TOKEN_FILE" ] || die "cannot read --token-file $TOKEN_FILE"
    TOKEN="$(tr -d '[:space:]' <"$TOKEN_FILE")"
  fi
  [ -n "$TOKEN" ] || die "no enrollment token: copy the complete command from the console, or pass --token-file PATH"
  [[ "$TOKEN" =~ ^ewt_[A-Za-z0-9_-]+$ ]] || die "the enrollment token is malformed (expected ewt_...)"
}

check_system() {
  [ "$(uname -s)" = "Linux" ] || die "edgeweir-node runs on Linux only"
  [ "$(id -u)" -eq 0 ] || die "run as root (e.g. via sudo)"
  command -v curl >/dev/null 2>&1 || die "curl is required"
  command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
  command -v tar >/dev/null 2>&1 || die "tar is required"
  if [ "$NO_START" != "true" ]; then
    if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
      die "systemd is required (use --no-start to only install and enroll)"
    fi
  fi
  case "$(uname -m)" in
    x86_64 | amd64) ARCH="amd64"; RPM_ARCH="x86_64"; COSIGN_SHA256="$COSIGN_SHA256_AMD64" ;;
    aarch64 | arm64) ARCH="arm64"; RPM_ARCH="aarch64"; COSIGN_SHA256="$COSIGN_SHA256_ARM64" ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
  if [ "$FORMAT" = "auto" ]; then
    if command -v dpkg >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
      FORMAT="deb"
    elif command -v rpm >/dev/null 2>&1 && { command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; }; then
      FORMAT="rpm"
    else
      FORMAT="tar"
    fi
  fi
}

# websocket_server: whether --server is the node channel's WebSocket entry (wss:// or ws://).
websocket_server() {
  [[ "$SERVER" == wss://* || "$SERVER" == ws://* ]]
}

# server_authority: host and port of --server ("[v6]:port" for IPv6; 443 by default).
server_authority() {
  local authority="${SERVER#https://}"
  authority="${authority%%/*}"
  if [[ "$authority" =~ ^\[[0-9A-Fa-f:.]+\]$ || ! "$authority" =~ :[0-9]+$ ]]; then
    authority="${authority}:443"
  fi
  printf '%s\n' "$authority"
}

# tls_chain AUTHORITY [SERVERNAME]: the certificates the server presents, as
# openssl prints them (nothing when the handshake fails).
tls_chain() {
  local args=(s_client -connect "$1" -showcerts)
  [ -z "${2:-}" ] || args+=(-servername "$2")
  if command -v timeout >/dev/null 2>&1; then
    timeout 20 openssl "${args[@]}" </dev/null 2>/dev/null || true
  else
    openssl "${args[@]}" </dev/null 2>/dev/null || true
  fi
}

# Before anything is downloaded: the node channel must be reachable, and it
# must be the console itself, not a proxy or CDN that terminates TLS. The
# channel answers every request (404 for /), so any HTTP status means
# reachable; no token is sent. With openssl on the machine, the last
# certificate the server presents (the console sends its certificate and
# its node CA) must be the CA pinned by --ca-sha256.
check_server() {
  local status authority host presented
  if websocket_server; then
    check_websocket_entry
    return 0
  fi
  authority="$(server_authority)"
  status="$(curl -sk -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 20 "${SERVER%/}/" 2>/dev/null || true)"
  if ! [[ "$status" =~ ^[1-5][0-9][0-9]$ ]]; then
    die_with 22 "cannot reach the node channel ${SERVER}: check the address and its DNS name, and that the firewall or security group lets this host reach ${authority} (the console's EDGEWEIR_NODE_API_URL)"
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    log "node channel reachable (${authority}); openssl not installed, the CA is checked at enrollment"
    return 0
  fi
  host="${authority%:*}"
  host="${host#[}"
  host="${host%]}"
  # SNI carries names only.
  if [[ "$host" =~ ^[0-9.]+$ || "$host" == *:* ]]; then
    host=""
  fi
  presented="$(tls_chain "$authority" "$host" | awk '
    /-----BEGIN CERTIFICATE-----/ { cert = ""; inside = 1 }
    inside { cert = cert $0 "\n" }
    /-----END CERTIFICATE-----/ { inside = 0; last = cert }
    END { printf "%s", last }')"
  if [ -z "$presented" ]; then
    log "node channel reachable (${authority}); could not read its certificates, the CA is checked at enrollment"
    return 0
  fi
  presented="$(printf '%s' "$presented" | openssl x509 -outform DER 2>/dev/null | sha256sum | awk '{ print $1 }')"
  if [ "$presented" != "$CA_SHA256" ]; then
    die_with 22 "${SERVER} does not present the console's node CA (--ca-sha256): a proxy or CDN terminates TLS in front of the node channel, or the address points at another service; nodes need a direct or layer-4 (TCP passthrough) connection to the console's port"
  fi
  log "node channel reachable and presents the pinned CA (${authority})"
}

# A wss:// or ws:// --server is the node channel's WebSocket entry on the
# console's web port (https:// or http:// with the path /node-channel). A
# plain request there answers 426 while the entry is open, 404 while it is
# closed. The node channel's CA is pinned at enrollment, inside the WebSocket.
check_websocket_entry() {
  local scheme="http" authority url status
  [[ "$SERVER" != wss://* ]] || scheme="https"
  authority="${SERVER#*://}"
  authority="${authority%%/*}"
  url="${scheme}://${authority}/node-channel"
  status="$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 10 --max-time 20 "$url" 2>/dev/null || true)"
  case "$status" in
    426) log "node channel WebSocket entry reachable (${url}); the CA is checked at enrollment" ;;
    404) die_with 22 "${url} answers 404: the console's WebSocket entry is closed (save a wss:// node channel URL in System settings or set EDGEWEIR_NODE_API_WEBSOCKET=true), or the address points at another service" ;;
    *) die_with 22 "cannot reach the node channel WebSocket entry ${url} (HTTP ${status:-none}): check the address and its DNS name, and that this host can reach the console's web port" ;;
  esac
}

# version_older A B: whether version A is older than B (major.minor.patch; a
# pre-release counts as its release).
version_older() {
  local a b i x y
  IFS=. read -r -a a <<<"${1%%[-+]*}"
  IFS=. read -r -a b <<<"${2%%[-+]*}"
  for i in 0 1 2; do
    x="${a[$i]:-0}"
    y="${b[$i]:-0}"
    if ((10#$x != 10#$y)); then
      ((10#$x < 10#$y))
      return
    fi
  done
  return 1
}

# Enrolling through a wss:// or ws:// --server needs an edgeweir-node that speaks it.
check_websocket_version() {
  if websocket_server && version_older "$VERSION" "$WEBSOCKET_MIN_VERSION"; then
    die "edgeweir-node ${VERSION} cannot connect through ${SERVER}: wss:// and ws:// node channel URLs need ${WEBSOCKET_MIN_VERSION} or later (pass --version)"
  fi
}

# download URL DEST: fails (non-zero) on HTTP errors, never writes an error page.
download() {
  curl -fsSL --retry 3 --connect-timeout 15 -o "$2" "$1"
}

# download_first DEST URL...: the first URL that downloads, into DEST; GitHub
# URLs are skipped with --mirror-only. Most consoles serve no mirror, so a
# miss there is one note, and curl's errors appear only when every URL fails.
download_first() {
  local dest="$1" url err errors=""
  shift
  for url in "$@"; do
    if [ "$MIRROR_ONLY" = "true" ] && [[ "$url" == https://github.com/* ]]; then
      continue
    fi
    if err="$(download "$url" "$dest" 2>&1)"; then
      return 0
    fi
    errors="${errors}${url}: ${err}"$'\n'
    if [ "$MIRROR_ONLY" != "true" ] && [[ "$url" != https://github.com/* ]] \
      && [ -z "${MIRROR_MISSED:-}" ]; then
      MIRROR_MISSED="true"
      log "no copy at ${url%/*}, downloading from GitHub"
    fi
  done
  printf '%s' "$errors" >&2
  return 1
}

# fetch NAME: the release file NAME of $VERSION into $WORK, mirror first.
fetch() {
  download_first "${WORK}/$1" "${MIRROR}/v${VERSION}/$1" \
    "https://github.com/${REPO}/releases/download/v${VERSION}/$1" \
    || die "failed to download $1"
}

resolve_version() {
  [ "$VERSION" = "latest" ] || return 0
  local latest=""
  latest="$(curl -fsSL --retry 3 --connect-timeout 15 "${MIRROR}/latest" 2>/dev/null || true)"
  latest="$(printf '%s' "$latest" | tr -d '[:space:]')"
  latest="${latest#v}"
  if ! [[ "$latest" =~ $SEMVER_RE ]] && [ "$MIRROR_ONLY" != "true" ]; then
    local release=""
    release="$(curl -fsSL --retry 3 --connect-timeout 15 \
      "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null || true)"
    latest="$(printf '%s\n' "$release" | sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n1)"
  fi
  [[ "$latest" =~ $SEMVER_RE ]] || die "could not determine the latest edgeweir-node version; pass --version"
  VERSION="$latest"
}

# Uses the machine's cosign, or downloads the pinned release and checks its SHA-256.
ensure_cosign() {
  if command -v cosign >/dev/null 2>&1; then
    COSIGN="$(command -v cosign)"
    return 0
  fi
  local name="cosign-linux-${ARCH}"
  download_first "${WORK}/cosign" "${MIRROR%/edgeweir-node}/cosign/v${COSIGN_VERSION}/${name}" \
    "https://github.com/sigstore/cosign/releases/download/v${COSIGN_VERSION}/${name}" \
    || die "cosign is not installed and cosign v${COSIGN_VERSION} could not be downloaded"
  printf '%s  %s\n' "$COSIGN_SHA256" "${WORK}/cosign" | sha256sum -c --status - \
    || die "SHA-256 verification FAILED for the downloaded cosign v${COSIGN_VERSION}"
  chmod 0755 "${WORK}/cosign"
  COSIGN="${WORK}/cosign"
  log "using cosign v${COSIGN_VERSION} (SHA-256 verified)"
}

verify_signature() {
  if [ "$ALLOW_UNSIGNED" = "true" ]; then
    log "WARNING: --allow-unsigned given, skipping the cosign signature check"
    return 0
  fi
  fetch "checksums.txt.sigstore.json"
  ensure_cosign
  # Exactly the release workflow of this repository at the tag being installed.
  "$COSIGN" verify-blob \
    --bundle "${WORK}/checksums.txt.sigstore.json" \
    --certificate-identity "https://github.com/${REPO}/.github/workflows/release.yml@refs/tags/v${VERSION}" \
    --certificate-oidc-issuer "$OIDC_ISSUER" \
    "${WORK}/checksums.txt" >/dev/null || die "cosign signature verification FAILED"
  log "cosign signature verified (release workflow, tag v${VERSION})"
  # Keep the verified verifier available to the unprivileged upgrade supervisor.
  if [ "$COSIGN" = "${WORK}/cosign" ]; then
    install -m 0755 "$COSIGN" /usr/local/bin/cosign
    COSIGN=/usr/local/bin/cosign
  fi
}

# The package file for this machine, as listed in the signed checksums.txt.
pick_artifact() {
  local names count
  names="$(awk '{ sub(/^\*/, "", $2); print $2 }' "${WORK}/checksums.txt")"
  case "$FORMAT" in
    deb) ARTIFACT="$(printf '%s\n' "$names" | grep -E "^edgeweir-node_.*_${ARCH}\.deb$" || true)" ;;
    rpm) ARTIFACT="$(printf '%s\n' "$names" | grep -E "^edgeweir-node-.*\.${RPM_ARCH}\.rpm$" || true)" ;;
    tar)
      ARTIFACT="$(printf '%s\n' "$names" \
        | grep -Fx "edgeweir-node_${VERSION}_linux_${ARCH}.tar.gz" || true)"
      ;;
  esac
  count="$(printf '%s' "$ARTIFACT" | grep -c . || true)"
  [ "$count" = "1" ] || die "checksums.txt lists ${count:-0} ${FORMAT} packages for ${ARCH}"
  [[ "$ARTIFACT" =~ ^[A-Za-z0-9._+~-]+$ ]] || die "unexpected package name: ${ARTIFACT}"
}

# verify_file NAME: $WORK/NAME matches its SHA-256 in the signed checksums.txt.
verify_file() {
  (cd "$WORK" && awk -v f="$1" '{ n = $2; sub(/^\*/, "", n) } n == f' checksums.txt \
    | sha256sum -c --status -) || die "SHA-256 verification FAILED for $1"
  log "SHA-256 verified: $1"
}

verify_checksum() {
  verify_file "$ARTIFACT"
  [ -z "$OPENRESTY_ARTIFACT" ] || verify_file "$OPENRESTY_ARTIFACT"
  [ -z "$MODSECURITY_ARTIFACT" ] || verify_file "$MODSECURITY_ARTIFACT"
}

# openresty_artifact FORMAT ARCH PACKAGE: the one release file of PACKAGE
# for FORMAT (deb or rpm) and ARCH (amd64 or arm64 for deb, x86_64 or
# aarch64 for rpm) among the file names on stdin (those of checksums.txt).
# nfpm names them PACKAGE_VERSION_ARCH.deb and PACKAGE-VERSION.ARCH.rpm; the
# version starts with a digit, so edgeweir-openresty never matches
# edgeweir-openresty-modsecurity. Fails unless exactly one file matches.
openresty_artifact() {
  local format="$1" arch="$2" package="$3" pattern matches count
  [[ "$package" =~ ^[a-z][a-z0-9-]*$ ]] || return 1
  case "$format:$arch" in
    deb:amd64 | deb:arm64) pattern="^${package}_[0-9][A-Za-z0-9.+~-]*_${arch}\.deb$" ;;
    rpm:x86_64 | rpm:aarch64) pattern="^${package}-[0-9][A-Za-z0-9.+~_-]*\.${arch}\.rpm$" ;;
    *) return 1 ;;
  esac
  matches="$(grep -E "$pattern" || true)"
  count="$(printf '%s' "$matches" | grep -c . || true)"
  [ "$count" = "1" ] || return 1
  printf '%s\n' "$matches"
}

# version_at_least VERSION MIN: VERSION (e.g. 2.36) is MIN (e.g. 2.34) or later.
version_at_least() {
  local have="$1" want="$2"
  [[ "$have" =~ ^[0-9]+\.[0-9]+$ ]] && [[ "$want" =~ ^[0-9]+\.[0-9]+$ ]] || return 1
  [ "${have%%.*}" -gt "${want%%.*}" ] \
    || { [ "${have%%.*}" -eq "${want%%.*}" ] && [ "${have#*.}" -ge "${want#*.}" ]; }
}

# The edgeweir-openresty packages of this release, as listed in the signed
# checksums.txt. deb and rpm installs use their own format; the tar.gz uses
# the machine's package manager, or an edgeweir-openresty already installed.
pick_openresty() {
  local names arch glibc=""
  OPENRESTY_ARTIFACT=""
  MODSECURITY_ARTIFACT=""
  OPENRESTY_FORMAT="$FORMAT"
  if [ "$FORMAT" = "tar" ]; then
    if command -v dpkg >/dev/null 2>&1; then
      OPENRESTY_FORMAT="deb"
    elif command -v rpm >/dev/null 2>&1; then
      OPENRESTY_FORMAT="rpm"
    elif [ -x "$NGINX_BIN" ]; then
      log "using the installed ${OPENRESTY_PACKAGE} (${NGINX_BIN})"
      return 0
    else
      die "${OPENRESTY_PACKAGE} comes as .deb and .rpm only: install it first (${NGINX_BIN}), then re-run"
    fi
  fi
  if command -v getconf >/dev/null 2>&1; then
    glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }' || true)"
  fi
  if [[ "$glibc" =~ ^[0-9]+\.[0-9]+$ ]] && ! version_at_least "$glibc" "$GLIBC_MIN"; then
    die_with 21 "${OPENRESTY_PACKAGE} needs glibc ${GLIBC_MIN} or later (this machine has ${glibc}): RHEL, Rocky or AlmaLinux 9, Debian 12, Ubuntu 22.04 or later"
  fi
  if [ "$OPENRESTY_FORMAT" = "deb" ]; then arch="$ARCH"; else arch="$RPM_ARCH"; fi
  names="$(awk '{ sub(/^\*/, "", $2); print $2 }' "${WORK}/checksums.txt")"
  OPENRESTY_ARTIFACT="$(printf '%s\n' "$names" | openresty_artifact "$OPENRESTY_FORMAT" "$arch" "$OPENRESTY_PACKAGE")" \
    || die "checksums.txt does not list exactly one ${OPENRESTY_FORMAT} package of ${OPENRESTY_PACKAGE} for ${arch}"
  if [ "$WITH_MODSECURITY" = "true" ]; then
    MODSECURITY_ARTIFACT="$(printf '%s\n' "$names" | openresty_artifact "$OPENRESTY_FORMAT" "$arch" "$MODSECURITY_PACKAGE")" \
      || die "checksums.txt does not list exactly one ${OPENRESTY_FORMAT} package of ${MODSECURITY_PACKAGE} for ${arch} (--no-modsecurity skips it)"
  fi
}

fetch_openresty() {
  [ -z "$OPENRESTY_ARTIFACT" ] || fetch "$OPENRESTY_ARTIFACT"
  [ -z "$MODSECURITY_ARTIFACT" ] || fetch "$MODSECURITY_ARTIFACT"
}

# Installs the verified edgeweir-openresty packages before edgeweir-node,
# which depends on edgeweir-openresty and recommends the ModSecurity module.
install_openresty() {
  if [ -n "$OPENRESTY_ARTIFACT" ]; then
    local main="${WORK}/${OPENRESTY_ARTIFACT}" module=""
    [ -z "$MODSECURITY_ARTIFACT" ] || module="${WORK}/${MODSECURITY_ARTIFACT}"
    log "installing ${OPENRESTY_ARTIFACT}${MODSECURITY_ARTIFACT:+ and ${MODSECURITY_ARTIFACT}}"
    case "$OPENRESTY_FORMAT" in
      deb)
        if command -v apt-get >/dev/null 2>&1; then
          apt_install "$main" ${module:+"$module"}
        else
          dpkg -i "$main" ${module:+"$module"}
        fi
        ;;
      rpm)
        if command -v dnf >/dev/null 2>&1; then
          dnf install -y "$main" ${module:+"$module"}
        elif command -v yum >/dev/null 2>&1; then
          yum install -y "$main" ${module:+"$module"}
        else
          rpm -Uvh --replacepkgs "$main" ${module:+"$module"}
        fi
        ;;
    esac
  fi
  [ -x "$NGINX_BIN" ] || die "${OPENRESTY_PACKAGE} did not install ${NGINX_BIN}"
}

# The tar.gz has no install scripts: user, directories and unit are set up here,
# the same way the .deb/.rpm scripts do it.
install_tarball() {
  local top="edgeweir-node_${VERSION}_linux_${ARCH}" dir
  mkdir -p "${WORK}/extract"
  tar -xzf "${WORK}/${ARTIFACT}" -C "${WORK}/extract"
  dir="${WORK}/extract/${top}"
  if [ ! -f "${dir}/edgeweir-node" ] || [ ! -f "${dir}/systemd/edgeweir-node.service" ] \
    || [ ! -d "${dir}/lua/edgeweir" ]; then
    die "unexpected archive layout in ${ARTIFACT}"
  fi
  # Earlier releases and developer snapshots may have no database.
  if [ -d "${dir}/geoip" ] && { [ ! -s "${dir}/geoip/ipinfo_lite.mmdb" ] || [ ! -s "${dir}/geoip/NOTICE" ]; }; then
    die "incomplete IPinfo Lite bundle in ${ARTIFACT}"
  fi
  if ! getent group edgeweir >/dev/null 2>&1; then
    groupadd --system edgeweir
  fi
  if ! getent passwd edgeweir >/dev/null 2>&1; then
    local nologin
    nologin="$(command -v nologin 2>/dev/null || echo /bin/false)"
    useradd --system --gid edgeweir --home-dir "$STATE_DIR" --no-create-home \
      --shell "$nologin" --comment "Edgeweir edge node" edgeweir
  fi
  install -m 0755 "${dir}/edgeweir-node" /usr/bin/edgeweir-node
  rm -rf "${LUA_DIR}/edgeweir"
  install -d -m 0755 "${LUA_DIR}/edgeweir"
  install -m 0644 "${dir}"/lua/edgeweir/*.lua "${LUA_DIR}/edgeweir/"
  if [ -d "${dir}/geoip" ]; then
    install -d -m 0755 "$GEOIP_DIR"
    install -m 0644 "${dir}/geoip/NOTICE" "${dir}/geoip/ipinfo_lite.mmdb" "${GEOIP_DIR}/"
  fi
  install -D -m 0644 "${dir}/systemd/edgeweir-node.service" /etc/systemd/system/edgeweir-node.service
  install -d -o edgeweir -g edgeweir -m 0700 "$STATE_DIR"
  install -d -o edgeweir -g edgeweir -m 0750 "$CACHE_DIR"
}

install_package() {
  log "installing ${ARTIFACT}"
  case "$FORMAT" in
    deb)
      if command -v apt-get >/dev/null 2>&1; then
        apt_install "${WORK}/${ARTIFACT}"
      else
        dpkg -i "${WORK}/${ARTIFACT}"
      fi
      ;;
    rpm)
      if command -v dnf >/dev/null 2>&1; then
        dnf install -y "${WORK}/${ARTIFACT}"
      elif command -v yum >/dev/null 2>&1; then
        yum install -y "${WORK}/${ARTIFACT}"
      else
        rpm -Uvh --replacepkgs "${WORK}/${ARTIFACT}"
      fi
      ;;
    tar) install_tarball ;;
  esac
  # Package upgrades can keep an existing directory's restrictive mode.
  if [ -f "${GEOIP_DIR}/ipinfo_lite.mmdb" ]; then
    chmod 0755 "$GEOIP_DIR"
    chmod 0644 "${GEOIP_DIR}/ipinfo_lite.mmdb"
    if [ -f "${GEOIP_DIR}/NOTICE" ]; then
      chmod 0644 "${GEOIP_DIR}/NOTICE"
    fi
  fi
  getent passwd edgeweir >/dev/null 2>&1 || die "the package did not create the edgeweir user"
  [ -d "$STATE_DIR" ] || die "the package did not create ${STATE_DIR}"
}

# Whether this run enrolls: a new host, or an enrolled one with --force.
enrolling() {
  [ "$ENROLLED" != "true" ] || [ "$FORCE" = "true" ]
}

# Whether this run downloads and installs packages: on a new host, with
# --force, with --version, or when edgeweir-node is missing. Otherwise an
# enrolled host keeps what is installed and the service is (re)started.
installing() {
  enrolling || [ "$VERSION" != "latest" ] || [ ! -x /usr/bin/edgeweir-node ]
}

# Whether the installed edgeweir-node writes its own enroll result line and
# knows `enroll --if-not-enrolled` (1.7.0 and later).
node_results() {
  # Go's flag package lists it with one dash: `-if-not-enrolled`.
  { /usr/bin/edgeweir-node enroll -h 2>&1 || true; } | grep -q -- '-if-not-enrolled'
}

# An enrolled host: edgeweir-node 1.7.0 and later confirm the identity is
# this console's (--if-not-enrolled; another console's: exit 11, and the
# install fails instead of restarting a node of another console) and write
# the node's id in their result line.
confirm_enrollment() {
  if ! node_results; then
    log "already enrolled; to enroll again with a new token, run this command with --force"
    result enroll already_enrolled
    return 0
  fi
  NODE_RESULTS="true"
  local status=0
  /usr/bin/edgeweir-node enroll --if-not-enrolled --server "$SERVER" --ca-sha256 "$CA_SHA256" \
    --state-dir "$STATE_DIR" || status=$?
  case "$status" in
    0) log "already enrolled with this console; to enroll again with a new token, run this command with --force" ;;
    11) die "this host is enrolled with another console (a different CA); run with --force and a token of this console to move it" ;;
    *) die "could not confirm the enrollment (edgeweir-node enroll exit ${status})" ;;
  esac
}

enroll() {
  if ! enrolling; then
    confirm_enrollment
    return 0
  fi
  TOKEN_WORK="$(mktemp -d "${TMPDIR:-/tmp}/edgeweir-token.XXXXXXXX")"
  chmod 0700 "$TOKEN_WORK"
  TOKEN_FILE="$TOKEN_WORK/token"
  (umask 077; printf '%s\n' "$TOKEN" >"$TOKEN_FILE")
  unset TOKEN
  if node_results; then NODE_RESULTS="true"; fi
  log "enrolling with ${SERVER}"
  if [ "$ENROLLED" = "true" ]; then
    # A running node keeps its identity: stop it first; start_service starts it again.
    log "enrolling again (--force): stopping edgeweir-node"
    systemctl stop edgeweir-node.service >/dev/null 2>&1 || true
    /usr/bin/edgeweir-node enroll --force --server "$SERVER" \
      --ca-sha256 "$CA_SHA256" --state-dir "$STATE_DIR" --token-file "$TOKEN_FILE" || die "enrollment failed"
  else
    /usr/bin/edgeweir-node enroll --server "$SERVER" --ca-sha256 "$CA_SHA256" \
      --state-dir "$STATE_DIR" --token-file "$TOKEN_FILE" || die "enrollment failed"
  fi
  rm -rf "$TOKEN_WORK"
  TOKEN_WORK=""
  [ "${NODE_RESULTS:-false}" = "true" ] || result enroll enrolled
}

start_service() {
  if [ "$NO_START" = "true" ]; then
    log "done: installed and enrolled; --no-start given, the service was not started"
    log "start it with: systemctl enable --now edgeweir-node.service"
    result start skipped
    return 0
  fi
  systemctl daemon-reload
  # The agent runs OpenResty itself; the distribution unit would bind the same ports.
  systemctl disable --now openresty.service >/dev/null 2>&1 || true
  # The deb and rpm packages restart a running service themselves; nothing
  # does after a tar.gz install, or when this run installed nothing.
  if [ "$FORMAT" = "tar" ] || [ "${RESTART:-false}" = "true" ]; then
    systemctl try-restart edgeweir-node.service
  fi
  systemctl enable --now edgeweir-node.service
  log "edgeweir-node.service started"
  result start ok
}

# Waits for the started node: `edgeweir-node healthcheck` passes once the
# data plane runs with a configuration from the console (or the last one
# kept in the state directory). EDGEWEIR_HEALTHCHECK_TIMEOUT (seconds,
# default 90) exists for tests.
check_health() {
  if [ "$NO_START" = "true" ]; then
    result health skipped
    return 0
  fi
  local timeout="${EDGEWEIR_HEALTHCHECK_TIMEOUT:-90}" interval=3 attempt=1 attempts output=""
  [[ "$timeout" =~ ^[0-9]{1,4}$ ]] || timeout=90
  attempts=$(((timeout + interval - 1) / interval))
  [ "$attempts" -ge 1 ] || attempts=1
  log "waiting up to ${timeout}s for edgeweir-node to apply its configuration"
  while true; do
    if output="$(/usr/bin/edgeweir-node healthcheck 2>&1)"; then
      output="${output##*$'\n'}"
      log "done: edgeweir-node is healthy (${output#healthy: }); logs: journalctl -u edgeweir-node -f"
      result health ok
      return 0
    fi
    output="${output##*$'\n'}"
    [ "$attempt" -lt "$attempts" ] || break
    attempt=$((attempt + 1))
    sleep "$interval"
  done
  die "edgeweir-node is installed but not healthy after ${timeout}s (${output:-no output}); see journalctl -u edgeweir-node -n 50"
}

main() {
  export -n EDGEWEIR_TOKEN TOKEN
  WORK=""
  TOKEN_WORK=""
  STEP="args"
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  constants
  parse_args "$@"
  read_token
  STEP="check"
  check_system
  # One install at a time on a host (two SSH runs, or one beside a manual run).
  if command -v flock >/dev/null 2>&1; then
    exec 9>>"$INSTALL_LOCK"
    flock -n 9 || die_with 29 "another install.sh is running on this host"
  fi
  umask 022
  WORK="$(mktemp -d)"
  # apt reads local packages as its _apt user (otherwise it notes "Permission
  # denied"); $WORK holds only public release files, never the token.
  chmod 0755 "$WORK"
  if enrolling; then
    check_server
  fi
  if ! installing; then
    result check ok
    log "already enrolled: nothing is downloaded or reinstalled (--version VER installs that version)"
    STEP="enroll"
    confirm_enrollment
    RESTART="true"
    STEP="start"
    start_service
    STEP="health"
    check_health
    result "done" ok '"exit":0'
    return 0
  fi
  STEP="download"
  resolve_version
  if enrolling; then
    STEP="check"
    check_websocket_version
  fi
  result check ok
  STEP="download"
  log "installing edgeweir-node ${VERSION} (${FORMAT}, ${ARCH})"
  fetch "checksums.txt"
  STEP="verify"
  verify_signature
  STEP="download"
  pick_artifact
  pick_openresty
  fetch "$ARTIFACT"
  fetch_openresty
  result download ok
  STEP="verify"
  verify_checksum
  result verify ok
  STEP="install"
  install_openresty
  install_package
  result install ok
  STEP="enroll"
  enroll
  STEP="start"
  start_service
  STEP="health"
  check_health
  result "done" ok '"exit":0'
}

main "$@"
