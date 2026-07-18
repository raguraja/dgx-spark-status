#!/usr/bin/env bash
# One-click installer for DGX Spark Status Monitor.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/raguraja/dgx-spark-status/master/install.sh | bash
#
# Re-run any time to update: it pulls latest, rebuilds, and restarts the service.

set -euo pipefail

REPO_URL="https://github.com/raguraja/dgx-spark-status.git"
INSTALL_DIR="${DGX_SPARK_STATUS_DIR:-$HOME/dgx-spark-status}"
PORT="${PORT:-9000}"
SERVICE_NAME="dgx-spark-status.service"
SERVICE_DIR="$HOME/.config/systemd/user"

log()  { echo -e "\033[1;32m==>\033[0m $1"; }
warn() { echo -e "\033[1;33m!!\033[0m $1"; }
die()  { echo -e "\033[1;31mERROR:\033[0m $1"; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required but not installed."
command -v node >/dev/null 2>&1 || die "Node.js is required but not installed (v20+ recommended). Install via nvm: https://github.com/nvm-sh/nvm"
command -v npm >/dev/null 2>&1 || die "npm is required but not installed."

NODE_MAJOR="$(node -e 'console.log(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  warn "Node.js v$NODE_MAJOR detected — v20+ is recommended. Continuing anyway."
fi

command -v nvidia-smi >/dev/null 2>&1 || warn "nvidia-smi not found — GPU metrics will be unavailable, everything else still works."

if [ -d "$INSTALL_DIR/.git" ]; then
  log "Existing install found at $INSTALL_DIR — pulling latest changes..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  log "Cloning into $INSTALL_DIR..."
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

log "Installing dependencies..."
npm install

log "Building production bundle..."
npm run build

log "Installing systemd user service ($SERVICE_NAME)..."
mkdir -p "$SERVICE_DIR"
cat > "$SERVICE_DIR/$SERVICE_NAME" <<EOF
[Unit]
Description=DGX Spark Status Dashboard
After=network.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$(command -v node) $INSTALL_DIR/server.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
Environment=PORT=$PORT

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"

# Let the user service keep running after logout/without an active login session.
if command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
  warn "Enabling linger so the dashboard keeps running after you log out (may prompt for sudo)."
  sudo loginctl enable-linger "$USER" || warn "Could not enable linger — dashboard will stop when you fully log out."
fi

IP_ADDR="$(hostname -I 2>/dev/null | awk '{print $1}')"

log "Done! Dashboard is running as a systemd --user service."
echo ""
echo "  Local:   http://localhost:$PORT"
[ -n "$IP_ADDR" ] && echo "  Network: http://$IP_ADDR:$PORT"
echo ""
echo "Manage it with:"
echo "  systemctl --user status $SERVICE_NAME"
echo "  systemctl --user restart $SERVICE_NAME"
echo "  journalctl --user -u $SERVICE_NAME -f"
