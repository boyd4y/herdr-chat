import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { acceptsChatDelivery, discoverLiveAgents, resolveMention } from "./discovery.ts";
import { HcError, type HcClient } from "./hc.ts";
import { chatHome, roomDir, tryWithDispatchLock, withRoomLock } from "./paths.ts";
import {
  buildBuiltinResumePlan,
  codexSessionMarker,
  detectBuiltinAgentKind,
  discoverCodexSession,
  discoverLegacyClaudeSession,
  hasExplicitSessionFlag,
} from "./resume.ts";
import { assertRoomId, listRooms, loadRoom, readMessages, saveRoom } from "./store.ts";
import type { BuiltinKillTarget, ChatMessage, HcTerminal, LiveAgent, RoomRecord } from "./types.ts";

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
export function buildChatPrompt(
  room: RoomRecord,
  unread: ChatMessage[],
  targetAlias: string,
  opts?: { sessionMarker?: string },
): string {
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
  const headerTag = opts?.sessionMarker ? `[herdr-chat · #${room.id} · ${opts.sessionMarker}]` : `[herdr-chat · #${room.id}]`;
  return [
    `${headerTag} You (@${targetAlias}) were mentioned in group chat "${room.title}".`,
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

function clearSpawnFailureNotices(room: RoomRecord): boolean {
  if (!room.notices?.length) return false;
  const kept = room.notices.filter(n => !String(n.text || "").startsWith("Failed to start built-in agent:"));
  if (kept.length === room.notices.length) return false;
  room.notices = kept;
  return true;
}

function clearMemberFailureNotices(room: RoomRecord, alias: string, upToSeq: number): boolean {
  if (!room.notices?.length) return false;
  const confirmPrefix = `@${alias} did not confirm `;
  const failPrefix = `Delivery to @${alias} failed:`;
  const kept = room.notices.filter(n => {
    const text = String(n.text || "");
    if (n.seq <= upToSeq && (text.startsWith(confirmPrefix) || text.startsWith(failPrefix))) return false;
    return true;
  });
  if (kept.length === room.notices.length) return false;
  room.notices = kept;
  return true;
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
  options: { home?: string; now?: Date; terminals?: HcTerminal[]; agents?: LiveAgent[]; syncDoc?: boolean } = {},
): RouteOutcome[] {
  const id = assertRoomId(roomId);
  const home = options.home ?? chatHome();
  const res = tryWithDispatchLock(id, () => routeRoomLocked(id, hc, options, home), home);
  return res.acquired ? res.value : [];
}

/**
 * True iff live terminal `t` is the currently active built-in session owned by
 * `room`: requires `herdr.chat.builtin === room.id` AND matching `session_id`
 * (or the one-time migrated `legacy_terminal` anchor for pre-session_id rooms).
 */
function isOwnedBuiltinTerminal(t: HcTerminal, room: RoomRecord): boolean {
  if (room.mode !== "builtin" || !room.builtin_agent) return false;
  if (t.labels?.["herdr.chat.builtin"] !== room.id) return false;
  const termSession = t.labels?.["herdr.chat.builtin_session"];
  if (termSession) return Boolean(room.builtin_agent.session_id) && termSession === room.builtin_agent.session_id;
  return Boolean(room.builtin_agent.legacy_terminal) && room.builtin_agent.legacy_terminal === t.address;
}

/** True iff live agent `a` is visible to `room` for explicit @mention resolution. */
function isAgentVisibleToRoom(a: LiveAgent, room: RoomRecord): boolean {
  if (!a.builtinRoom) return true;
  if (a.builtinRoom !== room.id) return false;
  if (room.mode !== "builtin" || !room.builtin_agent) return false;
  if (a.builtinSession) return Boolean(room.builtin_agent.session_id) && a.builtinSession === room.builtin_agent.session_id;
  return Boolean(room.builtin_agent.legacy_terminal) && room.builtin_agent.legacy_terminal === a.terminal;
}

function isTerminalNotFoundError(err: unknown): boolean {
  if (err instanceof HcError && err.kind) {
    // Trust structured Core error kind: e.g. kind="unavailable" with "Core socket not found" is NOT terminal-not-found.
    return err.kind === "not_found";
  }
  if (err instanceof Error) {
    return /\bno such terminal\b|\bterminal\b[^\n]*\bnot[\s_-]?found\b|\bnot[\s_-]?found\b[^\n]*\bterminal\b/i.test(err.message);
  }
  return false;
}

/**
 * Queries live terminal metadata before killing a room's built-in session so an
 * unrelated terminal that reused the old address is NEVER killed.
 *
 * Distinguishes "confirmed gone / not owned" (returns false, safe to proceed)
 * from "Core temporarily unavailable / kill timed out" (re-throws HcError so
 * callers keep the room intact and retryable).
 */
export function killOwnedBuiltinTerminal(hc: HcClient, target: BuiltinKillTarget | null | undefined): boolean {
  if (!target?.terminal || !target.roomId) return false;
  let live: HcTerminal;
  try {
    live = hc.getTerminal(target.terminal);
  } catch (err) {
    if (isTerminalNotFoundError(err)) return false;
    throw err;
  }
  if (live.state !== "live") return false;
  if (live.labels?.["herdr.chat.builtin"] !== target.roomId) return false;
  const liveSession = live.labels?.["herdr.chat.builtin_session"];
  const owned = target.sessionId
    ? (liveSession
        ? liveSession === target.sessionId
        : (target.legacyTerminal === target.terminal))
    : !liveSession;
  if (!owned) return false;
  hc.killTerminal?.(target.terminal);
  return true;
}

function otherRoomsResumeIds(roomId: string, home: string): Set<string> {
  const used = new Set<string>();
  try {
    for (const r of listRooms({ home, includeArchived: true })) {
      if (r.id === roomId) continue;
      if (r.builtin_agent?.resume_id) used.add(r.builtin_agent.resume_id);
    }
  } catch {
    // Best-effort exclusion set.
  }
  return used;
}

function routeRoomLocked(
  roomId: string,
  hc: HcClient,
  options: { home?: string; now?: Date; terminals?: HcTerminal[]; agents?: LiveAgent[]; syncDoc?: boolean },
  home: string,
): RouteOutcome[] {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const rawTerminals = options.terminals ?? hc.listTerminals();
  const agents = options.agents ?? discoverLiveAgents(rawTerminals);

  // Phase 1 (short room lock): inspect room & messages, resolve pending @mentions without holding lock across RPC.
  interface PendingDelivery {
    terminal: string;
    alias: string;
    agent: LiveAgent;
    fromSeq: number;
    toSeq: number;
    prompt: string;
  }

  interface PendingBuiltinSpawn {
    argv: string[];
    cwd?: string;
    alias: string;
    firstSeq: number;
    cursor: number;
    roomCreatedAt: string;
    sessionId: string;
    resumeId: string | null;
    sessionDir: string;
    expectedTerminal: string | null;
  }

  interface PendingFailedBoot {
    terminal: string;
    alias: string;
    seq: number;
    exitCode: number | null;
    sessionId: string;
    roomCreatedAt: string;
  }

  const outcomes: RouteOutcome[] = [];
  const plan = withRoomLock(roomId, () => {
    const room = loadRoom(roomId, home);
    if (room.archived) {
      return {
        room,
        deliveries: [] as PendingDelivery[],
        dirty: false,
        spawnBuiltin: null as PendingBuiltinSpawn | null,
        failedBoot: null as PendingFailedBoot | null,
        staleTerminals: [] as string[],
      };
    }
    const messages = readMessages(roomId, { home });
    const liveTerms = rawTerminals.filter(t => t.state === "live");
    let dirty = false;

    // One-time migration for legacy built-in rooms created before `session_id` existed:
    // persist a fresh UUID before routing, and anchor an already-bound live terminal
    // that carries the room's `herdr.chat.builtin` label so it isn't killed mid-turn.
    if (room.mode === "builtin" && room.builtin_agent && !room.builtin_agent.session_id) {
      room.builtin_agent.session_id = randomUUID();
      const boundAddr = room.builtin_agent.terminal;
      if (boundAddr) {
        const legacyLive = liveTerms.find(t =>
          t.address === boundAddr
          && t.labels?.["herdr.chat.builtin"] === room.id
          && !t.labels?.["herdr.chat.builtin_session"],
        );
        if (legacyLive) {
          room.builtin_agent.legacy_terminal = legacyLive.address;
          const prevRead = room.members[boundAddr]?.last_read_seq ?? 0;
          room.builtin_agent.last_read_seq = Math.max(room.builtin_agent.last_read_seq ?? 0, prevRead);
        }
      }
      dirty = true;
    }

    // Collect any live built-in terminal tagged for this room that is NOT the room's
    // current owned session (e.g. switched Codex -> Claude or -> mention).
    const staleTerminals = liveTerms
      .filter(t => t.labels?.["herdr.chat.builtin"] === room.id && !isOwnedBuiltinTerminal(t, room))
      .map(t => t.address);

    if (!messages.length) {
      if (dirty) saveRoom(room, home);
      return { room, deliveries: [] as PendingDelivery[], dirty, spawnBuiltin: null as PendingBuiltinSpawn | null, failedBoot: null as PendingFailedBoot | null, staleTerminals };
    }
    if (room.paused) {
      if (dirty) saveRoom(room, home);
      return { room, deliveries: [] as PendingDelivery[], dirty, paused: true, spawnBuiltin: null as PendingBuiltinSpawn | null, failedBoot: null as PendingFailedBoot | null, staleTerminals };
    }

    let spawnBuiltin: PendingBuiltinSpawn | null = null;
    let failedBoot: PendingFailedBoot | null = null;
    // Scope @mention resolution to global agents + this room's current owned built-in session,
    // so neither other rooms' sessions nor stale/superseded sessions can be @mentioned.
    const roomAgents = agents.filter(a => isAgentVisibleToRoom(a, room));
    // Track which live terminals are explicitly mentioned in messages they haven't received yet.
    const targetTriggerSeq = new Map<string, { agent: LiveAgent; alias: string; firstSeq: number; latestSeq: number }>();

    for (const msg of messages) {
      if (!msg.mentions.length) continue;
      for (const handle of msg.mentions) {
        const resolved = resolveMention(handle, room, roomAgents);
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

    // Built-in agent mode: plain human messages (no explicit @mentions) route
    // automatically to this room's dedicated background agent session.
    if (room.mode === "builtin" && room.builtin_agent?.argv?.length) {
      const cfg = room.builtin_agent;
      const sessionId = cfg.session_id!;
      const alias = cfg.alias || cfg.argv[0]!.split(/[\\/]/).pop() || "agent";
      // Match strictly by room + session ownership (never blindly by address alone,
      // so an unrelated terminal reusing an old address is never matched).
      const matchedTerm = liveTerms.find(t => isOwnedBuiltinTerminal(t, room)) ?? null;
      const matchedAgent = matchedTerm
        ? agents.find(a => a.terminal === matchedTerm.address) ?? null
        : null;
      const activeTerm = matchedTerm?.address ?? null;

      if (activeTerm && cfg.terminal !== activeTerm) {
        cfg.terminal = activeTerm;
        dirty = true;
      }
      if (activeTerm && matchedTerm?.cwd && cfg.resolved_cwd !== matchedTerm.cwd) {
        cfg.resolved_cwd = matchedTerm.cwd;
        dirty = true;
      }
      if (activeTerm && matchedAgent && !cfg.ready) {
        cfg.ready = true;
        cfg.failed_seq = null;
        dirty = true;
      }
      if (activeTerm && matchedAgent && clearSpawnFailureNotices(room)) {
        dirty = true;
      }
      const agentKind = detectBuiltinAgentKind(cfg.argv);
      const explicitSession = Boolean(agentKind && hasExplicitSessionFlag(agentKind, cfg.argv));

      const member = activeTerm ? room.members[activeTerm] : (cfg.terminal ? room.members[cfg.terminal] : undefined);
      // Room-owned delivery cursor survives session restarts and mode toggles.
      const cursor = Math.max(cfg.last_read_seq ?? 0, member?.last_read_seq ?? 0);
      const unmentionedHuman = messages.filter(m => m.from_type === "human" && m.mentions.length === 0 && m.seq > cursor);

      if (unmentionedHuman.length > 0) {
        const firstSeq = unmentionedHuman[0]!.seq;
        const latestSeq = unmentionedHuman[unmentionedHuman.length - 1]!.seq;
        if (!activeTerm) {
          // If the bound terminal exited BEFORE ever reporting agent readiness
          // (e.g. shell wrapper exited 127 on a missing command), latch the
          // boot failure for this human message seq instead of loop-spawning
          // on every scan. A newer unmentioned human message (`latestSeq > cfg.failed_seq`)
          // gets one fresh spawn attempt; messages directed at other @agents do not.
          // Sessions that previously reached `ready === true` still auto-recover.
          if (cfg.terminal && cfg.ready === false) {
            if (!cfg.failed_seq) {
              const exited = rawTerminals.find(t => t.address === cfg.terminal && t.state !== "live");
              failedBoot = {
                terminal: cfg.terminal,
                alias,
                seq: latestSeq,
                exitCode: typeof exited?.exit_code === "number" ? exited.exit_code : null,
                sessionId,
                roomCreatedAt: room.created_at,
              };
            } else if (latestSeq > cfg.failed_seq) {
              spawnBuiltin = {
                argv: cfg.argv,
                cwd: cfg.cwd,
                alias,
                firstSeq,
                cursor,
                roomCreatedAt: room.created_at,
                sessionId,
                resumeId: cfg.resume_id ?? null,
                sessionDir: join(roomDir(roomId, home), "sessions"),
                expectedTerminal: cfg.terminal,
              };
            }
          } else {
            // If this room ALREADY delivered to a prior Codex or pre-upgrade bare Claude
            // session and we still don't have its verified native resume_id, check the
            // failure latch FIRST so repeated daemon passes do zero disk scanning; only
            // scan once per message / Retry / config change.
            const hasPriorSession = Boolean(cfg.terminal && (cfg.ready === true || (cfg.last_read_seq ?? 0) > 0));
            const needsRecoveryCheck = hasPriorSession && !explicitSession && !cfg.resume_id
              && (agentKind === "codex" || (agentKind === "claude" && !cfg.launched_session_id));

            if (needsRecoveryCheck && cfg.failed_seq && latestSeq <= cfg.failed_seq) {
              // Recovery failure already latched for this seq: do not re-scan disk on every daemon tick.
            } else {
              let recoveryBlockReason: string | null = null;
              if (needsRecoveryCheck) {
                if (agentKind === "codex") {
                  const found = discoverCodexSession({
                    sessionId,
                    roomId,
                    cwd: cfg.resolved_cwd || cfg.cwd || process.cwd(),
                    spawnedAt: cfg.spawned_at,
                    excludeIds: otherRoomsResumeIds(roomId, home),
                    nowMs: now.getTime(),
                  });
                  if (found.kind === "found") {
                    cfg.resume_id = found.id;
                    dirty = true;
                  } else {
                    const detail = found.kind === "ambiguous"
                      ? "multiple matching Codex sessions found"
                      : "native Codex session ID not found";
                    recoveryBlockReason = `cannot resume previous Codex session (${detail}) — use Room settings → Restart session to start fresh, or set "codex resume <id>"`;
                  }
                } else if (agentKind === "claude" && !cfg.launched_session_id) {
                  const aliasCollision = Object.values(room.members).some(
                    m => m.terminal !== cfg.terminal && m.alias.toLowerCase() === alias.toLowerCase(),
                  );
                  const found = aliasCollision
                    ? ({ kind: "ambiguous", ids: [] } as const)
                    : discoverLegacyClaudeSession({
                        roomId,
                        alias,
                        roomCreatedAt: room.created_at,
                        cwd: cfg.resolved_cwd || cfg.cwd || process.cwd(),
                        excludeIds: otherRoomsResumeIds(roomId, home),
                      });
                  if (found.kind === "found") {
                    cfg.resume_id = found.id;
                    dirty = true;
                  } else {
                    const detail = found.kind === "ambiguous"
                      ? "multiple matching Claude sessions found"
                      : "native Claude session ID not found";
                    recoveryBlockReason = `cannot resume pre-upgrade Claude session (${detail}) — use Room settings → Restart session to start fresh, or set "claude --resume <id>"`;
                  }
                }
              }

              if (recoveryBlockReason) {
                cfg.failed_seq = latestSeq;
                if (member) {
                  member.last_error = recoveryBlockReason;
                  member.failed_seq = latestSeq;
                }
                recordNotice(room, latestSeq, `Failed to start built-in agent: ${recoveryBlockReason}`, nowIso);
                dirty = true;
                outcomes.push({ room: roomId, terminal: cfg.terminal ?? undefined, alias, state: "failed", seq: latestSeq, reason: recoveryBlockReason });
              } else {
                spawnBuiltin = {
                  argv: cfg.argv,
                  cwd: cfg.cwd,
                  alias,
                  firstSeq,
                  cursor,
                  roomCreatedAt: room.created_at,
                  sessionId,
                  resumeId: cfg.resume_id ?? null,
                  sessionDir: join(roomDir(roomId, home), "sessions"),
                  expectedTerminal: cfg.terminal ?? null,
                };
              }
            }
          }
        } else if (!matchedAgent) {
          // Terminal is live but hasn't reported agent status yet (still booting).
          outcomes.push({
            room: roomId,
            terminal: activeTerm,
            alias,
            state: "queued",
            seq: room.last_seq,
            reason: "Built-in agent is starting",
          });
        } else if (!targetTriggerSeq.has(matchedAgent.terminal)) {
          targetTriggerSeq.set(matchedAgent.terminal, { agent: matchedAgent, alias, firstSeq, latestSeq });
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

      // If the latest delivery to this member already failed or returned started=false
      // at `room.last_seq`, hold off automatic resubmission until a manual retry (`room resume`)
      // or a newer message arrives — prevents infinite retry storms when an agent is missing auth.
      if (existing?.failed_seq && room.last_seq <= existing.failed_seq) {
        continue;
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
      const needsCodexMarker = room.mode === "builtin"
        && room.builtin_agent?.terminal === agent.terminal
        && detectBuiltinAgentKind(room.builtin_agent.argv) === "codex"
        && Boolean(room.builtin_agent.session_id)
        && !room.builtin_agent.resume_id;
      deliveries.push({
        terminal: agent.terminal,
        alias,
        agent,
        fromSeq: cursor,
        toSeq: room.last_seq,
        prompt: buildChatPrompt(room, unread, alias, needsCodexMarker ? { sessionMarker: codexSessionMarker(room.builtin_agent!.session_id!) } : undefined),
      });
    }

    if (dirty) saveRoom(room, home);
    return { room, deliveries, dirty, spawnBuiltin, failedBoot, staleTerminals };
  }, home);

  // Clean up any live built-in terminals whose session_id no longer matches this room's config.
  for (const stale of plan.staleTerminals) {
    try {
      hc.killTerminal?.(stale);
    } catch {
      // Best-effort cleanup of superseded background session.
    }
  }

  if ("paused" in plan && plan.paused) {
    outcomes.push({ room: roomId, alias: "*", state: "paused", reason: plan.room.pause_reason ?? "Paused" });
  }

  let updated = plan.dirty;

  // Phase 1.25 (no room lock held): record boot failure and fetch exit_code via terminal.get
  // because Core's default terminal.list returns live terminals only.
  if (plan.failedBoot) {
    const spec = plan.failedBoot;
    let exitCode = spec.exitCode;
    if (exitCode === null) {
      try {
        const info = hc.getTerminal(spec.terminal);
        if (info.state !== "live" && typeof info.exit_code === "number") {
          exitCode = info.exit_code;
        }
      } catch {
        // Best-effort exit code lookup.
      }
    }
    const codeSuffix = typeof exitCode === "number" ? ` (exit ${exitCode})` : "";
    const reason = `exited before ready${codeSuffix}`;
    let recorded = false;
    withRoomLock(roomId, () => {
      let fresh: RoomRecord;
      try {
        fresh = loadRoom(roomId, home);
      } catch {
        return;
      }
      const curCfg = fresh.builtin_agent;
      const stillValid = !fresh.archived
        && fresh.created_at === spec.roomCreatedAt
        && fresh.mode === "builtin"
        && Boolean(curCfg)
        && (curCfg?.session_id ?? "") === spec.sessionId
        && curCfg?.terminal === spec.terminal
        && curCfg?.ready === false
        && !curCfg?.failed_seq;
      if (!stillValid) return;
      curCfg!.failed_seq = spec.seq;
      const m = fresh.members[spec.terminal];
      if (m) {
        m.last_error = reason;
        m.failed_seq = spec.seq;
      }
      recordNotice(fresh, spec.seq, `Failed to start built-in agent: ${reason}`, nowIso);
      fresh.updated_at = nowIso;
      saveRoom(fresh, home);
      recorded = true;
    }, home);
    if (recorded) {
      updated = true;
      outcomes.push({ room: roomId, terminal: spec.terminal, alias: spec.alias, state: "failed", seq: spec.seq, reason });
    }
  }

  // Phase 1.5 (no room lock held): lazy-start room's built-in background agent if needed.
  if (plan.spawnBuiltin) {
    const spec = plan.spawnBuiltin;
    if (!hc.startTerminal) {
      outcomes.push({ room: roomId, alias: spec.alias, state: "failed", seq: plan.room.last_seq, reason: "hc.startTerminal is unavailable" });
    } else {
      try {
        const launchPlan = buildBuiltinResumePlan(spec.argv, {
          sessionId: spec.sessionId,
          resumeId: spec.resumeId,
          sessionDir: spec.sessionDir,
        });
        const started = hc.startTerminal({
          argv: launchPlan.argv,
          cwd: spec.cwd,
          labels: {
            "herdr.chat.builtin": roomId,
            ...(spec.sessionId ? { "herdr.chat.builtin_session": spec.sessionId } : {}),
          },
          keep: true,
        });
        const terminal = started.address;
        let freshRoom = plan.room;
        let accepted = false;
        withRoomLock(roomId, () => {
          try {
            freshRoom = loadRoom(roomId, home);
          } catch {
            // Room was deleted while startTerminal was running.
            return;
          }
          const curCfg = freshRoom.builtin_agent;
          // Accept only if the room still matches this exact session_id AND the
          // terminal binding is still the same empty/dead value we observed.
          const stillValid = !freshRoom.archived
            && freshRoom.created_at === spec.roomCreatedAt
            && freshRoom.mode === "builtin"
            && Boolean(curCfg)
            && (curCfg?.session_id ?? "") === spec.sessionId
            && (curCfg?.terminal ?? null) === spec.expectedTerminal;
          if (!stillValid) return;

          curCfg!.terminal = terminal;
          curCfg!.ready = false;
          curCfg!.failed_seq = null;
          curCfg!.launched_session_id = launchPlan.passedSessionId;
          curCfg!.spawned_at = nowIso;
          if (started.cwd) curCfg!.resolved_cwd = started.cwd;
          delete curCfg!.legacy_terminal;
          clearSpawnFailureNotices(freshRoom);
          freshRoom.members[terminal] = {
            terminal,
            alias: spec.alias,
            pinned: true,
            last_read_seq: Math.max(curCfg!.last_read_seq ?? 0, spec.cursor),
            pending_reply: null,
            last_error: null,
            failed_seq: null,
          };
          freshRoom.updated_at = nowIso;
          saveRoom(freshRoom, home);
          accepted = true;
        }, home);

        if (!accepted) {
          // Config changed, switched to mention, or room deleted mid-spawn: clean up orphan terminal.
          try {
            hc.killTerminal?.(terminal);
          } catch {
            // Best-effort orphan cleanup.
          }
        } else {
          updated = true;
          // If the spawned agent is already ready (e.g. fast boot or mock), deliver right away;
          // otherwise queue until hc events report it idle.
          let spawnedAgent: LiveAgent | null = null;
          try {
            spawnedAgent = discoverLiveAgents([hc.getTerminal(terminal)])[0] ?? null;
          } catch {
            spawnedAgent = null;
          }
          if (spawnedAgent && acceptsChatDelivery(spawnedAgent.status)) {
            const allMessages = readMessages(roomId, { home });
            const self = terminal.toLowerCase();
            const curCursor = freshRoom.builtin_agent?.last_read_seq ?? spec.cursor;
            const unread = allMessages.filter(m => m.seq > curCursor && m.from_terminal?.toLowerCase() !== self);
            if (unread.length > 0) {
              const needsCodexMarker = detectBuiltinAgentKind(spec.argv) === "codex"
                && Boolean(spec.sessionId)
                && !freshRoom.builtin_agent?.resume_id;
              plan.deliveries.push({
                terminal,
                alias: spec.alias,
                agent: spawnedAgent,
                fromSeq: curCursor,
                toSeq: freshRoom.last_seq,
                prompt: buildChatPrompt(freshRoom, unread, spec.alias, needsCodexMarker ? { sessionMarker: codexSessionMarker(spec.sessionId) } : undefined),
              });
            }
          } else {
            outcomes.push({
              room: roomId,
              terminal,
              alias: spec.alias,
              state: "queued",
              seq: freshRoom.last_seq,
              reason: "Starting built-in agent",
            });
          }
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        outcomes.push({ room: roomId, alias: spec.alias, state: "failed", seq: plan.room.last_seq, reason });
        withRoomLock(roomId, () => {
          const fresh = loadRoom(roomId, home);
          recordNotice(fresh, fresh.last_seq, `Failed to start built-in agent: ${reason}`, nowIso);
          saveRoom(fresh, home);
        }, home);
        updated = true;
      }
    }
  }
  // Phase 2 (no room lock held during hc terminal.send): deliver one by one, then commit cursor under short lock.
  for (const item of plan.deliveries) {
    try {
      const receipt = hc.sendTerminal(item.terminal, item.prompt);
      if (receipt?.started === false) {
        const reason = "Core did not confirm prompt start";
        outcomes.push({ room: roomId, terminal: item.terminal, alias: item.alias, state: "failed", seq: item.toSeq, reason });
        withRoomLock(roomId, () => {
          const fresh = loadRoom(roomId, home);
          const m = fresh.members[item.terminal];
          if (m) {
            m.last_error = reason;
            m.failed_seq = item.toSeq;
          }
          if (fresh.builtin_agent?.terminal === item.terminal) {
            clearSpawnFailureNotices(fresh);
          }
          recordNotice(
            fresh,
            item.toSeq,
            `@${item.alias} did not confirm #${item.toSeq} (${reason}) — inspect terminal or click Retry`,
            nowIso,
          );
          saveRoom(fresh, home);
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
        if (fresh.builtin_agent?.terminal === item.terminal) {
          fresh.builtin_agent.last_read_seq = Math.max(fresh.builtin_agent.last_read_seq ?? 0, item.toSeq);
          fresh.builtin_agent.ready = true;
          fresh.builtin_agent.failed_seq = null;
          const kind = detectBuiltinAgentKind(fresh.builtin_agent.argv);
          if ((kind === "claude" || kind === "pi")
            && fresh.builtin_agent.session_id
            && fresh.builtin_agent.launched_session_id === fresh.builtin_agent.session_id) {
            fresh.builtin_agent.resume_id = fresh.builtin_agent.launched_session_id;
          } else if (kind === "claude" && !fresh.builtin_agent.launched_session_id && !fresh.builtin_agent.resume_id) {
            const builtinAlias = fresh.builtin_agent.alias || fresh.builtin_agent.argv[0]?.split(/[\\/]/).pop() || "claude";
            const aliasCollision = Object.values(fresh.members).some(
              mem => mem.terminal !== fresh.builtin_agent!.terminal && mem.alias.toLowerCase() === builtinAlias.toLowerCase(),
            );
            if (!aliasCollision) {
              const discovered = discoverLegacyClaudeSession({
                roomId,
                alias: builtinAlias,
                roomCreatedAt: fresh.created_at,
                cwd: fresh.builtin_agent.resolved_cwd || fresh.builtin_agent.cwd || process.cwd(),
                excludeIds: otherRoomsResumeIds(roomId, home),
              });
              if (discovered.kind === "found") fresh.builtin_agent.resume_id = discovered.id;
            }
          } else if (kind === "codex" && !fresh.builtin_agent.resume_id && fresh.builtin_agent.session_id) {
            const discovered = discoverCodexSession({
              sessionId: fresh.builtin_agent.session_id,
              roomId,
              cwd: fresh.builtin_agent.resolved_cwd || fresh.builtin_agent.cwd || process.cwd(),
              spawnedAt: fresh.builtin_agent.spawned_at,
              excludeIds: otherRoomsResumeIds(roomId, home),
              nowMs: now.getTime(),
            });
            if (discovered.kind === "found") fresh.builtin_agent.resume_id = discovered.id;
          }
          clearSpawnFailureNotices(fresh);
        }
        clearMemberFailureNotices(fresh, item.alias, item.toSeq);
        m.pending_reply = {
          seq: item.toSeq,
          sent_at: nowIso,
          ...(item.agent.turn !== null ? { turn: item.agent.turn } : {}),
        };
        m.last_error = null;
        m.failed_seq = null;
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
            m.failed_seq = item.toSeq;
          }
          recordNotice(fresh, item.toSeq, `Delivery to @${item.alias} failed: ${reason}`, nowIso);
          saveRoom(fresh, home);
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
  const terminals = hc.listTerminals();
  const agents = discoverLiveAgents(terminals);
  const all: RouteOutcome[] = [];
  for (const room of rooms) {
    all.push(...routeRoom(room.id, hc, { ...options, terminals, agents }));
  }
  return all;
}
