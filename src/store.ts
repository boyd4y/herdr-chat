import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { atomicWrite, chatHome, roomDir, roomMessagesPath, roomMetaPath, roomsDir, withRoomLock } from "./paths.ts";
import type { BuiltinAgentConfig, BuiltinKillTarget, ChatMessage, RoomMemberState, RoomMode, RoomRecord, SenderType } from "./types.ts";

export const ROOM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const ALIAS_RE = /^[a-z0-9][a-z0-9._/-]{0,47}$/i;
export const DEFAULT_MAX_HOPS = 6;

export class ChatError extends Error {}

export function assertRoomId(id: string): string {
  const normalized = id.trim().toLowerCase();
  if (!ROOM_ID_RE.test(normalized)) {
    throw new ChatError(`Invalid room ID "${id}". Use lowercase letters, digits, ".", "_", or "-".`);
  }
  return normalized;
}

export function normalizeAlias(raw: string): string {
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
  if (!ALIAS_RE.test(cleaned)) {
    throw new ChatError(`Invalid alias "${raw}".`);
  }
  return cleaned;
}

/**
 * Extracts explicit @mentions from message text while ignoring email addresses
 * like user@example.com. Preserves first-seen order and normalizes to lowercase.
 */
export function parseMentions(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9._/-]{0,47})/g;
  for (const match of text.matchAll(re)) {
    const raw = match[1];
    if (!raw) continue;
    // Strip trailing sentence punctuation like "." or "," or ")"
    const handle = raw.replace(/[.,;:!?)]+$/, "").toLowerCase();
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    out.push(handle);
  }
  return out;
}

export function listRooms(options: { includeArchived?: boolean; home?: string } = {}): RoomRecord[] {
  const home = options.home ?? chatHome();
  const dir = roomsDir(home);
  if (!existsSync(dir)) return [];
  const rooms: RoomRecord[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = roomMetaPath(entry.name, home);
    if (!existsSync(metaPath)) continue;
    try {
      const record = withLastMessageAt(JSON.parse(readFileSync(metaPath, "utf8")) as RoomRecord, home);
      if (!options.includeArchived && record.archived) continue;
      rooms.push(record);
    } catch {
      // Skip corrupted directories without breaking the room list.
    }
  }
  return rooms.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
}

export function loadRoom(roomId: string, home = chatHome()): RoomRecord {
  const id = assertRoomId(roomId);
  const path = roomMetaPath(id, home);
  if (!existsSync(path)) throw new ChatError(`Room "${id}" not found`);
  return withLastMessageAt(JSON.parse(readFileSync(path, "utf8")) as RoomRecord, home);
}

/**
 * Rooms from before `last_message_at` was tracked get it from their newest
 * message (null when empty), so "last active" never falls back to
 * `updated_at`, which renames and deliveries also touch.
 */
function withLastMessageAt(room: RoomRecord, home: string): RoomRecord {
  if (room.last_message_at !== undefined) return room;
  room.last_message_at = null;
  try {
    const raw = readFileSync(roomMessagesPath(room.id, home), "utf8").trimEnd();
    const last = raw.slice(raw.lastIndexOf("\n") + 1);
    if (last) room.last_message_at = (JSON.parse(last) as ChatMessage).time ?? null;
  } catch {
    // No or unreadable transcript: an empty room.
  }
  return room;
}

export function saveRoom(room: RoomRecord, home = chatHome()): void {
  atomicWrite(roomMetaPath(room.id, home), `${JSON.stringify(room, null, 2)}\n`);
}

/** Splits a command string into argv tokens (respects single/double quotes and explicit empty tokens like ""). */
export function parseCommandArgv(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < command.length) { cur += command[++i]!; continue; }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (/\s/.test(ch)) {
      if (hasToken) { out.push(cur); cur = ""; hasToken = false; }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) { cur += command[++i]!; hasToken = true; continue; }
    cur += ch;
    hasToken = true;
  }
  if (quote) throw new ChatError("Unclosed quote in agent command");
  if (hasToken) out.push(cur);
  return out;
}

function normalizeMode(mode?: string): RoomMode {
  if (!mode || mode === "mention") return "mention";
  if (mode === "builtin") return "builtin";
  throw new ChatError(`Invalid room mode "${mode}". Use "mention" or "builtin".`);
}

function normalizeBuiltinAgent(
  input: BuiltinAgentConfig | null | undefined,
  defaults: { terminal?: string | null; lastReadSeq?: number; sessionId?: string; legacyTerminal?: string | null; preserveMissingSession?: boolean } = {},
): BuiltinAgentConfig {
  const argv = (input?.argv ?? []).map(a => String(a));
  if (!argv.length || !argv[0]!.trim()) throw new ChatError("Built-in agent mode requires a non-empty agent command");
  const cwd = input?.cwd?.trim() || undefined;
  const cmdName = argv[0]!.trim().split(/[\\/]/).pop() || argv[0]!.trim();
  const alias = (input?.alias?.trim() || cmdName).replace(/^@+/, "");
  const legacyTerminal = input?.legacy_terminal !== undefined ? input.legacy_terminal : (defaults.legacyTerminal ?? null);
  const sessionId = input?.session_id ?? defaults.sessionId ?? (defaults.preserveMissingSession ? undefined : randomUUID());
  return {
    argv,
    ...(cwd ? { cwd } : {}),
    alias,
    terminal: input?.terminal !== undefined ? input.terminal : (defaults.terminal ?? null),
    last_read_seq: input?.last_read_seq !== undefined ? input.last_read_seq : (defaults.lastReadSeq ?? 0),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(legacyTerminal ? { legacy_terminal: legacyTerminal } : {}),
  };
}

function sameArgv(a?: string[], b?: string[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

export function createRoom(
  roomId: string,
  options: {
    title?: string;
    maxHops?: number;
    mode?: RoomMode;
    builtinAgent?: BuiltinAgentConfig | null;
    now?: Date;
    home?: string;
  } = {},
): RoomRecord {
  const home = options.home ?? chatHome();
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const metaPath = roomMetaPath(id, home);
    if (existsSync(metaPath)) throw new ChatError(`Room "${id}" already exists`);
    const now = (options.now ?? new Date()).toISOString();
    const maxHops = options.maxHops ?? DEFAULT_MAX_HOPS;
    if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > 50) {
      throw new ChatError("maxHops must be an integer between 1 and 50");
    }
    const mode = normalizeMode(options.mode);
    const builtin_agent = mode === "builtin"
      ? normalizeBuiltinAgent(options.builtinAgent, { terminal: null, lastReadSeq: 0, sessionId: randomUUID() })
      : null;
    const room: RoomRecord = {
      id,
      title: options.title?.trim() || id,
      created_at: now,
      updated_at: now,
      last_message_at: null,
      archived: false,
      last_seq: 0,
      mode,
      builtin_agent,
      max_hops: maxHops,
      hop_count: 0,
      paused: false,
      pause_reason: null,
      human_read_seq: 0,
      members: {},
      notices: [],
    };
    mkdirSync(roomDir(id, home), { recursive: true, mode: 0o700 });
    saveRoom(room, home);
    return room;
  }, home);
}

export function setRoomArchived(roomId: string, archived: boolean, home = chatHome(), now = new Date()): RoomRecord {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    room.archived = archived;
    room.updated_at = now.toISOString();
    saveRoom(room, home);
    return room;
  }, home);
}

export function renameRoom(roomId: string, title: string, home = chatHome(), now = new Date()): RoomRecord {
  const id = assertRoomId(roomId);
  const next = String(title ?? "").replace(/\s+/g, " ").trim();
  if (!next) throw new ChatError("Room title cannot be empty");
  if (next.length > 80) throw new ChatError("Room title is too long (max 80 characters)");
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    room.title = next;
    room.updated_at = now.toISOString();
    saveRoom(room, home);
    return room;
  }, home);
}

export function updateRoomConfig(
  roomId: string,
  patch: {
    title?: string;
    mode?: RoomMode;
    builtinAgent?: { argv?: string[]; cwd?: string; alias?: string } | null;
    restartAgent?: boolean;
  },
  home = chatHome(),
  now = new Date(),
): { room: RoomRecord; killTerminal: string | null; killTarget: BuiltinKillTarget | null } {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const prevMode: RoomMode = room.mode === "builtin" ? "builtin" : "mention";
    const prevAgent = room.builtin_agent ?? null;
    const prevTerminal = prevAgent?.terminal ?? null;
    const makeKillTarget = (): BuiltinKillTarget | null =>
      prevTerminal
        ? {
            terminal: prevTerminal,
            roomId: id,
            sessionId: prevAgent?.session_id ?? null,
            legacyTerminal: prevAgent?.legacy_terminal ?? null,
          }
        : null;

    if (patch.title !== undefined) {
      const nextTitle = String(patch.title).replace(/\s+/g, " ").trim();
      if (!nextTitle) throw new ChatError("Room title cannot be empty");
      if (nextTitle.length > 80) throw new ChatError("Room title is too long (max 80 characters)");
      room.title = nextTitle;
    }

    const nextMode = patch.mode !== undefined ? normalizeMode(patch.mode) : prevMode;
    let killTarget: BuiltinKillTarget | null = null;

    if (nextMode === "mention") {
      room.mode = "mention";
      room.builtin_agent = null;
      killTarget = makeKillTarget();
    } else {
      const enablingBuiltin = prevMode !== "builtin" || !prevAgent;
      const prevMemberRead = prevTerminal ? (room.members[prevTerminal]?.last_read_seq ?? 0) : 0;
      // First time enabling built-in on an existing room starts at `room.last_seq`
      // so old pre-builtin messages are never replayed. Restarting/changing agent
      // preserves the room-owned cursor so delivered tasks aren't replayed while
      // genuinely unread follow-ups still get delivered.
      const inheritedReadSeq = enablingBuiltin
        ? room.last_seq
        : Math.max(prevAgent?.last_read_seq ?? 0, prevMemberRead);

      const nextArgv = patch.builtinAgent?.argv ?? prevAgent?.argv ?? [];
      const mergedInput: BuiltinAgentConfig = {
        argv: nextArgv,
        cwd: patch.builtinAgent?.cwd !== undefined ? patch.builtinAgent.cwd : prevAgent?.cwd,
        alias: patch.builtinAgent?.alias !== undefined
          ? patch.builtinAgent.alias
          : (sameArgv(prevAgent?.argv, nextArgv) ? prevAgent?.alias : undefined),
      };
      const changedSpawn = enablingBuiltin
        || !sameArgv(prevAgent.argv, nextArgv)
        || (prevAgent.cwd ?? "") !== (mergedInput.cwd?.trim() || "")
        || Boolean(patch.restartAgent);
      // If editing only metadata (e.g. title) on a pre-session_id legacy room
      // before daemon's first scan, leave `session_id` unset so the router's
      // one-time migration still runs and anchors the live legacy terminal.
      const preserveMissingSession = !changedSpawn && !enablingBuiltin && !prevAgent?.session_id;
      const nextAgent = normalizeBuiltinAgent(mergedInput, {
        terminal: prevTerminal,
        lastReadSeq: inheritedReadSeq,
        sessionId: enablingBuiltin ? randomUUID() : (changedSpawn ? randomUUID() : prevAgent?.session_id),
        legacyTerminal: enablingBuiltin || changedSpawn ? null : (prevAgent?.legacy_terminal ?? null),
        preserveMissingSession,
      });
      if (changedSpawn) {
        killTarget = makeKillTarget();
        nextAgent.terminal = null;
        nextAgent.ready = false;
        nextAgent.failed_seq = null;
        delete nextAgent.legacy_terminal;
        delete nextAgent.resume_id;
        delete nextAgent.launched_session_id;
        delete nextAgent.spawned_at;
        delete nextAgent.resolved_cwd;
      } else if (prevAgent) {
        if (prevAgent.ready !== undefined) nextAgent.ready = prevAgent.ready;
        if (prevAgent.failed_seq !== undefined) nextAgent.failed_seq = prevAgent.failed_seq;
        if (prevAgent.resume_id !== undefined) nextAgent.resume_id = prevAgent.resume_id;
        if (prevAgent.launched_session_id !== undefined) nextAgent.launched_session_id = prevAgent.launched_session_id;
        if (prevAgent.spawned_at !== undefined) nextAgent.spawned_at = prevAgent.spawned_at;
        if (prevAgent.resolved_cwd !== undefined) nextAgent.resolved_cwd = prevAgent.resolved_cwd;
      }
      room.mode = "builtin";
      room.builtin_agent = nextAgent;
    }

    room.updated_at = now.toISOString();
    saveRoom(room, home);
    return { room, killTerminal: killTarget?.terminal ?? null, killTarget };
  }, home);
}

export function deleteRoom(
  roomId: string,
  home = chatHome(),
): { id: string; deleted: true; builtinTerminal?: string; builtinTarget?: BuiltinKillTarget } {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const builtinTerminal = room.builtin_agent?.terminal ?? undefined;
    const builtinTarget: BuiltinKillTarget | undefined = builtinTerminal
      ? {
          terminal: builtinTerminal,
          roomId: id,
          sessionId: room.builtin_agent?.session_id ?? null,
          legacyTerminal: room.builtin_agent?.legacy_terminal ?? null,
        }
      : undefined;
    rmSync(roomDir(id, home), { recursive: true, force: true });
    return {
      id,
      deleted: true,
      ...(builtinTerminal ? { builtinTerminal } : {}),
      ...(builtinTarget ? { builtinTarget } : {}),
    };
  }, home);
}

export function resumeRoom(roomId: string, home = chatHome(), now = new Date()): RoomRecord {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    room.paused = false;
    room.pause_reason = null;
    room.hop_count = 0;
    // Clear unconfirmed/failed delivery & boot latches so manual retry delivers pending messages.
    for (const m of Object.values(room.members ?? {})) {
      m.failed_seq = null;
      m.last_error = null;
    }
    if (room.builtin_agent) {
      room.builtin_agent.failed_seq = null;
      if (room.builtin_agent.ready === false) {
        room.builtin_agent.terminal = null;
      }
    }
    room.updated_at = now.toISOString();
    saveRoom(room, home);
    return room;
  }, home);
}

export function markHumanRead(roomId: string, seq?: number, home = chatHome()): RoomRecord {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const target = seq === undefined ? room.last_seq : Math.min(seq, room.last_seq);
    if (target > room.human_read_seq) {
      room.human_read_seq = target;
      saveRoom(room, home);
    }
    return room;
  }, home);
}

export function joinRoomMember(
  roomId: string,
  terminal: string,
  alias: string,
  options: { pinned?: boolean; home?: string; now?: Date } = {},
): RoomRecord {
  const home = options.home ?? chatHome();
  const id = assertRoomId(roomId);
  const cleanAlias = normalizeAlias(alias);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const existing = room.members[terminal];
    const member: RoomMemberState = existing
      ? { ...existing, alias: cleanAlias, pinned: options.pinned ?? existing.pinned }
      : {
          terminal,
          alias: cleanAlias,
          pinned: options.pinned ?? true,
          last_read_seq: room.last_seq,
          pending_reply: null,
          last_error: null,
        };
    room.members[terminal] = member;
    room.updated_at = (options.now ?? new Date()).toISOString();
    saveRoom(room, home);
    return room;
  }, home);
}

export function leaveRoomMember(roomId: string, terminalOrAlias: string, home = chatHome(), now = new Date()): RoomRecord {
  const id = assertRoomId(roomId);
  const key = terminalOrAlias.trim().replace(/^@+/, "").toLowerCase();
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const matched = Object.values(room.members).find(
      m => m.terminal.toLowerCase() === key || m.alias.toLowerCase() === key,
    );
    if (!matched) throw new ChatError(`Member "${terminalOrAlias}" is not in room "${id}"`);
    delete room.members[matched.terminal];
    room.updated_at = now.toISOString();
    saveRoom(room, home);
    return room;
  }, home);
}

export function appendMessage(
  roomId: string,
  input: {
    text: string;
    from: string;
    fromType: SenderType;
    fromTerminal?: string;
    now?: Date;
    home?: string;
  },
): { room: RoomRecord; message: ChatMessage } {
  const home = input.home ?? chatHome();
  const id = assertRoomId(roomId);
  const text = input.text.trim();
  if (!text) throw new ChatError("Message text cannot be empty");
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    if (room.archived) throw new ChatError(`Room "${id}" is archived`);
    const nowIso = (input.now ?? new Date()).toISOString();
    const seq = room.last_seq + 1;
    const mentions = parseMentions(text);
    const message: ChatMessage = {
      seq,
      id: randomUUID(),
      time: nowIso,
      from: input.from,
      from_type: input.fromType,
      ...(input.fromTerminal ? { from_terminal: input.fromTerminal } : {}),
      text,
      mentions,
    };

    mkdirSync(roomDir(id, home), { recursive: true, mode: 0o700 });
    appendFileSync(roomMessagesPath(id, home), `${JSON.stringify(message)}\n`, { mode: 0o600 });

    room.last_seq = seq;
    room.updated_at = nowIso;
    room.last_message_at = nowIso;

    if (input.fromType === "human") {
      room.hop_count = 0;
      room.paused = false;
      room.pause_reason = null;
      room.human_read_seq = seq;
    } else if (input.fromType === "agent") {
      if (input.fromTerminal) {
        const member = room.members[input.fromTerminal];
        if (member) {
          // Posting proves the agent saw what was delivered, not messages that
          // arrived while it was busy: only advance when nothing is in between,
          // or a queued @mention (e.g. a follow-up) would be skipped for good.
          if (member.last_read_seq >= seq - 1) member.last_read_seq = seq;
          if (room.builtin_agent?.terminal === input.fromTerminal) {
            const cur = room.builtin_agent.last_read_seq ?? 0;
            if (cur >= seq - 1) room.builtin_agent.last_read_seq = seq;
          }
          member.pending_reply = null;
          member.last_error = null;
          member.failed_seq = null;
        } else {
          room.members[input.fromTerminal] = {
            terminal: input.fromTerminal,
            alias: normalizeAlias(input.from),
            pinned: false,
            last_read_seq: seq,
            pending_reply: null,
            last_error: null,
          };
        }
      }
      if (mentions.length > 0) {
        room.hop_count += 1;
        if (room.hop_count > room.max_hops) {
          room.paused = true;
          room.pause_reason = `Paused after ${room.max_hops} consecutive agent hops; send a message to continue`;
        }
      }
    }

    saveRoom(room, home);
    return { room, message };
  }, home);
}

export function readMessages(
  roomId: string,
  options: { since?: number; until?: number; limit?: number; home?: string } = {},
): ChatMessage[] {
  const home = options.home ?? chatHome();
  const id = assertRoomId(roomId);
  const path = roomMessagesPath(id, home);
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) return [];
  let items: ChatMessage[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as ChatMessage);
    } catch {
      // Ignore partial line if racing with append.
    }
  }
  if (options.since !== undefined) {
    items = items.filter(msg => msg.seq > options.since!);
  }
  if (options.until !== undefined) {
    items = items.filter(msg => msg.seq <= options.until!);
  }
  if (options.limit !== undefined && options.limit > 0 && items.length > options.limit) {
    items = items.slice(-options.limit);
  }
  return items;
}

/**
 * Clears all messages in a room and resets transcript/hop/notice state while
 * preserving the room itself and any explicitly pinned members.
 */
export function clearRoom(
  roomId: string,
  home = chatHome(),
): { room: RoomRecord; cleared_messages: number } {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    const cleared = room.last_seq;
    atomicWrite(roomMessagesPath(id, home), "");
    room.last_seq = 0;
    room.history_gen = (room.history_gen ?? 0) + 1;
    room.last_message_at = null;
    if (room.builtin_agent) {
      room.builtin_agent.last_read_seq = 0;
      room.builtin_agent.failed_seq = null;
    }
    room.human_read_seq = 0;
    room.hop_count = 0;
    room.paused = false;
    room.pause_reason = null;
    room.notices = [];
    const kept: Record<string, RoomMemberState> = {};
    for (const [term, member] of Object.entries(room.members ?? {})) {
      if (!member.pinned) continue;
      kept[term] = {
        ...member,
        last_read_seq: 0,
        pending_reply: null,
        last_error: null,
      };
    }
    room.members = kept;
    room.updated_at = new Date().toISOString();
    saveRoom(room, home);
    return { room, cleared_messages: cleared };
  }, home);
}
