import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { atomicWrite, chatHome, roomDir, roomMessagesPath, roomMetaPath, roomsDir, withRoomLock } from "./paths.ts";
import type { ChatMessage, RoomMemberState, RoomRecord, SenderType } from "./types.ts";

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

export function createRoom(
  roomId: string,
  options: { title?: string; maxHops?: number; now?: Date; home?: string } = {},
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
    const room: RoomRecord = {
      id,
      title: options.title?.trim() || id,
      created_at: now,
      updated_at: now,
      last_message_at: null,
      archived: false,
      last_seq: 0,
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

export function deleteRoom(roomId: string, home = chatHome()): { id: string; deleted: true } {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    loadRoom(id, home);
    rmSync(roomDir(id, home), { recursive: true, force: true });
    return { id, deleted: true };
  }, home);
}

export function resumeRoom(roomId: string, home = chatHome(), now = new Date()): RoomRecord {
  const id = assertRoomId(roomId);
  return withRoomLock(id, () => {
    const room = loadRoom(id, home);
    room.paused = false;
    room.pause_reason = null;
    room.hop_count = 0;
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
          member.pending_reply = null;
          member.last_error = null;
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
