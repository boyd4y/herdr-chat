import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renameRoom,
  appendMessage, clearRoom, createRoom, deleteRoom, joinRoomMember, leaveRoomMember, listRooms, loadRoom,
  markHumanRead, parseCommandArgv, parseMentions, readMessages, resumeRoom, saveRoom, setRoomArchived, updateRoomConfig,
} from "../src/store.ts";

function withTempHome(run: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "herdr-chat-store-"));
  try { run(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

test("parseMentions extracts explicit @handles and ignores email addresses", () => {
  expect(parseMentions("hi @cc and @site, check user@example.com and @mac-mini/t4! @cc again.")).toEqual([
    "cc", "site", "mac-mini/t4",
  ]);
  expect(parseMentions("中文前面@grok帮看下，还有@site。")).toEqual(["grok", "site"]);
  expect(parseMentions("no mentions here, email a.b@corp.io")).toEqual([]);
});

test("room CRUD, message appending, unread tracking, and archive lifecycle", () => withTempHome(home => {
  const created = createRoom("ccremote-site", { title: "Release Sync", home });
  expect(created.id).toBe("ccremote-site");
  expect(created.max_hops).toBe(6);

  const m1 = appendMessage("ccremote-site", { text: "@cc @site align URL", from: "you", fromType: "human", home });
  expect(m1.message.seq).toBe(1);
  expect(m1.message.mentions).toEqual(["cc", "site"]);
  expect(m1.room.human_read_seq).toBe(1);

  const m2 = appendMessage("ccremote-site", { text: "Done on /download", from: "site", fromType: "agent", fromTerminal: "t-site", home });
  expect(m2.message.seq).toBe(2);
  expect(loadRoom("ccremote-site", home).human_read_seq).toBe(1);
  expect(markHumanRead("ccremote-site", undefined, home).human_read_seq).toBe(2);

  expect(readMessages("ccremote-site", { since: 1, home }).map(m => m.seq)).toEqual([2]);
  expect(readMessages("ccremote-site", { since: 0, until: 1, home }).map(m => m.seq)).toEqual([1]);

  joinRoomMember("ccremote-site", "t-cc", "cc", { home });
  expect(loadRoom("ccremote-site", home).members["t-cc"]?.alias).toBe("cc");
  leaveRoomMember("ccremote-site", "cc", home);
  expect(loadRoom("ccremote-site", home).members["t-cc"]).toBeUndefined();

  setRoomArchived("ccremote-site", true, home);
  expect(listRooms({ home })).toHaveLength(0);
  expect(listRooms({ includeArchived: true, home })).toHaveLength(1);

  expect(deleteRoom("ccremote-site", home)).toEqual({ id: "ccremote-site", deleted: true });
  expect(listRooms({ includeArchived: true, home })).toHaveLength(0);
  expect(() => loadRoom("ccremote-site", home)).toThrow(/not found/);
}));

test("consecutive agent-to-agent @mentions trip hop limit and human message resets it", () => withTempHome(home => {
  createRoom("loop-test", { maxHops: 2, home });
  appendMessage("loop-test", { text: "@a start", from: "you", fromType: "human", home });
  expect(loadRoom("loop-test", home).hop_count).toBe(0);

  appendMessage("loop-test", { text: "@b hop 1", from: "a", fromType: "agent", fromTerminal: "t-a", home });
  expect(loadRoom("loop-test", home).paused).toBe(false);

  appendMessage("loop-test", { text: "@a hop 2", from: "b", fromType: "agent", fromTerminal: "t-b", home });
  expect(loadRoom("loop-test", home).paused).toBe(false);

  // 3rd consecutive agent mention exceeds maxHops=2 -> pauses room!
  appendMessage("loop-test", { text: "@b hop 3", from: "a", fromType: "agent", fromTerminal: "t-a", home });
  const paused = loadRoom("loop-test", home);
  expect(paused.paused).toBe(true);
  expect(paused.pause_reason).toContain("2 consecutive agent hops");

  // Human message or resumeRoom clears pause & resets hop_count
  resumeRoom("loop-test", home);
  expect(loadRoom("loop-test", home).paused).toBe(false);
  expect(loadRoom("loop-test", home).hop_count).toBe(0);
}));

test("clearRoom removes messages, resets counters/notices, keeps pinned members, and drops dynamic members", () => withTempHome(home => {
  createRoom("clean-me", { title: "Clean Me", maxHops: 1, home });
  joinRoomMember("clean-me", "t-pin", "pinned-agent", { pinned: true, home });
  appendMessage("clean-me", { text: "hello", from: "you", fromType: "human", home });
  appendMessage("clean-me", { text: "@a hop1", from: "dyn", fromType: "agent", fromTerminal: "t-dyn", home });
  appendMessage("clean-me", { text: "@b hop2", from: "dyn", fromType: "agent", fromTerminal: "t-dyn", home });
  expect(loadRoom("clean-me", home).paused).toBe(true);
  expect(readMessages("clean-me", { home })).toHaveLength(3);

  const res = clearRoom("clean-me", home);
  expect(res.cleared_messages).toBe(3);
  expect(res.room.last_seq).toBe(0);
  expect(res.room.history_gen).toBe(1);
  expect(res.room.last_message_at).toBeNull();
  expect(res.room.human_read_seq).toBe(0);
  expect(res.room.hop_count).toBe(0);
  expect(res.room.paused).toBe(false);
  expect(res.room.notices).toEqual([]);
  expect(Object.keys(res.room.members)).toEqual(["t-pin"]);
  expect(res.room.members["t-pin"]?.last_read_seq).toBe(0);
  expect(readMessages("clean-me", { home })).toEqual([]);

  const fresh = appendMessage("clean-me", { text: "fresh start", from: "you", fromType: "human", home });
  expect(fresh.message.seq).toBe(1);
}));

test("renameRoom changes only the title and appendMessage records last_message_at", () => withTempHome(home => {
  createRoom("ops", { home });
  const renamed = renameRoom("ops", "  Release   ops ", home);
  expect(renamed.id).toBe("ops");
  expect(renamed.title).toBe("Release ops");
  expect(() => renameRoom("ops", "   ", home)).toThrow("cannot be empty");
  const now = new Date("2026-12-08T06:00:00.000Z");
  appendMessage("ops", { text: "hi", from: "you", fromType: "human", home, now });
  expect(loadRoom("ops", home).last_message_at).toBe(now.toISOString());
}));

test("legacy rooms take last activity from their newest message, and renames never change it", () => withTempHome(home => {
  createRoom("legacy", { home, now: new Date("2026-12-08T01:00:00.000Z") });
  appendMessage("legacy", { text: "old", from: "you", fromType: "human", home, now: new Date("2026-12-08T04:00:00.000Z") });
  // Simulate a record written before last_message_at existed.
  const meta = join(home, "rooms", "legacy", "room.json");
  const raw = JSON.parse(readFileSync(meta, "utf8"));
  delete raw.last_message_at;
  writeFileSync(meta, JSON.stringify(raw));
  expect(loadRoom("legacy", home).last_message_at).toBe("2026-12-08T04:00:00.000Z");
  expect(listRooms({ home }).find(r => r.id === "legacy")?.last_message_at).toBe("2026-12-08T04:00:00.000Z");
  const renamed = renameRoom("legacy", "Legacy room", home, new Date("2026-12-08T06:00:00.000Z"));
  expect(renamed.last_message_at).toBe("2026-12-08T04:00:00.000Z");
  expect(loadRoom("legacy", home).last_message_at).toBe("2026-12-08T04:00:00.000Z");
  // An empty room has none; the UI then uses created_at.
  createRoom("empty", { home });
  expect(loadRoom("empty", home).last_message_at).toBeNull();
}));

test("builtin room config, parseCommandArgv, updateRoomConfig, and deleteRoom lifecycle", () => withTempHome(home => {
  expect(parseCommandArgv(`claude --model "sonnet 4"`)).toEqual(["claude", "--model", "sonnet 4"]);
  expect(parseCommandArgv(`custom --prefix "" --name " value "`)).toEqual(["custom", "--prefix", "", "--name", " value "]);
  expect(() => parseCommandArgv(`claude "unclosed`)).toThrow("Unclosed quote");

  const exactArgvRoom = createRoom("exact-argv", {
    mode: "builtin",
    builtinAgent: { argv: parseCommandArgv(`cli --prefix "" --name " value "`) },
    home,
  });
  expect(exactArgvRoom.builtin_agent?.argv).toEqual(["cli", "--prefix", "", "--name", " value "]);

  const room = createRoom("solo", {
    title: "Solo Dev",
    mode: "builtin",
    builtinAgent: { argv: ["codex", "--full-auto"], cwd: "/tmp/proj" },
    home,
  });
  expect(room.mode).toBe("builtin");
  const initialSessionId = room.builtin_agent?.session_id;
  expect(typeof initialSessionId).toBe("string");
  expect(initialSessionId!.length).toBeGreaterThan(0);
  expect(room.builtin_agent).toEqual({
    argv: ["codex", "--full-auto"],
    cwd: "/tmp/proj",
    alias: "codex",
    terminal: null,
    last_read_seq: 0,
    session_id: initialSessionId,
  });

  // Simulate an active spawned terminal.
  room.builtin_agent!.terminal = "t-solo";
  saveRoom(room, home);

  // Title-only edit keeps the running terminal and session_id alive.
  const titleOnly = updateRoomConfig("solo", { title: "Solo Renamed" }, home);
  expect(titleOnly.killTerminal).toBeNull();
  expect(titleOnly.room.builtin_agent?.terminal).toBe("t-solo");
  expect(titleOnly.room.builtin_agent?.session_id).toBe(initialSessionId);

  // Changing cwd alone preserves argv, rotates session_id, and requests killing old terminal.
  const cwdChange = updateRoomConfig("solo", { builtinAgent: { cwd: "/tmp/proj2" } }, home);
  expect(cwdChange.killTerminal).toBe("t-solo");
  expect(cwdChange.room.builtin_agent?.session_id).not.toBe(initialSessionId);
  expect(cwdChange.room.builtin_agent).toEqual({
    argv: ["codex", "--full-auto"],
    cwd: "/tmp/proj2",
    alias: "codex",
    terminal: null,
    last_read_seq: 0,
    session_id: cwdChange.room.builtin_agent!.session_id,
    ready: false,
    failed_seq: null,
  });

  // Switching builtin -> mention -> builtin generates a fresh non-reusable session_id.
  cwdChange.room.builtin_agent!.terminal = "t-solo-2";
  saveRoom(cwdChange.room, home);
  const toMention = updateRoomConfig("solo", { mode: "mention" }, home);
  expect(toMention.killTerminal).toBe("t-solo-2");
  expect(toMention.room.mode).toBe("mention");
  expect(toMention.room.builtin_agent).toBeNull();

  // Delete returns builtinTerminal when present.
  const backToBuiltin = updateRoomConfig("solo", { mode: "builtin", builtinAgent: { argv: ["claude"] } }, home);
  expect(backToBuiltin.room.builtin_agent?.session_id).not.toBe(initialSessionId);
  expect(backToBuiltin.room.builtin_agent?.session_id).not.toBe(cwdChange.room.builtin_agent?.session_id);
  backToBuiltin.room.builtin_agent!.terminal = "t-solo-3";
  saveRoom(backToBuiltin.room, home);
  expect(deleteRoom("solo", home)).toEqual({
    id: "solo",
    deleted: true,
    builtinTerminal: "t-solo-3",
    builtinTarget: {
      terminal: "t-solo-3",
      roomId: "solo",
      sessionId: backToBuiltin.room.builtin_agent!.session_id,
      legacyTerminal: null,
    },
  });
}));
