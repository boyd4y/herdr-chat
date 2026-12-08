import { watch } from "node:fs";
import {
  BoxRenderable, InputRenderable, InputRenderableEvents, ScrollBoxRenderable, TextRenderable,
  createCliRenderer, fg, t, type KeyEvent,
} from "@opentui/core";
import { daemonStatus, startDaemon, wakeDaemon } from "./daemon.ts";
import { discoverLiveAgents } from "./discovery.ts";
import { realHcClient } from "./hc.ts";
import { chatHome, roomsDir } from "./paths.ts";
import { deleteRoomDoc, syncRoomDoc, syncRoomsIndexDoc } from "./router.ts";
import {
  appendMessage, clearRoom, createRoom, deleteRoom, listRooms, markHumanRead, readMessages, resumeRoom,
} from "./store.ts";
import type { LiveAgent } from "./types.ts";

export function tuiMentionQuery(value: string): { query: string; start: number } | null {
  const match = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9._/-]{0,32})$/.exec(value);
  if (!match) return null;
  const query = (match[1] ?? "").toLowerCase();
  return { query, start: value.length - query.length - 1 };
}

export function tuiFilterAgents(agents: LiveAgent[], query: string): LiveAgent[] {
  const q = query.trim().toLowerCase();
  const rank = (s: string) => s === "idle" || s === "done" ? 0 : s === "working" ? 1 : s === "blocked" ? 2 : 3;
  return agents
    .filter(a => !q ||
      a.handle.toLowerCase().includes(q) ||
      a.app.toLowerCase().includes(q) ||
      (a.spaceName ?? "").toLowerCase().includes(q) ||
      a.terminal.toLowerCase().includes(q))
    .sort((a, b) => rank(a.status) - rank(b.status) || a.handle.localeCompare(b.handle));
}

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Lightweight OpenTUI client designed to run inside a kept Herdr Core terminal,
 * giving Herdr Mobile instant read/write access to the exact same rooms as Desktop.
 */
export async function runChatTui(initialRoom?: string, home = chatHome()): Promise<void> {
  let rooms = listRooms({ home });
  if (!rooms.length) {
    createRoom(initialRoom || "general", { title: initialRoom || "general", home });
    rooms = listRooms({ home });
  }
  let activeRoomId = (initialRoom && rooms.some(r => r.id === initialRoom) ? initialRoom : rooms[0]!.id);

  // Best-effort ensure background router daemon is alive so queued mentions deliver automatically.
  try {
    const st = await daemonStatus(home);
    if (st.state !== "running") void startDaemon(home).catch(() => {});
  } catch { /* best-effort */ }

  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    externalOutputMode: "passthrough",
    consoleMode: "disabled",
    exitOnCtrlC: true,
    exitSignals: ["SIGTERM", "SIGHUP"],
    useMouse: true,
  });

  const root = new BoxRenderable(renderer, {
    width: "100%", height: "100%", flexDirection: "column", backgroundColor: "#111215", paddingX: 1,
  });
  const header = new TextRenderable(renderer, {
    width: "100%", height: 1, flexShrink: 0, fg: "#6EA8FE", content: "",
  });
  const subheader = new TextRenderable(renderer, {
    width: "100%", height: 1, flexShrink: 0, fg: "#8B91A3", content: "",
  });
  const transcript = new ScrollBoxRenderable(renderer, {
    width: "100%", flexGrow: 1, minHeight: 0, scrollY: true, stickyScroll: true, stickyStart: "bottom",
    contentOptions: { flexDirection: "column", width: "100%", paddingY: 1, gap: 1 },
  });
  const mentionBar = new TextRenderable(renderer, {
    width: "100%", height: 1, flexShrink: 0, fg: "#9BC2FF", content: "",
  });
  const input = new InputRenderable(renderer, {
    width: "100%", flexShrink: 0, maxLength: 2000,
    placeholder: "Message #room… type @ to pick live agent (↑↓/Tab/Enter) · /room · /agents · /quit",
    backgroundColor: "#1C1E24", focusedBackgroundColor: "#1C1E24", focusedTextColor: "#E7E9EF",
    placeholderColor: "#606678", cursorColor: "#6EA8FE",
  });
  const footer = new TextRenderable(renderer, {
    width: "100%", height: 1, flexShrink: 0, fg: "#606678",
    content: "Type @ to pick agent (↑↓/Tab) · Enter send · Alt+↑↓ switch room · /clear · /new · /delete · /quit",
  });

  root.add(header);
  root.add(subheader);
  root.add(transcript);
  root.add(mentionBar);
  root.add(input);
  root.add(footer);
  renderer.root.add(root);

  const hc = realHcClient();
  let statusBanner = "";
  let cachedAgents: LiveAgent[] = [];
  let mentionQuery: { query: string; start: number } | null = null;
  let mentionCandidates: LiveAgent[] = [];
  let mentionIndex = 0;

  const refreshAgents = () => {
    try {
      cachedAgents = discoverLiveAgents(hc.listTerminals());
    } catch {
      // Keep last known agents if hc briefly unavailable.
    }
  };

  const updateMentionState = (val: string) => {
    const next = tuiMentionQuery(val);
    if (!next) {
      mentionQuery = null;
      mentionCandidates = [];
      mentionIndex = 0;
      mentionBar.content = "";
      return;
    }
    if (!mentionQuery) refreshAgents();
    if (next.query !== mentionQuery?.query) mentionIndex = 0;
    mentionQuery = next;
    mentionCandidates = tuiFilterAgents(cachedAgents, next.query);
    if (mentionCandidates.length && mentionIndex >= mentionCandidates.length) {
      mentionIndex = mentionCandidates.length - 1;
    }
    renderMentionBar();
  };

  const renderMentionBar = () => {
    if (!mentionQuery || !mentionCandidates.length) {
      mentionBar.content = mentionQuery ? `No live agent matching @${mentionQuery.query}` : "";
      return;
    }
    const maxShow = 5;
    const start = Math.max(0, Math.min(mentionIndex - 2, mentionCandidates.length - maxShow));
    const slice = mentionCandidates.slice(start, start + maxShow);
    const items = slice.map((a, i) => {
      const idx = start + i;
      const label = `@${a.handle}(${a.status})`;
      return idx === mentionIndex ? `[${label}]` : label;
    }).join("  ");
    mentionBar.content = `@ ${mentionIndex + 1}/${mentionCandidates.length}: ${items}  (↑↓ move · Tab/↵ insert · Esc close)`;
  };

  const applySelectedMention = (): boolean => {
    if (!mentionQuery || !mentionCandidates.length) return false;
    const picked = mentionCandidates[mentionIndex];
    if (!picked) return false;
    const current = input.value;
    input.value = `${current.slice(0, mentionQuery.start)}@${picked.handle} `;
    mentionQuery = null;
    mentionCandidates = [];
    mentionIndex = 0;
    mentionBar.content = "";
    renderer.requestRender();
    return true;
  };

  const clearTranscript = () => {
    for (const child of [...transcript.content.getChildren()]) {
      transcript.content.remove(child);
    }
  };

  const renderRoom = () => {
    rooms = listRooms({ home });
    if (!rooms.length) {
      createRoom("general", { title: "general", home });
      rooms = listRooms({ home });
    }
    const room = rooms.find(r => r.id === activeRoomId) ?? rooms[0]!;
    activeRoomId = room.id;
    markHumanRead(room.id, undefined, home);
    refreshAgents();
    const byTerm = new Map(cachedAgents.map(a => [a.terminal, a]));

    const tabs = rooms.map(r => (r.id === room.id ? `[#${r.id}]` : `#${r.id}`)).join("  ");
    header.content = `herdr-chat  ·  ${tabs}`;
    const members = Object.values(room.members).map(m => {
      const live = byTerm.get(m.terminal);
      const st = live?.status === "working" ? "⟳" : live?.status === "blocked" ? "!" : "";
      return `@${m.alias}${st}`;
    }).join(" ");
    const pauseNote = room.paused ? `  ·  PAUSED (${room.pause_reason ?? "hop limit"})` : "";
    const workingSignals = Object.values(room.members)
      .filter(m => m.pending_reply && byTerm.get(m.terminal)?.status === "working")
      .map(m => `@${m.alias} working…`)
      .join(", ");
    subheader.content = [
      members || "No members yet — type @ to mention any live agent",
      workingSignals || null,
      pauseNote.trim() || null,
      statusBanner || null,
    ].filter(Boolean).join("  ·  ");

    clearTranscript();
    const msgs = readMessages(room.id, { limit: 80, home });
    if (!msgs.length) {
      transcript.add(new TextRenderable(renderer, {
        width: "100%", flexShrink: 0, fg: "#606678",
        content: `No messages in #${room.id} yet. Type @ to pick any live agent.`,
      }));
    } else {
      for (const msg of msgs) {
        const hhmm = formatLocalTime(msg.time);
        const color = msg.from_type === "human" ? "#E7E9EF" : "#6EA8FE";
        const sender = msg.from_type === "human" ? "you" : `@${msg.from}`;
        transcript.add(new TextRenderable(renderer, {
          width: "100%", flexShrink: 0, wrapMode: "word",
          content: t`${fg("#606678")(hhmm)} ${fg(color)(sender)}: ${fg("#D6DAE6")(msg.text)}`,
        }));
      }
    }
    renderer.requestRender();
  };

  input.on(InputRenderableEvents.INPUT, (val: string) => {
    updateMentionState(val);
    renderer.requestRender();
  });

  input.on(InputRenderableEvents.ENTER, (raw: string) => {
    if (applySelectedMention()) return;
    const text = raw.trim();
    input.value = "";
    statusBanner = "";
    mentionQuery = null;
    mentionCandidates = [];
    mentionBar.content = "";
    if (!text) return;
    if (text === "/quit" || text === "/exit") {
      renderer.destroy();
      return;
    }
    if (text === "/agents") {
      refreshAgents();
      statusBanner = cachedAgents.length
        ? `Live: ${cachedAgents.map(a => `@${a.handle}(${a.status})`).join(", ")}`
        : "No live agents detected in hc";
      renderRoom();
      return;
    }
    if (text === "/resume") {
      try {
        resumeRoom(activeRoomId, home);
        void wakeDaemon(home);
        statusBanner = `Resumed #${activeRoomId}`;
      } catch (err) {
        statusBanner = err instanceof Error ? err.message : String(err);
      }
      renderRoom();
      return;
    }
    if (text === "/clear") {
      try {
        const res = clearRoom(activeRoomId, home);
        syncRoomDoc(res.room, hc, home);
        syncRoomsIndexDoc(hc, home);
        void wakeDaemon(home);
        statusBanner = `Cleared #${activeRoomId} (${res.cleared_messages} removed)`;
      } catch (err) {
        statusBanner = err instanceof Error ? err.message : String(err);
      }
      renderRoom();
      return;
    }
    if (text.startsWith("/room ") || text.startsWith("/new ")) {
      const target = text.slice(text.indexOf(" ") + 1).trim().toLowerCase().replace(/\s+/g, "-");
      if (target) {
        if (!rooms.some(r => r.id === target)) {
          try { createRoom(target, { home }); syncRoomsIndexDoc(hc, home); }
          catch (err) { statusBanner = err instanceof Error ? err.message : String(err); }
        }
        activeRoomId = target;
      }
      renderRoom();
      return;
    }
    if (text.startsWith("/delete ") || text.startsWith("/rm ")) {
      const target = text.slice(text.indexOf(" ") + 1).trim();
      if (target) {
        try {
          const removed = deleteRoom(target, home);
          deleteRoomDoc(removed.id, hc);
          syncRoomsIndexDoc(hc, home);
          statusBanner = `Deleted #${removed.id}`;
        } catch (err) {
          statusBanner = err instanceof Error ? err.message : String(err);
        }
      }
      renderRoom();
      return;
    }
    try {
      appendMessage(activeRoomId, { text, from: "you", fromType: "human", home });
      void wakeDaemon(home);
    } catch (err) {
      statusBanner = err instanceof Error ? err.message : String(err);
    }
    renderRoom();
  });

  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    if (mentionQuery && mentionCandidates.length > 0) {
      if (key.name === "down" || (key.ctrl && (key.name === "n" || key.name === "j"))) {
        key.preventDefault();
        mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
        renderMentionBar();
        renderer.requestRender();
        return;
      }
      if (key.name === "up" || (key.ctrl && (key.name === "p" || key.name === "k"))) {
        key.preventDefault();
        mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
        renderMentionBar();
        renderer.requestRender();
        return;
      }
      if (key.name === "tab") {
        key.preventDefault();
        applySelectedMention();
        return;
      }
      if (key.name === "escape") {
        key.preventDefault();
        mentionQuery = null;
        mentionCandidates = [];
        mentionIndex = 0;
        mentionBar.content = "";
        renderer.requestRender();
        return;
      }
    }
    if (((key.option || key.meta) && (key.name === "up" || key.name === "down")) && rooms.length > 1) {
      key.preventDefault();
      const idx = rooms.findIndex(r => r.id === activeRoomId);
      const delta = key.name === "down" ? 1 : -1;
      activeRoomId = rooms[(idx + delta + rooms.length) % rooms.length]!.id;
      renderRoom();
    } else if (key.name === "tab" && !input.value.trim() && rooms.length > 1) {
      key.preventDefault();
      const idx = rooms.findIndex(r => r.id === activeRoomId);
      activeRoomId = rooms[(idx + 1) % rooms.length]!.id;
      renderRoom();
    } else if (key.name === "pageup" || key.name === "pagedown") {
      key.preventDefault();
      transcript.scrollBy((key.name === "pageup" ? -1 : 1) * Math.max(transcript.viewport.height - 2, 1));
    }
  });

  const watcher = watch(roomsDir(home), { recursive: true }, () => renderRoom());
  input.focus();
  renderRoom();
  try {
    await renderer.closed;
  } finally {
    watcher.close();
    renderer.destroy();
  }
}
