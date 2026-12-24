<p align="center">
  <img src="assets/icon.svg" width="96" height="96" alt="Ensemble icon">
</p>

<h1 align="center">Ensemble CLI</h1>

<p align="center">
  <strong>Many agents. One workspace.</strong><br>
  Terminal client for Ensemble — self-hosted, multi-user AI workspace for official ACP harnesses and direct APIs.
</p>

Command-line client for [Ensemble](https://github.com/ensemble-agent/ensemble), with a full-screen terminal workspace plus scriptable subcommands. Inspired by [T3 Code](https://github.com/pingdotgg/t3code) and [LibreChat](https://github.com/LibreChat-AI/LibreChat); independent and unaffiliated with either project.

- **Full-screen TUI** (`ensemble` / `ensemble tui`): conversations sidebar, streaming chat, model/agent picker, ACP permissions, files, artifacts, port forwards, projects, MCP, personal resources, settings, and an admin panel.
- **Local device remote control:** register this computer as an Ensemble device, attach it per chat, and execute shell/files/screen/input/apps tools with approval prompts, capability switches, working-directory scope, and an activity log.
- Streams thoughts, plans, tool calls, container progress, and final answers.
- Handles ACP permission requests interactively with numbered allow/decline choices.
- Talks to the real Ensemble protocol: cookie sessions, `/api/*` routes, and the authenticated `/ws` WebSocket (including the device-control messages).
- Supports models, providers, and custom agents returned by `/api/models`.
- Stores session cookies and device settings separately from config with `0600` permissions.
- Reconnects automatically mid-turn and resynchronizes streamed responses.
- Ships a clean non-interactive `prompt` mode with JSON output, stdin input, and sensible exit codes.

## Install

### Standalone binary (no Node.js required)

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/ensemble-agent/ensemble-cli/main/scripts/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/ensemble-agent/ensemble-cli/main/scripts/install.ps1 | iex
```

The installers download the matching binary for your OS/architecture from the latest [GitHub release](https://github.com/ensemble-agent/ensemble-cli/releases), verify `SHA256SUMS`, and install `ensemble` to `~/.local/bin` (Windows: `%LOCALAPPDATA%\ensemble\bin`). Linux and macOS are supported on x64 and arm64; Windows is supported on x64 and arm64.

- Pin a release: `ENSEMBLE_VERSION=v0.2.2`
- Choose an install directory: `ENSEMBLE_INSTALL_DIR=/usr/local/bin` (writable locations; use `sudo` only if needed)
- Use a mirror: `ENSEMBLE_BASE_URL=https://mirror.example/ensemble-cli/releases`

Example with overrides:

```sh
curl -fsSL https://raw.githubusercontent.com/ensemble-agent/ensemble-cli/main/scripts/install.sh \
  | ENSEMBLE_VERSION=v0.2.2 ENSEMBLE_INSTALL_DIR="$HOME/.local/bin" sh
```

If the install directory is not on `PATH`, the installer prints the `export PATH=...` line to add.

### Install with Node.js

Requires Node.js 20 or newer.

```bash
git clone https://github.com/ensemble-agent/ensemble-cli.git
cd ensemble-cli
npm ci
npm run build
npm link          # makes the `ensemble` command available globally
```

Or run directly without linking:

```bash
node dist/cli.js --help
```

## Quick start

```bash
# Point at your Ensemble server (or use --server / ENSEMBLE_SERVER)
ensemble config set server http://localhost:3001

# First account on a fresh server becomes admin; otherwise sign in
ensemble register --username alice --email alice@example.com
ensemble login alice

# Verify the session and inspect available models/agents
ensemble whoami
ensemble models

# Launch the full-screen TUI (also starts with bare `ensemble`)
ensemble tui

# Or use the line-based streaming REPL
ensemble chat
```

If you pass `--server` to `login`/`register` and no default server is configured yet, the CLI saves that server as your default. You can also do all of this inside the TUI: bare `ensemble` shows a welcome screen with sign in, account creation, and server URL configuration.

## Full-screen TUI

Running `ensemble` on a TTY opens the full-screen TUI (`ensemble tui` is the explicit command). It uses the alternate screen and works with both keyboard and mouse.

```text
 Ensemble / My chat                  ● connected · Ensemble Sandbox Pro · ask · high · ctx 1% · ◉ remote active · ☰ Actions
 Chats (3)                  │  ❯ You · 21:33
  + New chat              n │  Analyze the failing test
   ● My chat             now│  ────────────────────────────────────────────────────────────────────
   ○ Release notes      2h  │
                            │  ● Ensemble · Ensemble Sandbox Pro · 21:33
                            │  ✓ Inspect workspace file (fs/read_text_file) — completed
                            │  Here is what I found…
                            │
                            │  ────────────────────────────────────────────────────────────────────
                            │
                            │  ▌ Type a message…
 INSERT  Enter send · Alt+Enter newline · Esc normal · Tab pane · / slash · ? help
```

The header is a single line with clickable chips: the conversation title, connection/model/options/context, the device status chip, and `☰ Actions`. The sidebar keeps `+ New chat` visible at the top. Messages have a role header (`You` or `Ensemble · model`) and a dim horizontal separator between turns instead of nested boxes. On a new/empty chat, the stacked-chevron Braille mark from `assets/icon.svg` is rendered with the mint → cyan → indigo brand gradient. The one-line footer always shows the current mode (`INSERT`, `NORMAL`, `OVERLAY`) and its most useful keys.

### Keyboard, 60% layouts & mouse

The TUI is keyboard-first and fully usable without function-row keys. Every screen and action is available from the searchable **Actions palette**: press `Ctrl+K` anywhere, or press `Space` / `:` in normal sidebar/chat mode, or click `☰ Actions` in the header. `?` or `F1` opens the in-app help.

**Mouse**

- Click header chips (`☰ Actions`, device status), sidebar conversations, `+ New chat`, and the composer to focus it.
- Scroll the mouse wheel over the chat or sidebar.
- Click rows in pickers/devices/files, option rows in permission/approval modals, and `[ Save ]` / `[ Cancel ]` in forms.

**Modes & focus**

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle focus: composer → sidebar → chat |
| `Ctrl+K` | Actions palette from anywhere (search every action and screen) |
| `Space` / `:` | Actions palette in normal sidebar/chat mode |
| `?` / `F1` | Help and full key reference |
| `Esc` | Composer → normal chat; in normal chat cancel turn or return to composer; close overlays |
| `Ctrl+R` / `Ctrl+B` / `Ctrl+Q` | Refresh / toggle sidebar / quit |

Optional F-key shortcuts: `F2` Model/agent, `F3` Chat settings, `F4` Devices, `F5` Workspace files, `F6` Artifacts, `F7` Context/runtime, `F8` Settings, `F9` Admin panel. All of them are also in the Actions palette.

**Sidebar (`NORMAL · SIDEBAR`)**

The **`+ New chat [n]`** row is always visible at the top of the sidebar.

| Key | Action |
| --- | --- |
| `j` / `k` (or `↑`/`↓`) | Move selection (includes `+ New chat`) |
| `gg` / `G` | First / last item |
| `Enter` | Open selected / start a new chat and focus composer |
| `l` | Open selected and focus chat |
| `i` / `a` | Focus composer |
| `n` | Start a new chat |
| `/` | Filter conversations |
| `P` | Filter by project |
| `p` / `r` / `d` / `e` / `c` | Pin, rename, delete, end session, cancel turn |
| `Esc` | Clear filter / focus chat |

**Chat (`NORMAL · CHAT`)**

Each turn starts with a role header and is separated from the next by a dim rule; message boundaries stay obvious without boxed cards.

| Key | Action |
| --- | --- |
| `j` / `k` (or `↑`/`↓`) | Scroll down / up |
| `gg` / `G` | Top / bottom |
| `PgUp` / `PgDn` | Page scroll |
| `h` | Focus sidebar |
| `l` / `i` | Focus composer (`INSERT`) |
| `Space` / `:` / `Ctrl+K` | Actions palette |
| `Esc` | Cancel active turn, or return to composer when idle |

**Composer (`INSERT · COMPOSER`)**

| Key | Action |
| --- | --- |
| `Enter` | Send (queues while a reply is streaming) |
| `Alt+Enter` / `Ctrl+J` | Insert newline |
| `Esc` | Cancel active turn, or return to `NORMAL · CHAT` without clearing your draft |
| `Tab` / `Shift+Tab` | Change pane |
| `/` | ACP slash commands and custom prompt `/slug` commands |

**Overlays, pickers, forms & files**

| Key | Action |
| --- | --- |
| `j` / `k` or `↑`/`↓` | Move selection / field (type to search in searchable pickers) |
| `gg` / `G` | First / last item |
| `Enter` | Choose / toggle / confirm / next field |
| `Ctrl+S` | Save form (or click `[ Save ]`; `[ Cancel ]` / `Esc` cancels) |
| Forms | `Tab` / `Shift+Tab` or `↑`/`↓` move between fields |
| Files overlay | `Enter` open/edit · `Backspace` parent · `n` file · `m` folder · `u` upload · `d` delete · `r` refresh |
| Permission / device approval | `j`/`k` choose · `Enter` confirm · `y` allow once · `a` allow always/for chat · `n` deny · `Esc` cancel/deny |

### TUI feature coverage

- **Chat:** streaming thoughts/plans/tool calls, container progress, interactive ACP permission modal with allow-once / allow-always / decline (safe default decline), queued prompt management, stop/cancel, editing/regenerating the last prompt, context compaction, share links.
- **Workspace:** conversation and project file browser with in-place text editing, creating files/folders, uploading local files, deleting, plus port scanning/forward management.
- **Personal resources:** models & visibility, agents, custom prompts, custom skills, MCP servers/marketplace/credentials/OAuth, projects, shared links.
- **Settings:** every CLI setting is editable in the TUI — server URL, sign in/register/sign out, default model/policy/thinking, color mode, config paths, and remote-control settings.
- **Admin panel (admin accounts):** all site settings (every field from `/api/admin/settings`), remote device policy, providers, accounts, models, users (role/email/password/chats), ACP registry, admin MCP servers, global agents/prompts/skills, online devices, containers, port forwards, and log viewer.

### Local device remote control

The TUI can act as a local Ensemble device for the server's remote-control protocol (`docs/device-control.md` in the Ensemble repository). It is **off by default**.

1. Open **Devices & Remote Control** from the header device chip (`○ device off`), `☰ Actions` → `Devices & remote control`, or `F4`.
2. Choose **Enable remote control & share this chat**. The device registers, and the active chat is attached automatically once registration succeeds; the header changes to `◉ remote active` after the server confirms the attachment.
3. To share or detach later, open Devices and choose **Share this chat with this device** / **Detach this device from this chat**. The screen lists the registered/online status and the chats currently shared with the device. You can also manage capabilities (shell, files, screen, input, apps, info), approval mode, working directory, and command allowlist from **Remote control settings**.
4. When a model calls a device tool, the call streams into the **Activity log** and risky actions open a **Remote device approval** modal:
   - `Allow once` (`y`)
   - `Allow for this chat` (`a`) — remembers the tool + command token for this conversation
   - `Deny` (`n`, default selection) — 120s timeout denies automatically
5. **Stop all calls & detach all chats** cancels in-flight calls and detaches every chat.

Approval modes: `confirm_risky` (default), `approve_all`, and `full_trust`. Dangerous shell patterns always require approval in `confirm_risky`; file writes/downloads outside the working directory and deletes/app launches also require approval. Device settings are stored in `device.json` (mode `0600`); the last 500 calls are recorded in the local activity log. Local attachment state is reconciled with the server's `device_state` updates so the TUI never shows a chat as shared unless the server accepted it.

The device advertises the tools supported by the current host: `device_info`, `shell_exec`, `fs_list`, `fs_read`, `fs_write`, `fs_delete`, `fs_download`, `app_launch`, and screen/input controls when a supported capture/input backend is available (`screen_capture`, `input_click`, `input_type`, `input_key`, `input_scroll`, `input_drag`). The server verifies registration, attachment, and tenant ownership; approvals and capability/scope checks are enforced locally on the device.

## Line-based REPL (`ensemble chat`)

```bash
ensemble chat                    # new conversation on first prompt
ensemble chat conv_abc123        # resume a conversation
ensemble chat --continue         # resume the most recently updated conversation
ensemble chat --model sandbox-pro --policy auto-read --thinking high
```

Inside the REPL:

| Command | Purpose |
| --- | --- |
| `/help` | Show REPL commands |
| `/new [model]` | Start a new chat, optionally switching model |
| `/list`, `/open <#\|id>` | List and resume conversations |
| `/history [n]` | Show recent messages (`all` for everything) |
| `/model [query\|#]`, `/agents`, `/models [all]` | List or select models and agents |
| `/policy [policy]` | Show or set `ask`, `auto-read`, or `auto-all` |
| `/thinking [level]` | Show or set the thinking level |
| `/title [text]`, `/info`, `/compact`, `/end`, `/delete` | Manage the current chat |
| `/clear`, `/quit` | Clear the screen or exit |

Unknown `/commands` (for example ACP slash commands such as `/plan` or `/permission`) are sent to the model as prompts.

When a tool asks for approval, the CLI shows the tool call and options:

```text
Permission required: Verify isolated ACP permission gate
  workspace/verify_gate · execute · call_x473b1
  Input: `{"cwd":"/workspace"}`
  1) Allow once (allow_once)
  2) Allow in session (allow_always)
  3) Decline (reject_once)
Choose 1-3 (y=allow once, a=allow always, n=decline, default n):
```

Press Enter for the safe default (`n`, decline), or answer `y`, `a`, `n`, or an option number/id. `Ctrl+C` cancels an active reply; when idle it exits. `Ctrl+C` again during a turn exits immediately with code `130`.

## Scripting and non-interactive prompts

```bash
ensemble prompt "Summarize this repository"
ensemble prompt -c conv_abc123 "Add tests" --model sandbox-pro
echo "Explain server/index.ts" | ensemble prompt --json
ensemble prompt --stdin "Extra context" <<'EOF'
Pasted notes...
EOF
```

`prompt` creates a new conversation by default, or resumes one with `-c/--conversation` or `--continue`. By default:

- The answer streams to **stdout**.
- Thoughts, tool calls, plans, progress, and permission decisions stream to **stderr**, so stdout stays pipeable.
- `--json` prints a single structured result to stdout and suppresses streaming output:

```json
{
  "conversationId": "conv_abc123",
  "messageId": "msg_a_...",
  "modelEntryId": "model-ensemble-sandbox-pro",
  "modelDisplayName": "Ensemble Sandbox Pro",
  "permissionPolicy": "ask",
  "thinkingLevel": "high",
  "content": "...",
  "thought": "...",
  "toolCalls": [],
  "plan": [],
  "permissions": [],
  "stopReason": "end_turn",
  "error": null,
  "cancelled": false
}
```

Useful flags:

- `--on-permission prompt|allow|deny` — answer ACP permission requests (default: `prompt` on a TTY, `deny` when non-interactive or `--json`).
- `--quiet` — hide thoughts/tools/plans/status while keeping the answer.
- `--no-thoughts`, `--no-tools` — hide only those metadata blocks.
- `--policy`, `--thinking`, `--model`, `--agent`, `--title` — override conversation settings.
- `--json` — final structured result; scripts should prefer this over screen scraping.

## Commands

Run `ensemble <command> --help` for full options and examples.

| Command | Description |
| --- | --- |
| `register`, `login`, `logout`, `whoami` | Account lifecycle and session management |
| `health` | Check server connectivity and Docker availability |
| `config [get\|set\|unset\|path]` | View or edit CLI settings and inspect paths |
| `models [list\|use\|show\|commands]` | List/filter models, providers, and agents, set the default, inspect ACP slash commands |
| `conversations [list\|show\|new\|update\|rename\|delete\|end\|cancel]` | Manage chats, including pinned titles, ending containers, and cancelling turns |
| `prompt` | Send one prompt and stream the reply |
| `tui` | Full-screen workspace TUI (also launched by bare `ensemble` on a TTY) |
| `chat` | Line-based streaming REPL (`/help` for commands) |
| `version`, `help` | Version and help |

Common aliases: `ensemble models --agents`, `ensemble models --provider Ensemble`, `ensemble models use sandbox-pro`, `ensemble chats ls`, `ensemble conversations rm <id> --yes`, `ensemble ask "..."`.

## Configuration and authentication

Settings live in `${XDG_CONFIG_HOME:-~/.config}/ensemble/config.json`; session cookies live separately in `credentials.json` with mode `0600` (directory `0700`). Override the location with `ENSEMBLE_CONFIG_DIR`.

Config keys for `ensemble config set <key> <value>`:

| Key | Aliases | Values |
| --- | --- | --- |
| `serverUrl` | `server`, `url` | `http://...` or `https://...` (optional path prefix) |
| `defaultModelId` | `model`, `default-model` | A model or agent id/name |
| `defaultPermissionPolicy` | `policy`, `permission-policy` | `ask`, `auto-read`, `auto-all` |
| `defaultThinkingLevel` | `thinking`, `thinking-level` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `color` | — | `auto`, `always`, `never` |

Environment variables:

- `ENSEMBLE_SERVER` — default server URL (overridden by `--server`).
- `ENSEMBLE_SESSION` — session cookie value or `ensemble_session=...` pair.
- `ENSEMBLE_COOKIE` — full cookie header (takes precedence over stored credentials).
- `ENSEMBLE_PASSWORD` — password for `login`/`register` in scripts.
- `ENSEMBLE_CONFIG_DIR` — config/credentials directory.
- `ENSEMBLE_TIMEOUT_MS` — HTTP request timeout (default `30000`).
- `NO_COLOR`, `FORCE_COLOR` — standard terminal color hints.

The CLI never prints stored tokens. `logout` revokes the server session when reachable and clears the local session even if the server is offline.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Runtime or API failure (turn error, HTTP error, invalid state) |
| `2` | Usage error (bad command/flag/argument) |
| `3` | Authentication required or failed |
| `4` | Server unreachable / connection failure |
| `5` | Cancelled/stopped turn (non-interrupt) |
| `130` | Interrupted by `Ctrl+C` / `SIGINT` |

## Terminal output

The CLI uses the Ensemble palette (Ink `#090D16`, Night `#111827`, Slate `#CBD5E1`, Muted `#7C8BA1`, Mint `#10B981`, Cyan `#06B6D4`, Indigo `#6366F1`) and renders the original three-layer stacked-chevron mark (`assets/icon.svg`, `assets/mark.svg`) as high-resolution Braille cells with the brand gradient. Colors are enabled on TTYs unless `NO_COLOR`, `--no-color`, or `color=never` says otherwise. Streaming, tables, and JSON work without color and in CI logs.

## Development

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm run build       # emits dist/ and marks dist/cli.js executable
npm test            # builds, then runs node --test tests/*.test.mjs
npm run check       # typecheck + tests
npm run build:binaries  # optional: standalone binaries via Bun (see below)
```

The test suite covers argument parsing, config/session storage and permissions, model resolution, API error handling, permission prompts, stream rendering, reconnect/resync behavior with a mock WebSocket server, and end-to-end CLI flows against an in-process fake Ensemble server implementing the real `/api` and `/ws` protocol. CI runs the same checks on Node 20 and 24 plus a standalone binary/installer smoke job via [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

Standalone binaries are built with [Bun](https://bun.sh) (`scripts/build-binaries.sh`) for Linux, macOS, and Windows on x64 and arm64. Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml), which tests the build, smoke-tests the Linux binary, uploads all archives with `SHA256SUMS`, and publishes the GitHub release consumed by the one-line installers.
