import { watch } from "node:fs";
import {
  BoxRenderable, InputRenderable, InputRenderableEvents, ScrollBoxRenderable, TextRenderable,
  createCliRenderer, fg, t, type KeyEvent,
} from "@opentui/core";
import { wakeDaemon } from "./daemon.ts";
import { discoverLiveAgents } from "./discovery.ts";
import { realHcClient } from "./hc.ts";
import { chatHome, roomsDir } from "./paths.ts";
import { appendMessage, createRoom, listRooms, markHumanRead, readMessages } from "./store.ts";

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
  const input = new InputRenderable(renderer, {
    width: "100%", flexShrink: 0, maxLength: 2000,
    placeholder: "Message #room (use @handle to mention a live agent; /room <id> to switch; /quit)",
    backgroundColor: "#1C1E24", focusedBackgroundColor: "#1C1E24", focusedTextColor: "#E7E9EF",
    placeholderColor: "#606678", cursorColor: "#6EA8FE",
  });
  const footer = new TextRenderable(renderer, {
    width: "100%", height: 1, flexShrink: 0, fg: "#606678",
    content: "Enter send · Tab next room · PgUp/PgDn scroll · /room <id> · /agents · /quit",
  });

  root.add(header);
  root.add(subheader);
  root.add(transcript);
  root.add(input);
  root.add(footer);
  renderer.root.add(root);

  const hc = realHcClient();
  let statusBanner = "";

  const clearTranscript = () => {
    for (const child of [...transcript.content.getChildren()]) {
      transcript.content.remove(child);
    }
  };

  const renderRoom = () => {
    rooms = listRooms({ home });
    const room = rooms.find(r => r.id === activeRoomId) ?? rooms[0];
    if (!room) return;
    activeRoomId = room.id;
    markHumanRead(room.id, undefined, home);

    const tabs = rooms.map(r => (r.id === room.id ? `[#${r.id}]` : `#${r.id}`)).join("  ");
    header.content = `herdr-chat  ·  ${tabs}`;
    const members = Object.values(room.members).map(m => `@${m.alias}`).join(" ");
    const pauseNote = room.paused ? `  ·  PAUSED (${room.pause_reason ?? "hop limit"})` : "";
    subheader.content = `${members || "No members yet — @mention any live agent"}${pauseNote}${statusBanner ? `  ·  ${statusBanner}` : ""}`;

    clearTranscript();
    const msgs = readMessages(room.id, { limit: 80, home });
    if (!msgs.length) {
      transcript.add(new TextRenderable(renderer, {
        width: "100%", flexShrink: 0, fg: "#606678",
        content: `No messages in #${room.id} yet. Mention any live agent (e.g. @cc, @site, @grok) to start.`,
      }));
    } else {
      for (const msg of msgs) {
        const hhmm = msg.time.slice(11, 16);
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

  input.on(InputRenderableEvents.ENTER, (raw: string) => {
    const text = raw.trim();
    input.value = "";
    statusBanner = "";
    if (!text) return;
    if (text === "/quit" || text === "/exit") {
      renderer.destroy();
      return;
    }
    if (text === "/agents") {
      try {
        const agents = discoverLiveAgents(hc.listTerminals());
        statusBanner = agents.length
          ? `Live: ${agents.map(a => `@${a.handle}(${a.status})`).join(", ")}`
          : "No live agents detected in hc";
      } catch {
        statusBanner = "Could not query hc";
      }
      renderRoom();
      return;
    }
    if (text.startsWith("/room ")) {
      const target = text.slice(6).trim();
      if (target) {
        if (!rooms.some(r => r.id === target)) {
          try { createRoom(target, { home }); } catch (err) { statusBanner = String(err); }
        }
        activeRoomId = target;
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
    if (key.name === "tab" && rooms.length > 1) {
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
