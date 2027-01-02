# Decepticon Desktop

A small local helper + browser UI that sits next to the `decepticon` CLI. It
gives you everything the TUI covers — plus inline chat, multi-provider
credential switching and Docker stack repair — without the fullscreen
terminal interface.

## What's in the UI

- **Providers** — add, list, switch between credentials: Anthropic API, Claude
  Max/Pro OAuth, ChatGPT Pro/Plus OAuth, xAI SuperGrok OAuth, OpenAI API,
  Google Gemini, OpenRouter, Ollama (local and cloud), LMStudio, any custom
  OpenAI-compatible endpoint. Keys are stored in `~/.decepticon/.env`
  (mode 0600, ACL-locked to your user on Windows); only one is active at a
  time, but all stay on disk for one-click switching.
- **Engagements** — create, list, delete engagement workspaces. Writes
  `plan/roe.json` and the trusted copy with the same byte layout the
  launcher picker produces — same slug validator, same scope-conflict rules
  (including CIDR overlap and domain-glob overlap), no TUI to fight with.
- **Chat** — inline conversation against the LangGraph-compatible Quantum
  API on `127.0.0.1:2024`. SSE stream, tool-use events rendered as
  collapsed boxes, Stop/Reattach buttons, cancellation hooked up to the
  LangGraph `runs/cancel` endpoint.
- **Services** — start / stop / pull / reset the Docker Compose stack, tail
  one service's logs, restart one service, repair common bind-mount
  breakages (empty directory where a file was expected). Compose always runs
  with the override file included so the 3.0.0 LiteLLM patches apply.
- **Settings** — model profile, fallback model, language, Quantum API token,
  custom OpenAI-compat endpoint, Ollama host, version pin, telemetry.
- **Logs** — tail any container.

Everything stays where the official launcher already stores it
(`~/.decepticon/`), so you can switch back to `decepticon <command>` in a
shell at any time.

## Requirements

- A working Decepticon install — `decepticon doctor` should report runtime,
  compose and config as `ok`. See the [setup guide](../docs/setup-guide.md).
- Docker Desktop (or Docker Engine) with Compose v2, running.
- Node.js **18+** (`node --version`).

## Install

### Windows

From this folder, in a PowerShell prompt:

```powershell
# one-time: put a "Decepticon Desktop" icon on your Desktop
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-shortcut.ps1
```

`-ExecutionPolicy Bypass` is needed because PowerShell blocks unsigned
scripts by default; it affects only that single invocation. The installed
shortcut already carries the same bypass flag, so double-clicking it works
without changing your system-wide policy.

Double-click the new desktop shortcut whenever you want the UI. The first
launch runs `npm install` to fetch the one dependency (Express), then starts
a local helper on `http://127.0.0.1:8765/` and opens your browser there.

You can also start the helper manually:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\launch.ps1
```

### macOS / Linux

From this folder:

```sh
# one-time: put a double-clickable launcher on the Desktop / app menu
sh ./install-shortcut.sh
# or just run the helper directly
sh ./launch.sh
```

On macOS the installer writes `~/Desktop/Decepticon Desktop.command`; on
Linux, `~/.local/share/applications/decepticon-desktop.desktop` (and a copy
on `~/Desktop` when that folder exists). `launch.sh` opens the default
browser via `open` / `xdg-open`.

### Where the files live

The launcher copy on your Desktop shortcut **absolutely paths** to this
folder. If you move `desktop/` after installing, rerun `install-shortcut.ps1`
(or `.sh`) so the shortcut re-pins.

For a durable install location that survives repository checkouts being
wiped, copy the `desktop/` folder into `~/.decepticon/desktop/` (or
`%USERPROFILE%\.decepticon\desktop`) and run `install-shortcut.*` from
there.

## Safety model

- The helper binds on `127.0.0.1` only. No LAN or internet exposure.
- **DNS rebinding is blocked.** Every request is checked: `Host` must be
  one of `127.0.0.1:PORT` / `localhost:PORT` / `[::1]:PORT`, and every
  state-changing method additionally needs an allowlisted `Origin`. A
  website you visit cannot rebind its DNS to 127.0.0.1 and send fetches to
  the helper from its own origin — the helper refuses the request before
  the handler runs.
- The Anthropic / OpenAI / Gemini / other provider keys are written to
  `~/.decepticon/.env` with file mode `0600`. On Windows the file is
  additionally ACL-hardened (`icacls /inheritance:r /grant:r <user>:F`)
  so another local administrator on a shared PC cannot read it from their
  own account.
- The UI never returns a raw key — only a masked preview
  (`sk-ant-…abcd`) and a boolean "stored".
- `/api/doctor` scrubs anything that looks like a key preview, bearer
  token or `*_API_KEY=` / `*_TOKEN=` value before returning its output.
- Engagement RoE files are written to the same trusted path the launcher
  uses (`~/.decepticon/trusted/<slug>/roe.json`, mode 0600) with the
  same validator. `DELETE /api/engagements/:slug` refuses bad slugs and
  removes both the workspace and trusted copy.
- The helper shells out to `decepticon`, `docker` and `docker compose`.
  It does not open sockets of its own.
- UI HTML escapes every server-fed string before rendering (no
  `innerHTML` with untrusted content).

## Tests

`npm test` runs the Node stdlib `node:test` suite at `tests/*.test.js`.
Coverage:

- `normaliseTarget` parity with the Go launcher's `normalizeScopeTarget`
  across IPv4, IPv4 CIDR, IPv6 literal, IPv6 CIDR, hostnames with ports /
  userinfo, wildcards, trailing DNS dot, bracketed IPv6 literal with port.
- `validSlug` parity with the Go `slugRe` (3–64 chars, alphanumeric start
  and end).
- `checkExclusions` CIDR overlap and domain-glob overlap — both the cases
  the launcher's `checkExclusions` refuses.
- `buildRoeDocument` shape — keys present / absent, document byte layout.
- `maskSecret` never leaks more than the first 6 / last 4 chars.

Run before you send a PR.

## Roadmap

- Live telemetry charts from `skillogy` and `openshell-gateway`.
- Scope editor for existing engagements (change window, edit in/out scope
  with the same conflict check the create-time path runs).
- Workflow recorder — turn a chat session into a replayable recipe file.
- Audit log of every `decepticon` / `docker compose` command the helper ran.
