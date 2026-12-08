#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { extractClipboardAttachments } from "./clipboard.ts";
import { daemonStatus, serveDaemon, startDaemon, stopDaemon, wakeDaemon } from "./daemon.ts";
import { discoverLiveAgents, resolveMention } from "./discovery.ts";
import { realHcClient } from "./hc.ts";
import { chatHome, daemonLogPath, withDispatchLock } from "./paths.ts";
import { deleteRoomDoc, killOwnedBuiltinTerminal, routeRoom, syncRoomDoc, syncRoomsIndexDoc } from "./router.ts";
import {
  appendMessage, assertRoomId, ChatError, clearRoom, createRoom, deleteRoom, joinRoomMember, leaveRoomMember, listRooms,
  loadRoom, markHumanRead, parseCommandArgv, readMessages, renameRoom, resumeRoom, setRoomArchived, updateRoomConfig,
} from "./store.ts";
import type { RoomMode } from "./types.ts";
import { runChatTui } from "./tui.ts";

const USAGE = `herdr-chat · Zero-registration group chat for live Herdr Core agents

Usage:
  herdr-chat room <create|config|ls|show|rename|join|leave|archive|unarchive|resume|clear|delete> [...]
  herdr-chat post <room> <message> [--from NAME] [--json]
  herdr-chat read <room> [--since SEQ] [--until SEQ] [--limit N] [--mark-read] [--json]
  herdr-chat clear <room> [--json]
  herdr-chat agents [--json]
  herdr-chat daemon <start|stop|status|logs> [--json]
  herdr-chat tui [room]

Options:
  --json       Output structured JSON
  -h, --help   Show help
`;

interface Parsed {
  pos: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

function parseArgs(args: string[], valued: readonly string[]): Parsed {
  const takes = new Set(valued);
  const out: Parsed = { pos: [], values: new Map(), flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { out.pos.push(...args.slice(i + 1)); break; }
    if (arg === "-h" || arg === "--help") { out.flags.add("help"); continue; }
    if (!arg.startsWith("--")) { out.pos.push(arg); continue; }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      out.values.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const name = arg.slice(2);
    if (takes.has(name)) {
      const next = args[++i];
      if (next === undefined) throw new ChatError(`Missing value for --${name}`);
      out.values.set(name, next);
    } else {
      out.flags.add(name);
    }
  }
  return out;
}

function printOut(parsed: Parsed, data: unknown, text: string): number {
  if (parsed.flags.has("json")) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  else if (text) process.stdout.write(`${text}\n`);
  return 0;
}

async function cmdRoom(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help") {
    process.stdout.write(
      "Usage:\n" +
      "  herdr-chat room create <id> [--title TITLE] [--max-hops N] [--json]\n" +
      "  herdr-chat room ls [--all] [--json]\n" +
      "  herdr-chat room create <id> [--title TEXT] [--mode mention|builtin] [--agent CMD] [--cwd DIR] [--json]\n" +
      "  herdr-chat room config <id> [--title TEXT] [--mode mention|builtin] [--agent CMD] [--cwd DIR] [--restart-agent] [--json]\n" +
      "  herdr-chat room show <id> [--json]\n" +
      "  herdr-chat room join <id> <terminal|handle> [--as ALIAS] [--json]\n" +
      "  herdr-chat room leave <id> <terminal|alias> [--json]\n" +
      "  herdr-chat room archive <id> [--json]\n" +
      "  herdr-chat room unarchive <id> [--json]\n" +
      "  herdr-chat room resume <id> [--json]\n" +
      "  herdr-chat room clear <id> [--json]\n" +
      "  herdr-chat room delete <id> [--json]   (alias: rm)\n",
    );
    return 0;
  }
  const home = chatHome();
  switch (sub) {
    case "create": {
      const p = parseArgs(rest, ["title", "max-hops", "mode", "agent", "cwd", "alias"]);
      const id = p.pos[0];
      if (!id) throw new ChatError("Usage: herdr-chat room create <id> [--title TITLE] [--mode mention|builtin] [--agent CMD] [--cwd DIR]");
      const maxHopsRaw = p.values.get("max-hops");
      const mode = p.values.get("mode") as RoomMode | undefined;
      const agentCmd = p.values.get("agent");
      const builtinAgent = mode === "builtin" || agentCmd
        ? {
            argv: agentCmd ? parseCommandArgv(agentCmd) : [],
            cwd: p.values.get("cwd"),
            alias: p.values.get("alias"),
          }
        : null;
      const room = createRoom(id, {
        title: p.values.get("title"),
        maxHops: maxHopsRaw !== undefined ? Number(maxHopsRaw) : undefined,
        mode: mode ?? (agentCmd ? "builtin" : "mention"),
        builtinAgent,
        home,
      });
      syncRoomsIndexDoc(realHcClient(), home);
      return printOut(p, room, `Created room #${room.id}${room.mode === "builtin" ? ` (built-in: ${room.builtin_agent?.argv.join(" ")})` : ""}`);
    }
    case "config": {
      const p = parseArgs(rest, ["title", "mode", "agent", "cwd", "alias"]);
      const id = p.pos[0];
      if (!id) throw new ChatError("Usage: herdr-chat room config <id> [--title TITLE] [--mode mention|builtin] [--agent CMD] [--cwd DIR] [--restart-agent]");
      const mode = p.values.get("mode") as RoomMode | undefined;
      const agentCmd = p.values.get("agent");
      const hasAgentPatch = p.values.has("agent") || p.values.has("cwd") || p.values.has("alias");
      const result = updateRoomConfig(id, {
        ...(p.values.has("title") ? { title: p.values.get("title") } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(hasAgentPatch ? {
          builtinAgent: {
            ...(agentCmd !== undefined ? { argv: parseCommandArgv(agentCmd) } : {}),
            ...(p.values.has("cwd") ? { cwd: p.values.get("cwd") } : {}),
            ...(p.values.has("alias") ? { alias: p.values.get("alias") } : {}),
          },
        } : {}),
        restartAgent: p.flags.has("restart-agent"),
      }, home);
      const hc = realHcClient();
      if (result.killTarget) killOwnedBuiltinTerminal(hc, result.killTarget);
      syncRoomDoc(result.room, hc, home);
      syncRoomsIndexDoc(hc, home);
      await wakeDaemon(home);
      return printOut(
        p,
        result.room,
        `Updated #${result.room.id} (mode=${result.room.mode ?? "mention"}${result.room.builtin_agent ? `, agent=${result.room.builtin_agent.argv.join(" ")}` : ""})`,
      );
    }
    case "ls":
    case "list": {
      const p = parseArgs(rest, []);
      const rooms = listRooms({ includeArchived: p.flags.has("all"), home });
      const lines = rooms.length
        ? rooms.map(r => {
            const unread = Math.max(0, r.last_seq - r.human_read_seq);
            const badges = [
              unread ? `${unread} unread` : null,
              r.paused ? "paused" : null,
              r.archived ? "archived" : null,
            ].filter(Boolean).join(", ");
            return `#${r.id.padEnd(20)} ${String(r.last_seq).padStart(4)} msgs  ${Object.values(r.members).map(m => `@${m.alias}`).join(" ")}${badges ? `  (${badges})` : ""}`;
          }).join("\n")
        : "No rooms yet. Create one with: herdr-chat room create general";
      return printOut(p, rooms, lines);
    }
    case "show": {
      const p = parseArgs(rest, []);
      const id = p.pos[0];
      if (!id) throw new ChatError("Usage: herdr-chat room show <id>");
      const room = loadRoom(id, home);
      const members = Object.values(room.members);
      const text = [
        `#${room.id} (${room.title})`,
        `  messages: ${room.last_seq}  hops: ${room.hop_count}/${room.max_hops}${room.paused ? `  PAUSED: ${room.pause_reason ?? ""}` : ""}`,
        `  members: ${members.length ? members.map(m => `@${m.alias}(${m.terminal}, read=${m.last_read_seq})`).join(", ") : "dynamic (any live agent via @mention)"}`,
      ].join("\n");
      return printOut(p, room, text);
    }
    case "join": {
      const p = parseArgs(rest, ["as"]);
      const [id, target] = p.pos;
      if (!id || !target) throw new ChatError("Usage: herdr-chat room join <id> <terminal|handle> [--as ALIAS]");
      const room = loadRoom(id, home);
      const hc = realHcClient();
      const agents = discoverLiveAgents(hc.listTerminals());
      const resolved = resolveMention(target, room, agents);
      if (resolved.kind === "ambiguous") {
        throw new ChatError(`Ambiguous target "${target}": ${resolved.candidates.map(c => `${c.handle} (${c.terminal})`).join(", ")}`);
      }
      const terminal = resolved.kind === "matched" ? resolved.agent.terminal : target;
      const alias = p.values.get("as") ?? (resolved.kind === "matched" ? resolved.alias : target);
      const updated = joinRoomMember(id, terminal, alias, { pinned: true, home });
      syncRoomDoc(updated, hc, home);
      syncRoomsIndexDoc(hc, home);
      return printOut(p, updated, `Joined @${alias} (${terminal}) to #${id}`);
    }
    case "leave": {
      const p = parseArgs(rest, []);
      const [id, target] = p.pos;
      if (!id || !target) throw new ChatError("Usage: herdr-chat room leave <id> <terminal|alias>");
      const updated = leaveRoomMember(id, target, home);
      const hc = realHcClient();
      syncRoomDoc(updated, hc, home);
      syncRoomsIndexDoc(hc, home);
      return printOut(p, updated, `Removed ${target} from #${id}`);
    }
    case "rename": {
      const p = parseArgs(rest, []);
      const [id, ...words] = p.pos;
      if (!id || !words.length) throw new ChatError("Usage: herdr-chat room rename <id> <title>");
      const updated = renameRoom(id, words.join(" "), home);
      const hc = realHcClient();
      syncRoomDoc(updated, hc, home);
      syncRoomsIndexDoc(hc, home);
      return printOut(p, updated, `Renamed #${id} to "${updated.title}"`);
    }
    case "archive":
    case "unarchive": {
      const p = parseArgs(rest, []);
      const id = p.pos[0];
      if (!id) throw new ChatError(`Usage: herdr-chat room ${sub} <id>`);
      const updated = setRoomArchived(id, sub === "archive", home);
      syncRoomsIndexDoc(realHcClient(), home);
      return printOut(p, updated, `${sub === "archive" ? "Archived" : "Unarchived"} #${id}`);
    }
    case "resume": {
      const p = parseArgs(rest, []);
      const id = p.pos[0];
      if (!id) throw new ChatError("Usage: herdr-chat room resume <id>");
      const updated = resumeRoom(id, home);
      await wakeDaemon(home);
      return printOut(p, updated, `Resumed #${id} (hop count reset to 0)`);
    }
    case "clear": {
      const p = parseArgs(rest, []);
      const id = p.pos[0];
      if (!id) throw new ChatError("Usage: herdr-chat room clear <id>");
      const result = clearRoom(id, home);
      const hc = realHcClient();
      syncRoomDoc(result.room, hc, home);
      syncRoomsIndexDoc(hc, home);
      await wakeDaemon(home);
      const word = result.cleared_messages === 1 ? "1 message" : `${result.cleared_messages} messages`;
      return printOut(p, result, `Cleared #${result.room.id} (${word} removed)`);
    }
    case "delete":
    case "rm": {
      const p = parseArgs(rest, []);
      const rawId = p.pos[0];
      if (!rawId) throw new ChatError("Usage: herdr-chat room delete <id>");
      const id = assertRoomId(rawId);
      const hc = realHcClient();
      // Hold the room's dispatch lock across read -> kill -> delete so the daemon's
      // routeRoom cannot auto-respawn a replacement session mid-delete.
      const removed = withDispatchLock(id, () => {
        const existing = loadRoom(id, home);
        if (existing.builtin_agent?.terminal) {
          killOwnedBuiltinTerminal(hc, {
            terminal: existing.builtin_agent.terminal,
            roomId: existing.id,
            sessionId: existing.builtin_agent.session_id ?? null,
            legacyTerminal: existing.builtin_agent.legacy_terminal ?? null,
          });
        }
        return deleteRoom(id, home);
      }, home);
      deleteRoomDoc(removed.id, hc);
      syncRoomsIndexDoc(hc, home);
      await wakeDaemon(home);
      return printOut(p, removed, `Deleted room #${removed.id}`);
    }
    default:
      throw new ChatError(`Unknown room subcommand "${sub}"`);
  }
}

async function cmdPost(args: string[]): Promise<number> {
  const p = parseArgs(args, ["from"]);
  const [roomId, ...messageParts] = p.pos;
  const text = messageParts.join(" ").trim();
  if (!roomId || !text) throw new ChatError("Usage: herdr-chat post <room> <message>");
  const home = chatHome();
  const callerTerminal = process.env.HC_TERMINAL_ID?.trim() || undefined;
  const explicitFrom = p.values.get("from");

  let from = explicitFrom || "you";
  let fromType: "human" | "agent" = "human";
  let fromTerminal: string | undefined;

  if (!p.flags.has("human") && callerTerminal) {
    try {
      const hc = realHcClient();
      const live = discoverLiveAgents(hc.listTerminals());
      const self = live.find(a => a.terminal === callerTerminal);
      if (self) {
        const room = loadRoom(roomId, home);
        from = explicitFrom || room.members[self.terminal]?.alias || self.handle;
        fromType = "agent";
        fromTerminal = self.terminal;
      }
    } catch {
      // Fall back to human sender if hc cannot be reached.
    }
  }

  const result = appendMessage(roomId, { text, from, fromType, fromTerminal, home });
  let woke = await wakeDaemon(home);
  if (!woke && result.message.mentions.length > 0 && !p.flags.has("no-route")) {
    try {
      await startDaemon(home);
      woke = await wakeDaemon(home);
    } catch {
      // Fall back to one-shot synchronous routing if daemon could not start.
    }
  }
  if (!woke && result.message.mentions.length > 0 && !p.flags.has("no-route")) {
    try {
      routeRoom(roomId, realHcClient(), { home, syncDoc: true });
    } catch {
      // Routing is best-effort when daemon is not running and hc is offline.
    }
  } else if (!woke) {
    try {
      const hc = realHcClient();
      syncRoomDoc(result.room, hc, home);
      syncRoomsIndexDoc(hc, home);
    } catch {
      // Best-effort Core doc mirror.
    }
  }
  return printOut(p, result.message, `#${roomId} #${result.message.seq} (${from}): ${result.message.text}`);
}

function cmdRead(args: string[]): number {
  const p = parseArgs(args, ["since", "until", "limit"]);
  const roomId = p.pos[0];
  if (!roomId) throw new ChatError("Usage: herdr-chat read <room> [--since SEQ] [--until SEQ] [--limit N]");
  const home = chatHome();
  const room = loadRoom(roomId, home);
  const since = p.values.has("since") ? Number(p.values.get("since")) : undefined;
  const limit = p.values.has("limit") ? Number(p.values.get("limit")) : 30;
  const until = p.values.has("until") ? Number(p.values.get("until")) : undefined;
  const messages = readMessages(roomId, { since, until, limit, home });
  if (p.flags.has("mark-read")) markHumanRead(roomId, undefined, home);
  const formatTime = (iso: string): string => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const text = messages.length
    ? messages.map(m => `[#${m.seq} ${formatTime(m.time)}] ${m.from_type === "human" ? "you" : "@" + m.from}: ${m.text}`).join("\n")
    : `No messages in #${room.id}.`;
  return printOut(p, { room, messages }, text);
}

function cmdAgents(args: string[]): number {
  const p = parseArgs(args, []);
  const agents = discoverLiveAgents(realHcClient().listTerminals());
  const text = agents.length
    ? agents.map(a => `@${a.handle.padEnd(20)} ${a.terminal.padEnd(16)} ${a.app.padEnd(10)} ${a.status.padEnd(9)} ${a.spaceName ?? ""}`).join("\n")
    : "No live agents detected in Herdr Core.";
  return printOut(p, agents, text);
}

async function cmdDaemon(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const p = parseArgs(rest, ["lines"]);
  const home = chatHome();
  if (!sub || sub === "-h" || sub === "--help") {
    process.stdout.write("Usage: herdr-chat daemon <start|stop|status|logs> [--json]\n");
    return 0;
  }
  if (sub === "_serve") {
    await serveDaemon(home);
    return 0;
  }
  if (sub === "start") {
    const res = await startDaemon(home);
    return printOut(p, res, `herdr-chat daemon ${res.action} (PID ${res.pid})`);
  }
  if (sub === "stop") {
    const res = await stopDaemon(home);
    return printOut(p, res, `herdr-chat daemon ${res.state}`);
  }
  if (sub === "status") {
    const res = await daemonStatus(home);
    return printOut(p, res, `herdr-chat daemon ${res.state}${res.pid ? ` (PID ${res.pid})` : ""} · ${res.rooms} active room(s)`);
  }
  if (sub === "logs") {
    const path = daemonLogPath(home);
    const limit = Number(p.values.get("lines") ?? 40);
    const lines = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).slice(-limit) : [];
    return printOut(p, lines.map(l => { try { return JSON.parse(l); } catch { return l; } }), lines.join("\n") || "No daemon logs yet.");
  }
  throw new ChatError(`Unknown daemon subcommand "${sub}"`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (cmd) {
    case "room": return cmdRoom(rest);
    case "clear": return cmdRoom(["clear", ...rest]);
    case "post": return cmdPost(rest);
    case "read": return cmdRead(rest);
    case "agents": return cmdAgents(rest);
    case "daemon": return cmdDaemon(rest);
    case "tui": {
      await runChatTui(rest[0]);
      return 0;
    }
    case "clipboard-attach": {
      const p = parseArgs(rest, []);
      const res = extractClipboardAttachments(chatHome());
      return printOut(p, res, res.paths.join("\n"));
    }
    default:
      throw new ChatError(`Unknown command "${cmd}". Run "herdr-chat --help" for usage.`);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
