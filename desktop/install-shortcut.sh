#!/usr/bin/env sh
# Install a desktop launcher for macOS / Linux that runs launch.sh.
#
# macOS:  writes ~/Desktop/Decepticon Desktop.command (double-clickable).
# Linux:  writes ~/.local/share/applications/decepticon-desktop.desktop
#         and a copy at ~/Desktop/decepticon-desktop.desktop when ~/Desktop
#         exists.

set -eu
here="$(cd "$(dirname "$0")" && pwd)"
launch="$here/launch.sh"
[ -f "$launch" ] || { echo "launch.sh not found next to $0" >&2; exit 1; }
chmod +x "$launch"

case "$(uname -s 2>/dev/null)" in
  Darwin)
    target="$HOME/Desktop/Decepticon Desktop.command"
    cat > "$target" <<EOF
#!/bin/sh
exec "$launch"
EOF
    chmod +x "$target"
    echo "Installed: $target"
    ;;
  *)
    apps_dir="$HOME/.local/share/applications"
    mkdir -p "$apps_dir"
    entry="$apps_dir/decepticon-desktop.desktop"
    cat > "$entry" <<EOF
[Desktop Entry]
Type=Application
Name=Decepticon Desktop
Comment=Launch the Decepticon Desktop UI (local helper + browser).
Exec=$launch
Terminal=true
Icon=utilities-terminal
Categories=Development;Security;
EOF
    chmod +x "$entry"
    echo "Installed: $entry"
    if [ -d "$HOME/Desktop" ]; then
      cp "$entry" "$HOME/Desktop/decepticon-desktop.desktop"
      chmod +x "$HOME/Desktop/decepticon-desktop.desktop"
      echo "Also copied to $HOME/Desktop/decepticon-desktop.desktop"
    fi
    ;;
esac
echo "If you move this folder later, rerun install-shortcut.sh to re-pin the path."
