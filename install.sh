#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR="${DUMPBOX_INSTALL_DIR:-$HOME/dumpbox}"
ARCHIVE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/dumpbox-project.tar.gz"

if [[ "$APP_DIR" != /* || "$APP_DIR" == *[[:space:]]* ]]; then
  echo "ERROR: Install directory must be an absolute path without spaces." >&2
  exit 1
fi

if [[ -e "$APP_DIR" ]]; then
  echo "ERROR: Destination already exists; nothing was changed: $APP_DIR" >&2
  echo "Choose a new empty destination using DUMPBOX_INSTALL_DIR." >&2
  exit 1
fi

SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/dumpbox.service"
if [[ "${DUMPBOX_SKIP_SERVICE:-0}" != "1" && ( -e "$SERVICE_FILE" || -L "$SERVICE_FILE" ) ]]; then
  echo "ERROR: A dumpbox service file already exists: $SERVICE_FILE" >&2
  echo "Application files were not changed." >&2
  exit 1
fi

if [[ ! -f "$ARCHIVE" ]]; then
  echo "ERROR: Release archive is missing: $ARCHIVE" >&2
  echo "Build it first with: bash scripts/build-release.sh" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"
node_install_hint() {
  local id
  id="$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | tr -d '"' || true)"
  case "$id" in
    debian|ubuntu|linuxmint|pop)
      echo "  Debian/Ubuntu/Mint: older releases ship Node <20; use the official NodeSource build and then install nodejs:"
      echo "    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -"
      echo "    sudo apt-get install -y nodejs" ;;
    fedora)
      echo "  Fedora: sudo dnf install -y nodejs npm" ;;
    arch|manjaro)
      echo "  Arch: sudo pacman -S --needed nodejs npm" ;;
    opensuse*|suse)
      echo "  openSUSE: sudo zypper install -y nodejs npm" ;;
    alpine)
      echo "  Alpine: sudo apk add nodejs npm" ;;
    *)
      echo "  See https://nodejs.org for your distribution's current packages." ;;
  esac
}
if [[ -z "$NODE_BIN" || -z "$NPM_BIN" ]]; then
  echo "ERROR: Node.js and npm are required. Install a supported Node.js release first." >&2
  node_install_hint >&2
  exit 1
fi

if ! "$NODE_BIN" -e '
const [major, minor] = process.versions.node.split(".").map(Number);
process.exit(
  (major === 20 && minor >= 19) || (major >= 22 && (major > 22 || minor >= 12))
    ? 0 : 1
)'; then
  echo "ERROR: dumpbox requires Node.js 20.19+ or 22.12+." >&2
  echo "Detected: $("$NODE_BIN" --version)" >&2
  echo "Install a supported Node.js release from your distribution or:" >&2
  node_install_hint >&2
  exit 1
fi

echo "Installing to: $APP_DIR"
echo "Node.js: $NODE_BIN ($("$NODE_BIN" --version))"

if ! mkdir -- "$APP_DIR"; then
  echo "ERROR: Could not claim the install directory; nothing was changed: $APP_DIR" >&2
  exit 1
fi
if ! tar -xzf "$ARCHIVE" -C "$APP_DIR" --strip-components=1; then
  echo "ERROR: Archive extraction failed. Partial files were preserved for inspection: $APP_DIR" >&2
  exit 1
fi

cd "$APP_DIR"

if ! "$NPM_BIN" ci --omit=dev; then
  echo "ERROR: Backend dependency installation failed. Partial files were preserved for inspection: $APP_DIR" >&2
  exit 1
fi

if ! "$NPM_BIN" --prefix frontend ci; then
  echo "ERROR: Frontend dependency installation failed. Partial files were preserved for inspection: $APP_DIR" >&2
  exit 1
fi

if ! "$NPM_BIN" --prefix frontend run build; then
  echo "ERROR: Frontend build failed. Partial files were preserved for inspection: $APP_DIR" >&2
  exit 1
fi

# Authorise first initialisation of this fresh installation. The marker lives in
# the directories the service will actually use. If you relocate data/storage in
# the systemd unit, set these same variables when running install.sh.
DATA_DIR="${DUMPBOX_DATA_DIR:-$APP_DIR/data}"
STORAGE_DIR="${DUMPBOX_STORAGE_DIR:-$APP_DIR/storage}"
if ! "$NODE_BIN" scripts/mark-fresh-install.js \
    --data-dir "$DATA_DIR" --storage-dir "$STORAGE_DIR"; then
  echo "ERROR: Could not create the first-install marker. Partial files were preserved for inspection: $APP_DIR" >&2
  exit 1
fi

# Isolated validation mode: do not create or start a systemd service.
if [[ "${DUMPBOX_SKIP_SERVICE:-0}" == "1" ]]; then
  echo "Test installation completed without registering a service."
  echo "Test directory: $APP_DIR"
  exit 0
fi

NODE_BIN="$(readlink -f "$NODE_BIN")"

ENV_DATA=""
ENV_STORAGE=""
if [[ -n "${DUMPBOX_DATA_DIR:-}" ]]; then
  ENV_DATA="Environment=DUMPBOX_DATA_DIR=$DUMPBOX_DATA_DIR"
fi
if [[ -n "${DUMPBOX_STORAGE_DIR:-}" ]]; then
  ENV_STORAGE="Environment=DUMPBOX_STORAGE_DIR=$DUMPBOX_STORAGE_DIR"
fi

SESSION_SECRET="$("$NODE_BIN" -e \
  "process.stdout.write(require('crypto').randomBytes(48).toString('base64url'))")"

mkdir -p "$SERVICE_DIR"
umask 077
SERVICE_TMP="$(mktemp "$SERVICE_DIR/.dumpbox.service.XXXXXX")"
if ! cat > "$SERVICE_TMP" <<UNIT
[Unit]
Description=dumpbox Personal File Vault
After=network-online.target

[Service]
WorkingDirectory=$APP_DIR
Environment=DUMPBOX_SESSION_SECRET=$SESSION_SECRET
Environment=NODE_ENV=production
$ENV_DATA
$ENV_STORAGE
ExecStart=$NODE_BIN $APP_DIR/backend/server.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
then
  rm -f -- "$SERVICE_TMP"
  echo "ERROR: Could not stage the user service file." >&2
  exit 1
fi
chmod 600 "$SERVICE_TMP"
if ! ln -- "$SERVICE_TMP" "$SERVICE_FILE"; then
  rm -f -- "$SERVICE_TMP"
  echo "ERROR: A service file appeared during installation; it was left untouched: $SERVICE_FILE" >&2
  exit 1
fi
rm -- "$SERVICE_TMP"

if ! systemctl --user daemon-reload; then
  echo "ERROR: Could not reload the user systemd manager. Inspect $SERVICE_FILE and $APP_DIR." >&2
  echo "No existing service file was overwritten." >&2
  exit 1
fi

if [[ "${DUMPBOX_INSTALL_SKIP_START:-0}" == "1" ]]; then
  if ! systemctl --user enable dumpbox.service; then
    echo "ERROR: Could not enable the user service. Inspect $SERVICE_FILE." >&2
    exit 1
  fi
  echo
  echo "Service unit installed and enabled but NOT started (DUMPBOX_INSTALL_SKIP_START=1)."
  echo "Start it manually with: systemctl --user start dumpbox.service"
else
  if ! systemctl --user enable --now dumpbox.service; then
    echo "ERROR: Service activation failed. Inspect $SERVICE_FILE and $APP_DIR." >&2
    echo "No existing service file was overwritten." >&2
    exit 1
  fi
fi

if [[ "${DUMPBOX_INSTALL_SMB:-0}" == "1" ]]; then
  echo
  echo "== Configuring SMB (requires administrator authorisation) =="
  SETUP="$APP_DIR/scripts/setup-smb.sh"
  if [[ ! -f "$SETUP" ]]; then
    echo "ERROR: SMB setup script missing from package: $SETUP" >&2
    exit 1
  fi
  if command -v pkexec >/dev/null 2>&1; then
    pkexec env "DUMPBOX_NODE_BIN=$NODE_BIN" bash "$SETUP" \
      || { echo "ERROR: SMB setup failed; dumpbox itself is installed and running." >&2; exit 1; }
  elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    sudo -n env "DUMPBOX_NODE_BIN=$NODE_BIN" bash "$SETUP" \
      || { echo "ERROR: SMB setup failed; dumpbox itself is installed and running." >&2; exit 1; }
  else
    echo "ERROR: no non-interactive elevation available. Enable SMB after installation with:" >&2
    echo "  sudo env DUMPBOX_NODE_BIN=$NODE_BIN bash $SETUP" >&2
    exit 1
  fi
  echo "SMB shares were generated from existing dumpbox accounts. Set each SMB password in the admin UI."
else
  echo
  echo "SMB is optional. To enable it later: sudo bash '$APP_DIR/scripts/setup-smb.sh'"
fi

if [[ "${DUMPBOX_INSTALL_LINGER:-0}" == "1" ]]; then
  if loginctl enable-linger "$USER"; then
    echo "Linger enabled: the dumpbox service will start on boot without a login."
  else
    echo "WARNING: could not enable linger with loginctl; the service will start at login." >&2
  fi
else
  echo "Note: the dumpbox user service starts at login. For unattended reboots run:"
  echo "  loginctl enable-linger \"$USER\""
fi

echo
echo "dumpbox installed successfully."
echo "Address: http://127.0.0.1:3070"
echo "Application: $APP_DIR"
echo "Storage defaults to the configured application storage directory."
