# herdr-chat

Zero-registration cross-project group chat for live Herdr Core (`hc`) agents.

- **Zero bot registration**: Any live agent running in Herdr (local or remote machines, Codex / Claude / Grok / Antigravity / etc.) is discovered dynamically from `hc terminal.list`.
- **Explicit `@mention` routing**: Messages only wake explicitly mentioned agents (when `idle`/`done`), with unread-only delivery, per-room dispatch locking, self-trigger prevention, and a 6-hop circuit breaker.
- **One core, dual UI**:
  - **Herdr Desktop**: Virtual Space `Rooms` in the left sidebar + full-stage GPUI chat ([desktop/mods/herdr-chat](desktop/mods/herdr-chat), [desktop/mods/herdr-chat-spaces](desktop/mods/herdr-chat-spaces), [desktop/layouts/herdr-chat.json](desktop/layouts/herdr-chat.json)).
    - Keyboard-first `@mention` picker aligned with Herdr's Agents panel (`↑`/`↓`, `Ctrl+N/P`, `Enter`/`Tab`, `Esc`, `Alt+↑↓` room switch)
    - Live typing/working status strip (`working` / `needs input` / `queued`)
    - Native file picker, drag-and-drop files, `Cmd+V` clipboard image paste, `Cmd+Shift+V` Finder file paste
    - Native modal confirmation dialog for room deletion
  - **Herdr Mobile / Terminal**: `herdr-chat tui` with keyboard `@mention` picking inside a kept terminal, plus `hc doc` mirroring (`herdr-chat.rooms`, `herdr-chat.room.<id>`).

## Quick Start

```sh
bun install
npm run install:cli
npm run install:desktop

# Switch to the namespaced Desktop layout when ready:
herdr-app do layout.switch --name herdr-chat

# Or use from any terminal (daemon auto-starts on post / Desktop / TUI):
herdr-chat room create general
herdr-chat agents
herdr-chat post general "@site align on release URL"
herdr-chat tui general
```

## Verification

```sh
bun run test
bun run check
```
