# Decepticon Desktop

A small local helper + browser UI that sits next to the `decepticon` CLI and
gives you the parts of the TUI most people actually want, without the
fullscreen terminal interface:

- save / update your Anthropic API key in `~/.decepticon/.env`
- create, list and delete engagement workspaces (writes `plan/roe.json` with
  the same byte layout the launcher picker produces — no intermediate TUI
  that can reject your confirm click)
- start / stop the Decepticon Docker Compose stack
- watch container logs
- open the Red-agent interactive CLI for an engagement in a new PowerShell
  window (the chat itself still runs there, for now)

It is deliberately small: everything is stored where the official launcher
already stores it (`~/.decepticon/`), so you can switch back to `decepticon
<command>` in a shell at any time. There is no separate database.

## Requirements

- A working Decepticon install — `decepticon doctor` should report runtime,
  compose and config as `ok`. See the [setup guide](../docs/setup-guide.md).
- Docker Desktop (or Docker Engine) with Compose v2, running.
- Node.js 18+ (`node --version`).

## Install

From this folder:

```powershell
# one-time: put a "Decepticon Desktop" icon on your Desktop
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1
```

Double-click the new desktop shortcut whenever you want the UI. The first
launch runs `npm install` to fetch the one dependency (Express), then starts
a local helper on `http://127.0.0.1:8765/` and opens your browser there.

You can also start the helper manually:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\launch.ps1
```

Close the PowerShell window to stop the helper. Decepticon's Docker stack
keeps running independently; manage it from the **Services** tab or with
`decepticon stop`.

## Safety model

- The helper binds on `127.0.0.1` only. No LAN or internet exposure.
- The Anthropic API key is written to `~/.decepticon/.env` with file mode
  `0600` (user-only). The UI never returns the raw key — only a boolean
  "key is set".
- Engagement RoE files are written to the same trusted path the launcher
  uses (`~/.decepticon/trusted/<slug>/roe.json`, mode 0600) so the runtime
  enforces them on every tool call.
- The helper shells out to `decepticon`, `docker` and `docker compose`;
  it does not open sockets of its own.

## Roadmap

- Inline chat tab (streaming from the LangGraph REST API at
  `http://127.0.0.1:2024`), so the interactive TUI can be optional.
- Editor for existing engagement scope and authorized windows.
- Live telemetry charts from the `skillogy` and `openshell-gateway`
  services.
