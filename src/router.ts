import { acceptsChatDelivery, discoverLiveAgents, resolveMention } from "./discovery.ts";
import { HcError, type HcClient } from "./hc.ts";
import { chatHome, tryWithDispatchLock, withRoomLock } from "./paths.ts";
import { listRooms, loadRoom, readMessages, saveRoom } from "./store.ts";
import type { ChatMessage, LiveAgent, RoomRecord } from "./types.ts";

const MAX_PROMPT_MESSAGES = 15;
const MAX_PROMPT_CHARS = 4000;
const MAX_DOC_MESSAGES = 50;
const MAX_NOTICES = 10;

export interface RouteOutcome {
  room: string;
  terminal?: string;
  alias: string;
  state: "delivered" | "queued" | "paused" | "ambiguous" | "not_found" | "failed";
  seq?: number;
  reason?: string;
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const TRUNCATED_TEXT_CHARS = 1200;

/** An exact `herdr-chat read` range, inclusive of both sequence numbers. */
function readCommand(roomId: string, fromSeq: number, toSeq: number): string {
  return `herdr-chat read ${roomId} --since ${fromSeq - 1} --until ${toSeq} --limit ${toSeq - fromSeq + 1}`;
}

/**
 * Builds the wake-up prompt for one batch of unread messages. The newest
 * messages always make it in (they carry the latest instruction): the budget
 * is spent from newest to oldest, a single oversized message is cut with its
 * own read command, and whatever does not fit is named explicitly — exact
 * sequence numbers and the `herdr-chat read` range — never silently dropped,
 * because the whole batch is marked delivered.
 */
export function buildChatPrompt(room: RoomRecord, unread: ChatMessage[], targetAlias: string): string {
  const lineFor = (msg: ChatMessage, text: string) => {
    const sender = msg.from_type === "human" ? "you" : `@${msg.from}`;
    return `- [#${msg.seq} ${shortTime(msg.time)}] ${sender}: ${text}`;
  };
  const picked: string[] = [];
  let totalChars = 0;
  let firstIncluded = unread.length;
  for (let i = unread.length - 1; i >= 0 && unread.length - i <= MAX_PROMPT_MESSAGES; i--) {
    const msg = unread[i]!;
    let line = lineFor(msg, msg.text);
    if (totalChars + line.length > MAX_PROMPT_CHARS) {
      if (picked.length > 0) break;
      // The newest message alone is over budget: show its start and how to read it whole.
      const cut = msg.text.slice(0, TRUNCATED_TEXT_CHARS);
      line = lineFor(msg, `${cut}… [truncated ${msg.text.length - cut.length} chars; full text: ${readCommand(room.id, msg.seq, msg.seq)}]`);
    }
    picked.unshift(line);
    totalChars += line.length;
    firstIncluded = i;
  }
  const omitted = unread.slice(0, firstIncluded);
  const lines = omitted.length
    ? [
        `- (${omitted.length} earlier unread message${omitted.length === 1 ? "" : "s"} not shown: ${omitted.length <= 10 ? omitted.map(m => `#${m.seq}`).join(", ") : `#${omitted[0]!.seq}–#${omitted[omitted.length - 1]!.seq}`}. ` +
          `Read them with: ${readCommand(room.id, omitted[0]!.seq, omitted[omitted.length - 1]!.seq)})`,
        ...picked,
      ]
    : picked;
  return [
    `[herdr-chat · #${room.id}] You (@${targetAlias}) were mentioned in group chat "${room.title}".`,
    `Unread messages (${unread.length}):`,
    ...lines,
    "",
    `Reply to the group with:`,
    `herdr-chat post ${room.id} "..."`,
    "(Only @mention another agent if you want to wake them; omit @mentions when no further handoff is needed.)",
  ].join("\n");
}

export function syncRoomDoc(room: RoomRecord, hc: HcClient, home = chatHome()): void {
  try {
    const messages = readMessages(room.id, { limit: MAX_DOC_MESSAGES, home });
    const existing = hc.getDoc(`herdr-chat.room.${room.id}`);
    hc.setDoc(`herdr-chat.room.${room.id}`, existing.version, {
      room,
      messages,
      synced_at: new Date().toISOString(),
    });
  } catch {
    // Best-effort Core doc mirror; local JSONL remains source of truth.
  }
}

export function deleteRoomDoc(roomId: string, hc: HcClient): void {
  try {
    const name = `herdr-chat.room.${roomId}`;
    const existing = hc.getDoc(name);
    if (existing.value !== null) {
      hc.setDoc(name, existing.version, null);
    }
  } catch {
    // Best-effort Core doc cleanup.
  }
}

export function syncRoomsIndexDoc(hc: HcClient, home = chatHome()): void {
  try {
    const rooms = listRooms({ includeArchived: false, home }).map(room => {
      const last = readMessages(room.id, { limit: 1, home })[0];
      return {
        id: room.id,
        title: room.title,
        updated_at: room.updated_at,
        last_seq: room.last_seq,
        human_read_seq: room.human_read_seq,
        unread: Math.max(0, room.last_seq - room.human_read_seq),
        paused: room.paused,
        hop_count: room.hop_count,
        max_hops: room.max_hops,
        members: Object.values(room.members).map(m => ({ terminal: m.terminal, alias: m.alias })),
        preview: last ? `${last.from}: ${last.text.slice(0, 120)}` : "",
      };
    });
    const existing = hc.getDoc("herdr-chat.rooms");
    hc.setDoc("herdr-chat.rooms", existing.version, {
      rooms,
      synced_at: new Date().toISOString(),
    });
  } catch {
    // Best-effort Core doc mirror.
  }
}

function recordNotice(room: RoomRecord, seq: number, text: string, nowIso: string): boolean {
  const notices = room.notices ?? [];
  if (notices.some(n => n.seq === seq && n.text === text)) return false;
  notices.push({ seq, text, time: nowIso });
  room.notices = notices.slice(-MAX_NOTICES);
  return true;
}

export function routeRoom(
  roomId: string,
  hc: HcClient,
  options: { home?: string; now?: Date; agents?: LiveAgent[]; syncDoc?: boolean } = {},
): RouteOutcome[] {
  const home = options.home ?? chatHome();
  const res = tryWithDispatchLock(roomId, () => routeRoomLocked(roomId, hc, options, home), home);
  return res.acquired ? res.value : [];
}

function routeRoomLocked(
  roomId: string,
  hc: HcClient,
  options: { home?: string; now?: Date; agents?: LiveAgent[]; syncDoc?: boolean },
  home: string,
): RouteOutcome[] {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const agents = options.agents ?? discoverLiveAgents(hc.listTerminals());

  // Phase 1 (short room lock): inspect room & messages, resolve pending @mentions without holding lock across RPC.
  interface PendingDelivery {
    terminal: string;
    alias: string;
    agent: LiveAgent;
    fromSeq: number;
    toSeq: number;
    prompt: string;
  }

  const outcomes: RouteOutcome[] = [];
  const plan = withRoomLock(roomId, () => {
    const room = loadRoom(roomId, home);
    if (room.archived) return { room, deliveries: [] as PendingDelivery[], dirty: false };
    const messages = readMessages(roomId, { home });
    if (!messages.length) return { room, deliveries: [] as PendingDelivery[], dirty: false };
    if (room.paused) {
      return { room, deliveries: [] as PendingDelivery[], dirty: false, paused: true };
    }

    let dirty = false;
    // Track which live terminals are explicitly mentioned in messages they haven't received yet.
    const targetTriggerSeq = new Map<string, { agent: LiveAgent; alias: string; firstSeq: number; latestSeq: number }>();

    for (const msg of messages) {
      if (!msg.mentions.length) continue;
      for (const handle of msg.mentions) {
        const resolved = resolveMention(handle, room, agents);
        if (resolved.kind === "ambiguous") {
          const desc = resolved.candidates.map(c => `${c.handle} (${c.terminal})`).join(", ");
          const text = `Ambiguous @${resolved.handle}: matches ${desc}`;
          if (recordNotice(room, msg.seq, text, nowIso)) dirty = true;
          outcomes.push({ room: roomId, alias: resolved.handle, state: "ambiguous", seq: msg.seq, reason: text });
          continue;
        }
        if (resolved.kind === "not_found") {
          // Only warn on the latest human message; agents often write @mention / @types/node in prose.
          if (msg.from_type === "human" && msg.seq === room.last_seq) {
            const text = `No live agent matched @${resolved.handle}`;
            if (recordNotice(room, msg.seq, text, nowIso)) dirty = true;
            outcomes.push({ room: roomId, alias: resolved.handle, state: "not_found", seq: msg.seq, reason: text });
          }
          continue;
        }

        const { agent, alias } = resolved;
        // Never self-trigger.
        if (msg.from_terminal && msg.from_terminal.toLowerCase() === agent.terminal.toLowerCase()) {
          continue;
        }
        const member = room.members[agent.terminal];
        const cursor = member ? member.last_read_seq : msg.seq - 1;
        if (msg.seq <= cursor) continue;

        const existing = targetTriggerSeq.get(agent.terminal);
        if (!existing) {
          targetTriggerSeq.set(agent.terminal, { agent, alias, firstSeq: msg.seq, latestSeq: msg.seq });
        } else {
          existing.latestSeq = Math.max(existing.latestSeq, msg.seq);
        }
      }
    }

    const deliveries: PendingDelivery[] = [];
    for (const { agent, alias, firstSeq } of targetTriggerSeq.values()) {
      const existing = room.members[agent.terminal];
      const cursor = existing ? existing.last_read_seq : firstSeq - 1;
      if (!existing) {
        room.members[agent.terminal] = {
          terminal: agent.terminal,
          alias,
          pinned: false,
          last_read_seq: cursor,
          pending_reply: null,
          last_error: null,
        };
        dirty = true;
      }

      if (!acceptsChatDelivery(agent.status)) {
        outcomes.push({
          room: roomId,
          terminal: agent.terminal,
          alias,
          state: "queued",
          seq: room.last_seq,
          reason: agent.status === "blocked" ? "Agent needs input" : `Agent is ${agent.status}`,
        });
        continue;
      }

      // The agent's own posts may sit past its cursor (it replied while a
      // follow-up was queued); never echo them back to it.
      const self = agent.terminal.toLowerCase();
      const unread = messages.filter(m => m.seq > cursor && m.from_terminal?.toLowerCase() !== self);
      if (!unread.length) continue;
      deliveries.push({
        terminal: agent.terminal,
        alias,
        agent,
        fromSeq: cursor,
        toSeq: room.last_seq,
        prompt: buildChatPrompt(room, unread, alias),
      });
    }

    if (dirty) saveRoom(room, home);
    return { room, deliveries, dirty };
  }, home);

  if ("paused" in plan && plan.paused) {
    outcomes.push({ room: roomId, alias: "*", state: "paused", reason: plan.room.pause_reason ?? "Paused" });
  }

  let updated = plan.dirty;
  // Phase 2 (no room lock held during hc terminal.send): deliver one by one, then commit cursor under short lock.
  for (const item of plan.deliveries) {
    try {
      const receipt = hc.sendTerminal(item.terminal, item.prompt);
      if (receipt?.started === false) {
        outcomes.push({ room: roomId, terminal: item.terminal, alias: item.alias, state: "failed", seq: item.toSeq, reason: "Core did not confirm prompt start" });
        withRoomLock(roomId, () => {
          const fresh = loadRoom(roomId, home);
          const m = fresh.members[item.terminal];
          if (m) {
            m.last_error = "Core did not confirm prompt start";
            saveRoom(fresh, home);
          }
        }, home);
        updated = true;
        continue;
      }
      withRoomLock(roomId, () => {
        const fresh = loadRoom(roomId, home);
        const m = fresh.members[item.terminal] ?? {
          terminal: item.terminal,
          alias: item.alias,
          pinned: false,
          last_read_seq: item.fromSeq,
        };
        m.last_read_seq = Math.max(m.last_read_seq, item.toSeq);
        m.pending_reply = {
          seq: item.toSeq,
          sent_at: nowIso,
          ...(item.agent.turn !== null ? { turn: item.agent.turn } : {}),
        };
        m.last_error = null;
        fresh.members[item.terminal] = m;
        fresh.updated_at = nowIso;
        saveRoom(fresh, home);
      }, home);
      updated = true;
      outcomes.push({ room: roomId, terminal: item.terminal, alias: item.alias, state: "delivered", seq: item.toSeq });
    } catch (error) {
      const retryable = error instanceof HcError && ["blocked", "status_mismatch"].includes(error.kind ?? "");
      const reason = error instanceof Error ? error.message : String(error);
      if (!retryable) {
        withRoomLock(roomId, () => {
          const fresh = loadRoom(roomId, home);
          const m = fresh.members[item.terminal];
          if (m) {
            m.last_error = reason;
            saveRoom(fresh, home);
          }
        }, home);
        updated = true;
      }
      outcomes.push({
        room: roomId,
        terminal: item.terminal,
        alias: item.alias,
        state: retryable ? "queued" : "failed",
        seq: item.toSeq,
        reason,
      });
    }
  }

  if (options.syncDoc !== false && (updated || outcomes.length > 0)) {
    const latest = loadRoom(roomId, home);
    syncRoomDoc(latest, hc, home);
    syncRoomsIndexDoc(hc, home);
  }
  return outcomes;
}

export function routeAllRooms(
  hc: HcClient,
  options: { home?: string; now?: Date; syncDoc?: boolean } = {},
): RouteOutcome[] {
  const home = options.home ?? chatHome();
  const rooms = listRooms({ includeArchived: false, home });
  if (!rooms.length) return [];
  const agents = discoverLiveAgents(hc.listTerminals());
  const all: RouteOutcome[] = [];
  for (const room of rooms) {
    all.push(...routeRoom(room.id, hc, { ...options, agents }));
  }
  return all;
}
