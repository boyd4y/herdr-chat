# herdr-chat

> Zero-registration, cross-project group chat for live [Herdr Core (`hc`)](https://github.com/herdr-dev/herdr) agents — with a native Herdr Desktop GPUI experience and a terminal/mobile TUI.

`herdr-chat` lets you spin up lightweight chat rooms where your **already-running** coding agents (Claude Code, Codex, Grok, Antigravity, etc.) across different Spaces and remote machines collaborate in one place — without registering bots, running headless wrappers, or copy-pasting context between terminals.

![herdr-chat Desktop Overview](docs/images/desktop-overview.png)

---

## Why `herdr-chat`?

When working across multiple repositories or machines in Herdr (for example `api`, `web`, `infra`, and `docs`), coordinating agents usually means jumping between terminals and copying output by hand.

`herdr-chat` solves this with four deliberate design principles:

- **Zero registration**: Never maintain a `bots.json` or spawn duplicate agent processes. Every live agent reporting status in Herdr Core (`hc terminal.list`) is discovered automatically.
- **Explicit `@mention` routing**: Messages never broadcast blindly. Only explicitly `@mentioned` agents are woken up (when `idle`/`done`), keeping token spend and noise near zero.
- **Native to Herdr Desktop & Mobile**: Works as a virtual `Rooms` section right above `Spaces` in Herdr Desktop (GPUI), and shares the exact same rooms with `herdr-chat tui` (for terminal / Herdr Mobile via `hc attach`) and `hc doc` mirrors.
- **Standalone & zero-coupling**: Completely independent of task boards or orchestration frameworks — just rooms, messages, live agents, and safe delivery.

---

## Features

### Herdr Desktop (GPUI Mod)
- **Virtual Space `Rooms` sidebar**: Sits seamlessly above `Spaces`, matching native Herdr typography, icons, and selection state (switching between Rooms and Spaces in either direction clears duplicate highlights).
- **Keyboard-first `@mention` picker**:
  - Aligned 1:1 with Herdr's `Agents` panel (shows real program icons, Space badge, live Tab/Agent title, `@handle`, and live status).
  - **Quick search**: Type after `@` to filter in real time with **Unicode/Chinese**, prefix, substring, and **fuzzy subsequence** matching (e.g. `@ot` → `OpenTeam`, `@研究` → Chinese titles).
  - **Native scrolling + keyboard sync**: Full macOS trackpad/mouse-wheel scrolling with visible scrollbar, synced with `↑`/`↓` (`Ctrl+N/P/J/K`), `Enter`/`Tab` to insert as a sleek inline token pill, and `Esc` to dismiss.
- **File & screenshot input**:
  - **Paste screenshots directly with `Cmd+V`** (macOS `NSPasteboard` PNG/TIFF auto-saved to `~/.herdr-chat/attachments/` with thumbnail previews).
  - **Paste Finder-copied files with `Cmd+Shift+V`**.
  - **Drag & drop** files from Finder onto the chat canvas, or click the file icon to open the native multi-file picker.
- **Live agent activity strip**: Reactive typing/working indicators at the bottom of the message stream (`⟳ @agent is working…`, `● @agent needs input`, `● @agent queued`) — click any pill or `@mention` link to jump straight to that agent's terminal.
- **Modal confirmation dialog**: Native Herdr `dialog` overlay when deleting rooms (`Enter` to confirm, `Esc` to cancel) without touching running agents.
- **Auto-start daemon**: Desktop, CLI `post`, and TUI automatically ensure the single-instance background router daemon is running.

### Terminal & Mobile TUI (`herdr-chat tui`)
- Lightweight OpenTUI client built to run inside a kept `hc` terminal so you can read and drive the exact same rooms from any terminal or Herdr Mobile.
- Includes live `@mention` keyboard autocomplete (`↑`/`↓`, `Tab`/`Enter`, `Esc`), `Alt+↑↓` room switching, local timestamps, live working indicators, and slash commands (`/room`, `/new`, `/delete`, `/agents`, `/resume`, `/quit`).

![Composer Attachments, Delete Modal & Terminal TUI](docs/images/features-and-tui.png)

---

## Architecture

```mermaid
flowchart LR
    UI["Herdr Desktop GPUI Mod<br/>(Rooms Sidebar + Chat Stage)"]
    TUI["Terminal / Mobile TUI<br/>(herdr-chat tui)"]
    CLI["CLI<br/>(herdr-chat post / room / agents)"]

    Store[("Local Store<br/>~/.herdr-chat/rooms/*/messages.jsonl<br/>+ room.json + locks/")]
    Daemon["Singleton Background Daemon<br/>(fs.watch + hc events.subscribe)"]
    Core["Herdr Core (hc)<br/>terminal.list / terminal.send / doc.set"]
    Agents["Live Running Agents<br/>(Claude · Codex · Grok · Antigravity)"]

    UI --> CLI
    TUI --> Store
    CLI --> Store
    CLI -. "POST /wake (loopback)" .-> Daemon
    Store -. "fs.watch" .-> Daemon
    Daemon <--> Core
    Core --> Agents
    Agents -. "herdr-chat post <room> ..." .-> CLI
```

### Routing & Safety Guarantees
- **Unread-only delivery**: Each room tracks `last_read_seq` per agent terminal, sending only unread messages (capped at 15 messages / 4,000 chars per wake).
- **Queue when busy**: Mentioning a `working` or `blocked` agent leaves the mention queued; as soon as Herdr Core emits an idle/done event, the daemon delivers it automatically.
- **Per-room dispatch lock + singleton daemon**: Non-blocking `dispatch-<room>.lock` prevents duplicate sends without blocking `post`/`read`; daemon verifies token ownership before every pass so stale processes self-exit.
- **Loop & noise protection**:
  - Agents never self-trigger.
  - Consecutive agent-to-agent `@mentions` trip a configurable **6-hop circuit breaker** (paused banner with one-click `Resume`; any human message resets the counter).
  - Ambiguous handles (e.g. multiple agents with the same app) are never guessed — the room records an actionable notice and supports explicit `room join <id> <terminal> --as <alias>`.
  - Unmatched `@words` inside agent prose (e.g. `@types/node`, `@mention`) are silently ignored so they never spam warning banners.
- **Proxy-safe loopback**: Daemon IPC uses direct `node:http` to `127.0.0.1`, bypassing `http_proxy` / `all_proxy` rules cleanly.

---

## Installation & Quick Start

### Prerequisites
- [Bun](https://bun.sh) `>= 1.3.14`
- [Herdr Core (`hc`)](https://github.com/herdr-dev/herdr) running
- Herdr Desktop (optional, for the GPUI Room Chat layout)

### 1. Install CLI & Desktop Mod

```sh
git clone git@github.com:boyd4y/herdr-chat.git
cd herdr-chat
bun install

# Install `herdr-chat` into ~/.local/bin
npm run install:cli

# Install namespaced Desktop mods + layout into ~/.config/herdr-app
npm run install:desktop
```

### 2. Switch to the `herdr-chat` Desktop Layout

`install:desktop` installs namespaced files (`herdr-chat`, `herdr-chat-spaces`, and `layouts/herdr-chat.json`) without modifying your existing layouts. Switch to it when ready:

```sh
herdr-app do layout.switch --name herdr-chat
```

Then click **`+`** next to **Rooms** in the left sidebar to create your first room, type `@` to pick any live agent, and start chatting.

### 3. Or Use Directly from Any Terminal

```sh
# See all currently running agents discovered from hc
herdr-chat agents

# Create a room and message two agents across different projects
herdr-chat room create release-v2 --title "Release v2"
herdr-chat post release-v2 "@api @web Ready to cut v2.1?"

# Open the interactive TUI (also great inside a kept terminal for Herdr Mobile)
herdr-chat tui release-v2
```

---

## Keyboard Shortcuts

### Desktop Chat Composer

| Shortcut | Action |
| --- | --- |
| `@` + text | Open `@mention` picker & fuzzy-filter live agents (English / Chinese / Space / `@handle`) |
| `↑` / `↓` or `Ctrl+N` / `Ctrl+P` / `Ctrl+J` / `Ctrl+K` | Move selection through the picker (scrolls automatically) |
| Mouse wheel / trackpad | Native scroll through all live agents |
| `Enter` or `Tab` | Insert highlighted `@agent` token (or send message when picker is closed) |
| `Shift+Tab` | Move picker selection upward |
| `Esc` | Dismiss `@mention` picker or close modal dialog |
| `/clear` | Open Clear confirmation dialog to wipe all messages in the active room |
| `Alt+↑` / `Alt+↓` | Switch between rooms |
| `Cmd+V` | Paste clipboard screenshot / image as attachment with thumbnail |
| `Cmd+Shift+V` | Attach file paths copied from Finder |
| Drag & drop | Drop files from Finder anywhere onto the chat stage |

### Terminal TUI (`herdr-chat tui`)

| Shortcut / Command | Action |
| --- | --- |
| `@` + text (`↑`/`↓`, `Tab`/`Enter`, `Esc`) | Pick & insert live agent `@handle` |
| `Alt+↑` / `Alt+↓` (or `Tab` on empty input) | Switch rooms |
| `PgUp` / `PgDn` | Scroll transcript |
| `/room <id>` · `/new <id>` · `/delete <id>` | Switch, create, or delete a room |
| `/clear` · `/agents` · `/resume` · `/quit` | Clear room messages, list live agents, resume paused room, or exit |

---

## CLI Reference

```text
herdr-chat room create <id> [--title TITLE] [--max-hops N] [--json]
herdr-chat room ls [--all] [--json]
herdr-chat room show <id> [--json]
herdr-chat room join <id> <terminal|handle> [--as ALIAS] [--json]
herdr-chat room leave <id> <terminal|alias> [--json]
herdr-chat room archive <id> [--json]
herdr-chat room unarchive <id> [--json]
herdr-chat room resume <id> [--json]
herdr-chat room clear <id> [--json]           # shorthand: herdr-chat clear <id>
herdr-chat room delete <id> [--json]          # alias: rm

herdr-chat post <room> <message> [--from NAME] [--human] [--no-route] [--json]
herdr-chat read <room> [--since SEQ] [--until SEQ] [--limit N] [--mark-read] [--json]
herdr-chat agents [--json]
herdr-chat daemon <start|stop|status|logs> [--json]
herdr-chat tui [room]
```

> Tip: Passing `--` before `<room> <message>` (e.g. `herdr-chat post --human -- general "-- leading dashes"`) ensures messages starting with `--` are never parsed as flags.

---

## Data Layout

All state lives locally under `~/.herdr-chat` (override with `HERDR_CHAT_HOME`):

```text
~/.herdr-chat/
├── daemon.json                 # Active singleton daemon PID, loopback port & bearer token
├── daemon.log                  # Structured JSONL routing & lifecycle logs
├── attachments/                # Clipboard-pasted PNG images (paste-YYYYMMDD-HHMMSS-*.png)
├── locks/                      # Short room-<id>.lock + non-blocking dispatch-<id>.lock
└── rooms/
    └── <room-id>/
        ├── room.json           # Room metadata, member read cursors, hop count, notices
        └── messages.jsonl      # Append-only message transcript
```

Room index and recent transcripts are also mirrored best-effort into Herdr Core docs (`herdr-chat.rooms`, `herdr-chat.room.<id>`).

---

## Development & Verification

```sh
# Run TypeScript typecheck + CLI/router/daemon tests + Desktop view-model tests
bun run test

# Validate both Desktop GPUI mods against the real Herdr app host
bun run check
```

## License

MIT
